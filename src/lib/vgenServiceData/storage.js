// Storage housekeeping for the Upstash database (report / orphan purge / compaction)
// --------------------------------------------------------------------------------
// The free-tier database has a HARD size cap. Upstash rejects every write once
// usage crosses it, which silently stopped both collectors on 2026-10-21: the
// trending snapshot and the service-data rotation failed on every run until
// GitHub disabled the workflow for inactivity.
//
// Two things filled it:
//   1. Orphans. Each category keeps only its busiest ~1000 listings, and that set
//      shifts every census. A listing that falls out leaves its vgsd:reviews and
//      vgsd:meta records behind, because nothing ever deleted them - so every
//      rotation cycle added a layer of records no reader could reach.
//   2. Verbosity. The review cache stored one JSON object per review at ~250
//      bytes each. reviewCodec.js cuts that by ~74%.
//
// Everything here is time-boxed and resumable through a SCAN cursor, because a
// full pass over the keyspace does not reliably fit in one serverless call.

import {
  ensureRedis,
  parseMaybe,
  reviewsKey,
  getCategoryMap,
  getCategoryMetaMany,
  listCategoryServicesMany,
  getServices,
} from './store'
import { encodeRecord, isCompact } from './reviewCodec'

const SCAN_COUNT = 1000
// Compaction reads full legacy payloads, up to ~250 KB each, so it walks in
// small pages to keep one MGET far under Upstash's 10 MB request ceiling.
const COMPACT_SCAN_COUNT = 100
const COMPACT_READ_BATCH = 20
const DELETE_BATCH = 100
const DEFAULT_BUDGET_MS = 40000
const REPORT_SAMPLE = 150
const FORMAT_SAMPLE = 40

// The census is the only source of "this listing is still tracked". Read wrong,
// it would mark EVERY record an orphan, so a result this small is treated as a
// failed read rather than as a real, nearly empty census.
const MIN_LIVE_SERVICES = 1000

const ORPHAN_RE = /^vgsd:(reviews|meta):(.+)$/

/**
 * Every serviceID some reader can still reach: the rows of every mapped
 * commission category's census, plus the legacy hand-declared watchlist.
 * @returns {Promise<Set<string>>}
 */
export async function buildLiveServiceSet() {
  const map = await getCategoryMap()
  const ids = map.map((entry) => (entry.categoryID || '').trim()).filter(Boolean)
  const metas = await getCategoryMetaMany(ids)
  const byCategory = await listCategoryServicesMany(ids, metas)
  const live = new Set()
  for (const rows of byCategory.values()) {
    for (const row of rows) if (row && row.serviceID) live.add(row.serviceID)
  }
  for (const svc of await getServices()) if (svc && svc.serviceID) live.add(svc.serviceID)
  return live
}

async function scanPage(cursor, match, count) {
  const [next, keys] = await ensureRedis().scan(cursor, { match, count })
  return { next: String(next), keys: Array.isArray(keys) ? keys : [] }
}

function groupOf(key) {
  const cat = key.match(/^vgsd:cat:(?:shop:)?[^:]+:([a-z]+)/)
  if (cat) return `vgsd:cat:*:${cat[1]}`
  const snap = key.match(/^vgen:([^:]+):snap:/)
  if (snap) return `vgen:${snap[1]}:snap`
  const parts = key.split(':')
  return parts.length > 2 ? `${parts[0]}:${parts[1]}` : key
}

function evenSample(list, size) {
  if (list.length <= size) return list
  const step = list.length / size
  return Array.from({ length: size }, (_, i) => list[Math.floor(i * step)])
}

async function sampleLengths(keys) {
  if (!keys.length) return []
  const p = ensureRedis().pipeline()
  for (const key of keys) p.strlen(key)
  // A list-typed key (the trending index) answers STRLEN with WRONGTYPE; keep
  // going and simply leave it out of the size estimate.
  const results = await p.exec({ keepErrors: true })
  return results.filter((r) => !r.error && typeof r.result === 'number').map((r) => r.result)
}

/**
 * Read-only picture of where the bytes are. Byte figures are ESTIMATES from a
 * STRLEN sample per key group: measuring every key would cost one command per
 * key, which on a ~150k-key database is a real slice of the monthly budget.
 * @param {{ budgetMs?: number }} [options]
 */
export async function storageReport(options = {}) {
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS
  const started = Date.now()
  const groups = new Map()
  let cursor = '0'
  let complete = false
  do {
    const page = await scanPage(cursor, '*', SCAN_COUNT)
    for (const key of page.keys) {
      const g = groupOf(key)
      if (!groups.has(g)) groups.set(g, [])
      groups.get(g).push(key)
    }
    cursor = page.next
    complete = cursor === '0'
  } while (!complete && Date.now() - started < budgetMs)

  const live = await buildLiveServiceSet()
  const orphans = { reviews: [], meta: [] }
  for (const prefix of ['reviews', 'meta']) {
    for (const key of groups.get(`vgsd:${prefix}`) || []) {
      const m = key.match(ORPHAN_RE)
      if (m && !live.has(m[2])) orphans[prefix].push(key)
    }
  }

  const rows = []
  let totalBytes = 0
  for (const [group, keys] of groups) {
    const lengths = await sampleLengths(evenSample(keys, REPORT_SAMPLE))
    const avgValue = lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : 0
    const avgKey = keys.reduce((a, k) => a + k.length, 0) / keys.length
    const estBytes = Math.round((avgValue + avgKey) * keys.length)
    totalBytes += estBytes
    rows.push({ group, keys: keys.length, avgValueBytes: Math.round(avgValue), estMB: +(estBytes / 1e6).toFixed(2) })
  }
  rows.sort((a, b) => b.estMB - a.estMB)

  // How much of the review cache is still in the verbose shape.
  const reviewKeys = groups.get('vgsd:reviews') || []
  const formatKeys = evenSample(reviewKeys, FORMAT_SAMPLE)
  const values = formatKeys.length ? await ensureRedis().mget(...formatKeys) : []
  const compactShare = values.length
    ? values.filter((v) => isCompact(parseMaybe(v))).length / values.length
    : null

  return {
    complete,
    elapsedMs: Date.now() - started,
    estTotalMB: +(totalBytes / 1e6).toFixed(1),
    groups: rows,
    liveServices: live.size,
    orphans: { reviews: orphans.reviews.length, meta: orphans.meta.length, sample: orphans.reviews.slice(0, 5) },
    reviewsCompactShare: compactShare,
  }
}

/**
 * Delete vgsd:reviews / vgsd:meta records whose service no census holds any more.
 * Resumable: pass back `cursor` until `done`. A listing that later climbs back
 * into a census is simply re-pulled, since a missing cache always means "pull".
 * @param {{ cursor?: string, budgetMs?: number, dryRun?: boolean, live?: Set<string> }} [options]
 */
export async function purgeOrphans(options = {}) {
  const { dryRun = false } = options
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS
  const started = Date.now()
  const live = options.live || (await buildLiveServiceSet())
  if (live.size < MIN_LIVE_SERVICES) {
    throw new Error(
      `Refusing to purge: the census read returned only ${live.size} services, ` +
        'which looks like a failed read rather than a real census.'
    )
  }

  const r = ensureRedis()
  let cursor = options.cursor || '0'
  let scanned = 0
  const found = { reviews: 0, meta: 0 }
  let deleted = 0
  do {
    const page = await scanPage(cursor, 'vgsd:*', SCAN_COUNT)
    scanned += page.keys.length
    const doomed = []
    for (const key of page.keys) {
      const m = key.match(ORPHAN_RE)
      if (!m || live.has(m[2])) continue
      found[m[1]]++
      doomed.push(key)
    }
    if (!dryRun) {
      for (let i = 0; i < doomed.length; i += DELETE_BATCH) {
        deleted += await r.del(...doomed.slice(i, i + DELETE_BATCH))
      }
    }
    cursor = page.next
  } while (cursor !== '0' && Date.now() - started < budgetMs)

  return {
    dryRun,
    done: cursor === '0',
    cursor,
    scanned,
    orphans: found,
    deleted,
    liveServices: live.size,
    elapsedMs: Date.now() - started,
  }
}

// A backup page must fit in one HTTP response, and Vercel caps a function's
// response body at 4.5 MB.
const DUMP_MAX_BYTES = 3000000
const DUMP_SCAN_COUNT = 100
const DUMP_READ_BATCH = 10

/**
 * Read-only export of every key matching `match`, one page per call, for taking
 * a backup before anything destructive runs.
 *
 * A page can end part-way through a SCAN page when it hits the byte cap, so the
 * position is { cursor, skip }: re-scan `cursor` and drop the first `skip` keys.
 * That is only exact while the keyspace holds still - which it does whenever the
 * database is at its cap, since every write is refused.
 *
 * Values come back parsed (the client auto-deserialises JSON). Every value here
 * was written with JSON.stringify, so restoring is SET key JSON.stringify(v).
 * @param {{ match: string, cursor?: string, skip?: number, budgetMs?: number }} options
 */
export async function dumpKeys(options) {
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS
  const started = Date.now()
  const r = ensureRedis()
  const entries = []
  let bytes = 0
  let cursor = options.cursor || '0'
  let skip = Math.max(0, Number(options.skip) || 0)

  for (;;) {
    const page = await scanPage(cursor, options.match, DUMP_SCAN_COUNT)
    const keys = page.keys.slice(skip)
    for (let i = 0; i < keys.length; i += DUMP_READ_BATCH) {
      const batch = keys.slice(i, i + DUMP_READ_BATCH)
      const values = await r.mget(...batch)
      batch.forEach((k, j) => {
        const entry = { k, v: values[j] }
        bytes += JSON.stringify(entry).length
        entries.push(entry)
      })
      const full = bytes >= DUMP_MAX_BYTES || Date.now() - started >= budgetMs
      if (full && i + DUMP_READ_BATCH < keys.length) {
        return { entries, done: false, cursor, skip: skip + i + DUMP_READ_BATCH, bytes }
      }
    }
    cursor = page.next
    skip = 0
    if (cursor === '0') return { entries, done: true, cursor, skip, bytes }
    if (bytes >= DUMP_MAX_BYTES || Date.now() - started >= budgetMs) {
      return { entries, done: false, cursor, skip, bytes }
    }
  }
}

/**
 * Rewrite review records still in the verbose shape into the compact one.
 * Idempotent and resumable: a record already compact is left alone, so a page
 * repeated after a timeout costs reads only.
 *
 * Run purgeOrphans() FIRST when the database is at its cap: Upstash refuses
 * writes over quota even when the write would shrink a value, while deletes go
 * through.
 * @param {{ cursor?: string, budgetMs?: number }} [options]
 */
export async function compactReviews(options = {}) {
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS
  const started = Date.now()
  const r = ensureRedis()
  let cursor = options.cursor || '0'
  let scanned = 0
  let rewritten = 0
  let alreadyCompact = 0
  let bytesBefore = 0
  let bytesAfter = 0
  do {
    const page = await scanPage(cursor, reviewsKey('*'), COMPACT_SCAN_COUNT)
    scanned += page.keys.length
    for (let i = 0; i < page.keys.length; i += COMPACT_READ_BATCH) {
      const keys = page.keys.slice(i, i + COMPACT_READ_BATCH)
      const values = await r.mget(...keys)
      const p = r.pipeline()
      let queued = 0
      keys.forEach((key, j) => {
        const record = parseMaybe(values[j])
        if (!record || typeof record !== 'object') return
        if (isCompact(record)) {
          alreadyCompact++
          return
        }
        const before = JSON.stringify(record).length
        const packed = JSON.stringify(encodeRecord(record))
        bytesBefore += before
        bytesAfter += packed.length
        p.set(key, packed)
        queued++
      })
      if (queued) {
        await p.exec()
        rewritten += queued
      }
    }
    cursor = page.next
  } while (cursor !== '0' && Date.now() - started < budgetMs)

  return {
    done: cursor === '0',
    cursor,
    scanned,
    rewritten,
    alreadyCompact,
    savedMB: +((bytesBefore - bytesAfter) / 1e6).toFixed(2),
    elapsedMs: Date.now() - started,
  }
}
