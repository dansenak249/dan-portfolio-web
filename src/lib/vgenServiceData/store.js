// VGen service-data store (Upstash Redis)
// ---------------------------------------
// Sibling of src/lib/vgen/store.js but for the competitor-analysis tool. Same
// connection convention (KV_REST_API_URL / KV_REST_API_TOKEN, injected by Vercel
// when an Upstash store is linked; locally from `.env.local`).
//
// Unlike the trending collector, review data is append-only and self-timestamped
// on VGen's side: one full fetch already yields the complete history, so there
// are NO periodic snapshots here. We just cache the latest full pull per service
// and overwrite it on refresh.
//
// Storage layout:
//   vgsd:services            -> JSON array of { serviceID, categoryID, serviceName }
//                               (categoryID is VGen's opaque searchCategoryID; the
//                                readable type is resolved DYNAMICALLY from the
//                                category map so a rename never unlinks a service.
//                                serviceName is the harvested title, kept so the
//                                dashboard can show which listing a row is)
//   vgsd:reviews:<serviceID> -> compact JSON (see reviewCodec.js); readers get
//                               { serviceID, artistUserID, count, reviews, fetchedAt }
//   vgsd:meta:<serviceID>    -> JSON { serviceID, artistUserID, count, fetchedAt } (lightweight)
//
// The watchlist is NOT seeded with defaults (empty is a valid state); the user
// declares services manually in the dashboard.

import { Redis } from '@upstash/redis'
import { encodeRecord, decodeRecord } from './reviewCodec'

const NS = 'vgsd'

const HAS_KV = Boolean(
  process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN
)

const redis = HAS_KV
  ? new Redis({
      url: process.env.KV_REST_API_URL,
      token: process.env.KV_REST_API_TOKEN,
    })
  : null

const SERVICES_KEY = `${NS}:services`
const CATEGORIES_KEY = `${NS}:categories`
// Exported for storage.js, which sweeps these keys by prefix.
export const reviewsKey = (serviceID) => `${NS}:reviews:${serviceID}`
export const metaKey = (serviceID) => `${NS}:meta:${serviceID}`
const artistKey = (userID) => `${NS}:artist:${userID}`

export function ensureRedis() {
  if (!redis) {
    throw new Error(
      'Upstash Redis is not configured (missing KV_REST_API_URL / KV_REST_API_TOKEN)'
    )
  }
  return redis
}

// Upstash auto-parses JSON object values, but a value written as a raw string
// comes back as a string — tolerate both.
export function parseMaybe(value) {
  if (value == null) return null
  return typeof value === 'string' ? JSON.parse(value) : value
}

/**
 * The declared service watchlist. Empty is valid (no default seeding).
 * @returns {Promise<{ serviceID: string, categoryID: string, serviceName: string }[]>}
 */
export async function getServices() {
  const stored = parseMaybe(await ensureRedis().get(SERVICES_KEY))
  return Array.isArray(stored) ? stored : []
}

/**
 * @param {{ serviceID: string, categoryID?: string, serviceName?: string }[]} list
 */
export async function setServices(list) {
  await ensureRedis().set(SERVICES_KEY, JSON.stringify(list))
}

/**
 * The category map: VGen's opaque searchCategoryID -> a readable name, edited
 * from the dashboard GUI (so no code push is needed to rename a category).
 * Stored as an ordered array to preserve the editor's row order. Empty is valid.
 * @returns {Promise<{ categoryID: string, categoryName: string, color?: string }[]>}
 */
export async function getCategoryMap() {
  const stored = parseMaybe(await ensureRedis().get(CATEGORIES_KEY))
  return Array.isArray(stored) ? stored : []
}

/**
 * @param {{ categoryID: string, categoryName: string, color?: string }[]} list
 */
export async function setCategoryMap(list) {
  await ensureRedis().set(CATEGORIES_KEY, JSON.stringify(list))
}

// The Shop map is a SEPARATE table because VGen's Shop taxonomy is a separate
// table - different catalogues, different categories, only partly overlapping
// ids. It is deliberately the same SHAPE, so the editor, the crawl and the
// rotation can treat a row from either the same way.
const SHOP_CATEGORIES_KEY = `${NS}:shop:categories`

/**
 * The Shop category map, in editor row order. Empty is valid.
 * @returns {Promise<{ categoryID: string, categoryName: string, color?: string,
 *   defaultName?: string, auto?: boolean }[]>}
 */
export async function getShopCategoryMap() {
  const stored = parseMaybe(await ensureRedis().get(SHOP_CATEGORIES_KEY))
  return Array.isArray(stored) ? stored : []
}

/**
 * @param {{ categoryID: string, categoryName: string, color?: string }[]} list
 */
export async function setShopCategoryMap(list) {
  await ensureRedis().set(SHOP_CATEGORIES_KEY, JSON.stringify(list))
}

const DAY_MS = 24 * 60 * 60 * 1000

// Review activity is stored as fixed-width 30-day bins rather than one counter
// per question. 24 bins reach back 720 days, which covers every span anyone has
// asked for.
//
// 30 is not an arbitrary bin width: it makes bin 0 EXACTLY the trailing 30 days,
// so the figure the dashboard sorts on and the figure a consumer derives are the
// same arithmetic rather than two definitions that drift apart.
export const REVIEW_BIN_DAYS = 30
export const REVIEW_BIN_COUNT = 24

// Review counts per 30-day bin, measured at the moment of the pull.
//
// Computed HERE, at write time, rather than by whoever reads the data later.
// The reviews are already in hand, so it costs nothing; deriving it on read
// means loading every review payload, which is exactly the megabytes-per-batch
// problem the lightweight meta record exists to avoid.
//
// This replaced a set of fixed last30/last90/last365 counters. Storing one
// counter per window meant every NEW question needed a schema change AND a full
// rotation sweep to backfill it -- and until that sweep finished the field read
// null everywhere, which is indistinguishable from "quiet listing" to anyone
// downstream. Bins answer any multiple of 30 days by summing a prefix, so the
// next question of that shape costs nothing.
//
// It also replaced a per-review offset array, which could answer ANY span but
// grew with the review count -- unbounded on heavy listings, on a record whose
// entire purpose is to stay small enough to MGET 200 at a time. Bins are a fixed
// 24 numbers whether the listing has two reviews or a thousand. The price is
// resolution: spans that are not a multiple of 30 days are no longer derivable.
//
// last30 stays stored alongside because the dashboard sorts on it and
// recomputing it per row on every render is wasted work. It is redundant BY
// DESIGN -- it is exactly bin 0 -- and the export asserts the two agree rather
// than trusting either.
//
// Bins are relative to `asOf`, NOT to when someone reads them, and unlike the
// offsets they replaced a bin CANNOT be shifted exactly to re-anchor on today.
// That is why asOf travels with them instead of being left implicit.
function reviewWindows(reviews, asOf) {
  const now = Date.parse(asOf)
  const out = { last30: 0, reviewBins: new Array(REVIEW_BIN_COUNT).fill(0) }
  if (!Array.isArray(reviews) || !Number.isFinite(now)) return out
  for (const review of reviews) {
    const created = Date.parse(review && review.created)
    if (!Number.isFinite(created)) continue
    const age = now - created
    // Future-dated reviews are clock skew, not activity; counting them would
    // inflate the freshest bin, which is the one most likely to be quoted.
    if (age < 0) continue
    const bin = Math.floor(Math.floor(age / DAY_MS) / REVIEW_BIN_DAYS)
    if (bin >= REVIEW_BIN_COUNT) continue
    out.reviewBins[bin]++
  }
  // Bin 0 IS the trailing 30 days, so this is a copy rather than a second count.
  out.last30 = out.reviewBins[0]
  return out
}

/**
 * Cache one service's full review pull (overwrites any previous pull).
 * @param {string} serviceID
 * @param {{ artistUserID: string|null, count: number, reviews: object[] }} payload
 * @param {string} fetchedAt ISO timestamp of this fetch
 */
export async function setCachedReviews(serviceID, payload, fetchedAt) {
  const r = ensureRedis()
  const reviews = Array.isArray(payload.reviews) ? payload.reviews : []
  const windows = reviewWindows(reviews, fetchedAt)
  const record = {
    serviceID,
    artistUserID: payload.artistUserID ?? null,
    count: payload.count ?? reviews.length,
    reviews,
    fetchedAt,
    // The census's artist review total AT THE TIME OF THIS PULL. The next run
    // compares it against the fresh census to decide whether anything can have
    // changed, which is what lets an unchanged service be skipped instead of
    // re-fetched and re-written.
    sourceTotalReviews: payload.sourceTotalReviews ?? null,
  }
  // Stored compact (see reviewCodec.js). The windows are NOT written here any
  // more: the meta record below carries them and is what every reader of them
  // uses, so a second copy on the heavy record was pure storage cost.
  await r.set(reviewsKey(serviceID), JSON.stringify(encodeRecord(record)))
  // Lightweight meta lets the dashboard show freshness without loading reviews.
  await r.set(
    metaKey(serviceID),
    JSON.stringify({
      serviceID,
      artistUserID: record.artistUserID,
      count: record.count,
      fetchedAt,
      // Mirrored here so a freshness check can read the tiny meta record
      // instead of the full review payload.
      sourceTotalReviews: record.sourceTotalReviews,
      // Carried on the meta record specifically so the export can attach
      // recent-activity numbers to a whole category with a handful of MGETs.
      ...windows,
    })
  )
}

/**
 * Read one service's cached review pull, or null if never fetched.
 * @param {string} serviceID
 * @returns {Promise<null | { serviceID: string, artistUserID: string|null, count: number, reviews: object[], fetchedAt: string }>}
 */
export async function getCachedReviews(serviceID) {
  const stored = parseMaybe(await ensureRedis().get(reviewsKey(serviceID)))
  return stored && typeof stored === 'object' ? decodeRecord(stored) : null
}

/**
 * Batch-read many services' cached review pulls in ONE round trip (Redis MGET)
 * instead of N sequential GETs. This is what keeps a plain page load fast as the
 * watchlist grows (sequential per-service reads were the dominant load-time cost).
 * @param {string[]} serviceIDs
 * @returns {Promise<Object<string, null | object>>} map serviceID -> record|null
 */
export async function getCachedReviewsMany(serviceIDs) {
  const ids = Array.isArray(serviceIDs) ? serviceIDs : []
  const out = {}
  if (!ids.length) return out
  const values = await ensureRedis().mget(...ids.map(reviewsKey))
  ids.forEach((id, i) => {
    const v = parseMaybe(values[i])
    out[id] = v && typeof v === 'object' ? decodeRecord(v) : null
  })
  return out
}

/**
 * Batch-read the lightweight freshness records.
 *
 * Deciding whether a service needs re-pulling only needs its last-fetched time
 * and the review total it was fetched against — a couple of hundred bytes. The
 * full cached payload carries every review, so reading those in bulk sends
 * megabytes per batch and trips Upstash's 10 MB request ceiling on services with
 * long review histories. This reads the meta records instead.
 *
 * @param {string[]} serviceIDs
 * @returns {Promise<Object<string, null | object>>}
 */
export async function getMetaMany(serviceIDs) {
  const ids = Array.isArray(serviceIDs) ? serviceIDs : []
  const out = {}
  if (!ids.length) return out
  const values = await ensureRedis().mget(...ids.map(metaKey))
  ids.forEach((id, i) => {
    const v = parseMaybe(values[i])
    out[id] = v && typeof v === 'object' ? v : null
  })
  return out
}

/**
 * Lightweight freshness record for one service (no reviews array).
 * @param {string} serviceID
 * @returns {Promise<null | { serviceID: string, artistUserID: string|null, count: number, fetchedAt: string }>}
 */
export async function getMeta(serviceID) {
  const stored = parseMaybe(await ensureRedis().get(metaKey(serviceID)))
  return stored && typeof stored === 'object' ? stored : null
}

/**
 * Drop a service's cached reviews + meta (called when it leaves the watchlist).
 * @param {string} serviceID
 */
export async function purgeService(serviceID) {
  const r = ensureRedis()
  await r.del(reviewsKey(serviceID))
  await r.del(metaKey(serviceID))
}

/**
 * Cached artist display name (resolved from the portfolio endpoint on refresh),
 * or null if never resolved. Kept separate so a name lookup is a cheap read and
 * survives across refreshes without re-fetching every time.
 * @param {string} userID
 * @returns {Promise<null | { userID: string, username: string|null, displayName: string|null }>}
 */
export async function getArtistName(userID) {
  const stored = parseMaybe(await ensureRedis().get(artistKey(userID)))
  return stored && typeof stored === 'object' ? stored : null
}

/**
 * Batch-read many artists' cached names in ONE round trip (Redis MGET). Used on
 * every request to resolve display names without N sequential reads.
 * @param {string[]} userIDs
 * @returns {Promise<Object<string, null | { userID: string, username: string|null, displayName: string|null }>>}
 */
export async function getArtistNamesMany(userIDs) {
  const ids = Array.isArray(userIDs) ? userIDs : []
  const out = {}
  if (!ids.length) return out
  const values = await ensureRedis().mget(...ids.map(artistKey))
  ids.forEach((id, i) => {
    const v = parseMaybe(values[i])
    out[id] = v && typeof v === 'object' ? v : null
  })
  return out
}

/**
 * @param {string} userID
 * @param {{ username: string|null, displayName: string|null }} name
 */
export async function setArtistName(userID, name) {
  await ensureRedis().set(
    artistKey(userID),
    JSON.stringify({
      userID,
      username: name.username ?? null,
      displayName: name.displayName ?? null,
    })
  )
}

// ---------------------------------------------------------------------------
// Category listing layer (the census produced by fetchCategory.js)
// ---------------------------------------------------------------------------
// Layout:
//   vgsd:cat:<categoryID>:meta       -> { categoryID, count, chunks, pages,
//                                         duplicates, offCategory, startedAt,
//                                         finishedAt }
//   vgsd:cat:<categoryID>:chunk:<i>  -> slim service records (CHUNK_SIZE each)
//   vgsd:cat:<categoryID>:job        -> in-progress crawl state
//
// Services are stored in CHUNKS rather than one key per service. A category runs
// to a few thousand services; one key each would mean thousands of Redis writes
// per refresh (the metered cost here is commands, not bytes), while one key for
// the whole category would push a single value past the request size limit.
// A few hundred per chunk keeps both in bounds.
const CHUNK_SIZE = 300

/**
 * Namespace a category key for the SHOP census.
 *
 * Shop and Commission share the chunk / meta / job / top machinery below, and
 * 36 of their category ids are literally the same string, so the two censuses
 * would overwrite each other without this. Prefixing the key rather than
 * threading a scope argument through a dozen functions keeps one implementation
 * of the storage and makes the collision impossible by construction.
 *
 * @param {string} categoryID
 * @returns {string} the key to pass to the category store functions
 */
export const shopKey = (categoryID) => 'shop:' + categoryID

/**
 * The id of a census row, whichever marketplace it came from.
 *
 * A row is a service on the Commission side and a product on the Shop side, and
 * both go through the same chunk machinery. The readers used to test
 * `row.serviceID` alone, which meant every product ever crawled was dropped on
 * the way out - the crawl stored them correctly and the table showed nothing.
 *
 * @param {object} row
 * @returns {string|null}
 */
const rowID = (row) => {
  if (!row) return null
  if (typeof row.serviceID === 'string') return row.serviceID
  if (typeof row.productID === 'string') return row.productID
  return null
}

const catMetaKey = (categoryID) => `${NS}:cat:${categoryID}:meta`
const catChunkKey = (categoryID, i) => `${NS}:cat:${categoryID}:chunk:${i}`
const catJobKey = (categoryID) => `${NS}:cat:${categoryID}:job`
// The best CENSUS_KEEP services found so far, carried through a running crawl.
// Kept OUT of the job record on purpose: the job is read and written on every
// slice, while this is only touched when a slice actually beats the current
// worst score - which, after the first few slices, it usually does not.
const catTopKey = (categoryID) => `${NS}:cat:${categoryID}:top`

/**
 * In-progress crawl state, or null when no crawl is running.
 * @param {string} categoryID
 */
export async function getCategoryJob(categoryID) {
  const stored = parseMaybe(await ensureRedis().get(catJobKey(categoryID)))
  return stored && typeof stored === 'object' ? stored : null
}

/**
 * @param {string} categoryID
 * @param {object} job
 */
export async function setCategoryJob(categoryID, job) {
  await ensureRedis().set(catJobKey(categoryID), JSON.stringify(job))
}

/** @param {string} categoryID */
export async function clearCategoryJob(categoryID) {
  await ensureRedis().del(catJobKey(categoryID))
}

/**
 * Write one chunk of slim service records.
 * @param {string} categoryID
 * @param {number} index
 * @param {object[]} services
 */
export async function setCategoryChunk(categoryID, index, services) {
  await ensureRedis().set(catChunkKey(categoryID, index), JSON.stringify(services))
}

/**
 * The finished census summary for one category, or null if never crawled.
 * @param {string} categoryID
 */
export async function getCategoryMeta(categoryID) {
  const stored = parseMaybe(await ensureRedis().get(catMetaKey(categoryID)))
  return stored && typeof stored === 'object' ? stored : null
}

/**
 * @param {string} categoryID
 * @param {object} meta
 */
export async function setCategoryMeta(categoryID, meta) {
  await ensureRedis().set(catMetaKey(categoryID), JSON.stringify(meta))
}

/**
 * Read every stored service for one category (all chunks, in order). Chunks are
 * read in ONE round trip so load time stays flat as a category grows.
 * @param {string} categoryID
 * @returns {Promise<object[]>}
 */
export async function listCategoryServices(categoryID) {
  const meta = await getCategoryMeta(categoryID)
  if (!meta || !meta.chunks) return []
  const keys = []
  for (let i = 0; i < meta.chunks; i++) keys.push(catChunkKey(categoryID, i))
  const values = await ensureRedis().mget(...keys)
  const out = []
  // Duplicates are only suppressed within a crawl slice, so a service can land
  // in two chunks when VGen reshuffles mid-crawl. De-duplicate on the way out;
  // first occurrence wins.
  const seen = new Set()
  for (const value of values) {
    const rows = parseMaybe(value)
    if (!Array.isArray(rows)) continue
    for (const row of rows) {
      const id = rowID(row)
      if (!id) continue
      if (seen.has(id)) continue
      seen.add(id)
      out.push(row)
    }
  }
  return out
}

/**
 * Read chunks 0..count-1 without consulting meta.
 *
 * listCategoryServices() derives the chunk count from meta, which is only
 * written once a crawl finishes — so a crawl that wants to read back what it
 * just stored cannot use it. Doing so returned an empty list and, in the trim
 * step, took that to mean "nothing to keep".
 *
 * @param {string} categoryID
 * @param {number} count number of chunks written
 * @returns {Promise<object[]>}
 */
export async function readCategoryChunks(categoryID, count) {
  const out = []
  const seen = new Set()
  for await (const rows of iterateCategoryChunks(categoryID, count)) {
    for (const row of rows) {
      const id = rowID(row)
      if (!id) continue
      if (seen.has(id)) continue
      seen.add(id)
      out.push(row)
    }
  }
  return out
}

// How many chunks to pull per round trip while streaming. Twenty chunks is a few
// megabytes: enough to be efficient, small enough that a category in the
// hundreds of thousands never lands in memory all at once.
const CHUNK_READ_BATCH = 20
// Keys per DEL command. Same reasoning as CHUNK_READ_BATCH: bounded so one
// command cannot grow past what the server will accept.
const DELETE_BATCH = 20

/**
 * Yield stored services a batch of chunks at a time.
 *
 * readCategoryChunks() loads everything at once, which is fine for a few
 * thousand services and impossible for a few hundred thousand — a single MGET of
 * every chunk would be tens of megabytes inside one serverless invocation. The
 * trim step streams instead, so its cost is bounded by the batch rather than by
 * how large the category turned out to be.
 *
 * @param {string} categoryID
 * @param {number} count number of chunks written
 */
export async function* iterateCategoryChunks(categoryID, count) {
  if (!count) return
  const r = ensureRedis()
  for (let start = 0; start < count; start += CHUNK_READ_BATCH) {
    const keys = []
    for (let i = start; i < Math.min(start + CHUNK_READ_BATCH, count); i++) {
      keys.push(catChunkKey(categoryID, i))
    }
    const values = await r.mget(...keys)
    for (const value of values) {
      const rows = parseMaybe(value)
      if (!Array.isArray(rows)) continue
      yield rows.filter((row) => rowID(row) !== null)
    }
  }
}

// ---- one fetch at a time -------------------------------------------------
//
// Crawling is the only thing here that hits VGen hard, and several at once is
// how you get rate-limited, or how two crawls of one category end up fighting
// over the same job record. There is exactly ONE fetch lease for the whole
// tool, and every driver goes through it: the row buttons, the rotation, and
// anything calling the endpoints directly.
//
// It is a LEASE, not a flag. A browser tab can close mid-crawl and a serverless
// function can die, and neither gets to leave the tool locked forever - the key
// carries a TTL and the holder renews it on every slice.
const fetchLockKey = () => `${NS}:fetch:lock`
// A manual fetch that finds the rotation holding the lease leaves this behind.
// The rotation checks it before taking the lease again and stands down, which
// is what lets a person interrupt an automatic run without anything having to
// be killed mid-slice.
const fetchClaimKey = () => `${NS}:fetch:claim`

export const FETCH_LOCK_TTL_SEC = 90
export const FETCH_CLAIM_TTL_SEC = 60

/**
 * Current lease and claim, for the dashboard to decide what to enable.
 * @returns {Promise<{ lock: object|null, claim: object|null }>}
 */
export async function getFetchLock() {
  const r = ensureRedis()
  const [lock, claim] = await Promise.all([
    r.get(fetchLockKey()),
    r.get(fetchClaimKey()),
  ])
  return { lock: parseMaybe(lock), claim: parseMaybe(claim) }
}

/**
 * Take the lease, or renew it if this holder already holds it.
 *
 * A rotation acquire additionally stands down when someone else has claimed.
 * That is the whole priority rule, and it lives here so no caller can forget it.
 *
 * @param {string} holder opaque id, stable for the life of one fetch session
 * @param {'manual'|'rotation'|'direct'} kind who is asking
 * @param {{ categoryID?: string, label?: string, phase?: string, startedAt?: string }} meta
 * @returns {Promise<{ ok: boolean, lock: object|null, reason?: string }>}
 */
export async function acquireFetchLock(holder, kind, meta = {}) {
  const r = ensureRedis()
  const record = {
    holder,
    kind,
    categoryID: meta.categoryID || null,
    label: meta.label || null,
    phase: meta.phase || null,
    startedAt: meta.startedAt || new Date().toISOString(),
    renewedAt: new Date().toISOString(),
  }

  if (kind === 'rotation') {
    const claim = parseMaybe(await r.get(fetchClaimKey()))
    if (claim && claim.holder && claim.holder !== holder) {
      return { ok: false, lock: null, reason: 'a manual fetch has claimed the lease' }
    }
  }

  // Free lease: take it.
  const taken = await r.set(fetchLockKey(), JSON.stringify(record), {
    nx: true,
    ex: FETCH_LOCK_TTL_SEC,
  })
  if (taken === 'OK' || taken === true) {
    if (kind !== 'rotation') await r.del(fetchClaimKey())
    return { ok: true, lock: record }
  }

  // Held: only the holder itself may renew. Expiry is Redis's job, so there is
  // no stale-lock arithmetic here to get wrong.
  const current = parseMaybe(await r.get(fetchLockKey()))
  if (current && current.holder === holder) {
    const renewed = { ...record, startedAt: current.startedAt || record.startedAt }
    await r.set(fetchLockKey(), JSON.stringify(renewed), { ex: FETCH_LOCK_TTL_SEC })
    if (kind !== 'rotation') await r.del(fetchClaimKey())
    return { ok: true, lock: renewed }
  }
  return { ok: false, lock: current, reason: 'held by another fetch' }
}

/**
 * Give up the lease, but only if it is still ours: a lease that expired and was
 * retaken by someone else must not be deleted out from under them.
 */
export async function releaseFetchLock(holder) {
  const r = ensureRedis()
  const current = parseMaybe(await r.get(fetchLockKey()))
  if (current && current.holder !== holder) return false
  await r.del(fetchLockKey())
  return true
}

/**
 * Ask the rotation to stand down so a person can go first. Short-lived on
 * purpose: if whoever claimed never follows through, the rotation resumes on its
 * own rather than waiting on a promise nobody kept.
 */
export async function claimFetchLock(holder, meta = {}) {
  await ensureRedis().set(
    fetchClaimKey(),
    JSON.stringify({
      holder,
      categoryID: meta.categoryID || null,
      label: meta.label || null,
      claimedAt: new Date().toISOString(),
    }),
    { ex: FETCH_CLAIM_TTL_SEC }
  )
}

export async function clearFetchClaim(holder) {
  const r = ensureRedis()
  const claim = parseMaybe(await r.get(fetchClaimKey()))
  if (claim && claim.holder !== holder) return false
  await r.del(fetchClaimKey())
  return true
}

/**
 * The running top-N of an in-flight crawl, or [] if there is none.
 * @param {string} categoryID
 * @returns {Promise<object[]>}
 */
export async function getCategoryTop(categoryID) {
  const stored = parseMaybe(await ensureRedis().get(catTopKey(categoryID)))
  return Array.isArray(stored) ? stored : []
}

/**
 * Replace the running top-N.
 * @param {string} categoryID
 * @param {object[]} rows
 */
export async function setCategoryTop(categoryID, rows) {
  await ensureRedis().set(catTopKey(categoryID), JSON.stringify(rows))
}

/**
 * Drop the running top-N. Called once a crawl finishes and its result has been
 * written to chunks, so a finished category does not keep a second copy.
 * @param {string} categoryID
 */
export async function clearCategoryTop(categoryID) {
  await ensureRedis().del(catTopKey(categoryID))
}

/**
 * Delete chunks from `fromIndex` upward. Used after a crawl trims itself down to
 * the busiest services: the earlier, larger run left chunks the shorter one no
 * longer covers, and meta.chunks alone would just orphan them.
 * @param {string} categoryID
 * @param {number} fromIndex
 * @param {number} throughIndex last index to try, inclusive
 */
export async function deleteCategoryChunks(categoryID, fromIndex, throughIndex) {
  const r = ensureRedis()
  // Batched: one round trip per DELETE_BATCH keys rather than per key. A
  // category that once held hundreds of chunks made this the slowest step in
  // the whole crawl, at one Upstash round trip apiece.
  const keys = []
  for (let i = fromIndex; i <= throughIndex; i++) keys.push(catChunkKey(categoryID, i))
  for (let i = 0; i < keys.length; i += DELETE_BATCH) {
    await r.del(...keys.slice(i, i + DELETE_BATCH))
  }
}

/**
 * Drop a category's stored census (chunks + meta + any half-finished job). Used
 * before a fresh crawl so a shrunk category cannot leave stale rows behind.
 * @param {string} categoryID
 */
export async function purgeCategory(categoryID) {
  const r = ensureRedis()
  const meta = await getCategoryMeta(categoryID)
  const chunks = (meta && meta.chunks) || 0
  if (chunks) await deleteCategoryChunks(categoryID, 0, chunks - 1)
  await r.del(catMetaKey(categoryID))
  await r.del(catJobKey(categoryID))
  await r.del(catTopKey(categoryID))
}

export { CHUNK_SIZE }

// ---------------------------------------------------------------------------
// Exchange-rate cache
// ---------------------------------------------------------------------------
// VGen's rate matrix is ~347 KB and its numbers move slowly, so the reduced
// "<CODE> -> USD" map is cached and only refetched when stale. Cached, not
// stored per price: basePrice + currency stay raw in the census, so re-rating is
// always just a re-render.
const FX_KEY = `${NS}:fx`

/** @returns {Promise<null | { fetchedAt: string, count: number, rates: Record<string, number> }>} */
export async function getExchangeRates() {
  const stored = parseMaybe(await ensureRedis().get(FX_KEY))
  return stored && typeof stored === 'object' ? stored : null
}

/** @param {{ fetchedAt: string, count: number, rates: Record<string, number> }} payload */
export async function setExchangeRates(payload) {
  await ensureRedis().set(FX_KEY, JSON.stringify(payload))
}

// ---------------------------------------------------------------------------
// Rotation state
// ---------------------------------------------------------------------------
// Where the automatic refresh has got to: which category it is working on and
// whether it is still crawling the listing or pulling reviews.
//
// Deliberately just a cursor into the work, not a schedule. Each tick reads it,
// does ONE bounded slice, and writes it back — so a missed tick, an overlapping
// tick, or a deploy mid-run costs at most a repeated slice. Nothing has to
// detect that a category "finished"; the state says what is left to do.
const ROTATION_KEY = `${NS}:rotation`

/**
 * @returns {Promise<null | { categoryID: string|null, phase: string, startedAt: string,
 *   updatedAt: string, cycles: number, lastNote: string|null }>}
 */
export async function getRotation() {
  const stored = parseMaybe(await ensureRedis().get(ROTATION_KEY))
  return stored && typeof stored === 'object' ? stored : null
}

/** @param {object} state */
export async function setRotation(state) {
  await ensureRedis().set(ROTATION_KEY, JSON.stringify(state))
}

/** Stop the rotation entirely. */
export async function clearRotation() {
  await ensureRedis().del(ROTATION_KEY)
}

// ---------------------------------------------------------------------------
// Export snapshot
// ---------------------------------------------------------------------------
// A pre-built, whole-census summary served to outside readers, so an export call
// costs ONE command instead of walking every category. Upstash bills per command
// and the census spans ~200 categories across both marketplaces; without this a
// colleague refreshing a dashboard would burn more quota in a minute than the
// rotation does in a day.
//
// Held with a TTL rather than rebuilt on write: the data behind it changes on
// every rotation tick, so a snapshot is stale the moment it is made. The TTL
// bounds HOW stale, and the rebuild is cheap because it reads in batches.
const EXPORT_SNAPSHOT_KEY = `${NS}:export:snapshot`

/** @returns {Promise<object|null>} */
export async function getExportSnapshot() {
  const stored = parseMaybe(await ensureRedis().get(EXPORT_SNAPSHOT_KEY))
  return stored && typeof stored === 'object' ? stored : null
}

/**
 * @param {object} snapshot
 * @param {number} ttlSec how long before the next reader rebuilds it
 */
export async function setExportSnapshot(snapshot, ttlSec) {
  await ensureRedis().set(EXPORT_SNAPSHOT_KEY, JSON.stringify(snapshot), {
    ex: ttlSec,
  })
}

/**
 * Census summaries for many categories in ONE round trip.
 *
 * getCategoryMeta() is fine for a single category and ruinous for a list: the
 * readers that loop over the whole map pay a command per category. MGET turns
 * that into one. Keys are already namespaced by shopKey() where needed, so this
 * serves both marketplaces.
 *
 * @param {string[]} categoryKeys
 * @returns {Promise<(object|null)[]>} aligned with `categoryKeys`
 */
export async function getCategoryMetaMany(categoryKeys) {
  if (!categoryKeys.length) return []
  const values = await ensureRedis().mget(
    ...categoryKeys.map((key) => catMetaKey(key))
  )
  return values.map((value) => {
    const parsed = parseMaybe(value)
    return parsed && typeof parsed === 'object' ? parsed : null
  })
}

/**
 * In-progress crawl state for many categories in ONE round trip. Same reasoning
 * as getCategoryMetaMany(); the census views read meta and job side by side.
 *
 * @param {string[]} categoryKeys
 * @returns {Promise<(object|null)[]>} aligned with `categoryKeys`
 */
export async function getCategoryJobMany(categoryKeys) {
  if (!categoryKeys.length) return []
  const values = await ensureRedis().mget(
    ...categoryKeys.map((key) => catJobKey(key))
  )
  return values.map((value) => {
    const parsed = parseMaybe(value)
    return parsed && typeof parsed === 'object' ? parsed : null
  })
}

/**
 * Read every stored row for MANY categories, batched across category boundaries.
 *
 * listCategoryServices() already batches the chunks of ONE category, but a reader
 * that walks the whole map still pays at least one round trip per category — with
 * ~160 commission categories that is the single largest command cost in the tool.
 * This flattens every chunk key of every category into one list and reads it in
 * CHUNK_READ_BATCH slices, so the cost follows the amount of DATA rather than the
 * number of categories.
 *
 * De-duplication stays PER CATEGORY (a row may legitimately appear in two
 * categories) and output order is unchanged: categories in the order given,
 * chunks in index order.
 *
 * @param {string[]} categoryKeys already namespaced (see shopKey) where needed
 * @param {(object|null)[]} metas aligned with `categoryKeys`, from getCategoryMetaMany
 * @returns {Promise<Map<string, object[]>>} category key -> rows (crawled ones only)
 */
export async function listCategoryServicesMany(categoryKeys, metas) {
  const out = new Map()
  // One entry per chunk to read, in the order the rows must come back out.
  const plan = []
  categoryKeys.forEach((key, i) => {
    const meta = metas[i]
    if (!meta || !meta.chunks) return
    out.set(key, [])
    for (let c = 0; c < meta.chunks; c++) {
      plan.push({ key, redisKey: catChunkKey(key, c) })
    }
  })
  if (!plan.length) return out

  const r = ensureRedis()
  const seen = new Map(Array.from(out.keys(), (key) => [key, new Set()]))
  for (let start = 0; start < plan.length; start += CHUNK_READ_BATCH) {
    const slice = plan.slice(start, start + CHUNK_READ_BATCH)
    const values = await r.mget(...slice.map((entry) => entry.redisKey))
    slice.forEach((entry, i) => {
      const rows = parseMaybe(values[i])
      if (!Array.isArray(rows)) return
      const bucket = out.get(entry.key)
      const ids = seen.get(entry.key)
      for (const row of rows) {
        const id = rowID(row)
        if (!id || ids.has(id)) continue
        ids.add(id)
        bucket.push(row)
      }
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Legacy cleanup
// ---------------------------------------------------------------------------
// Keys written by the OLD flow (declare services one by one, then pull each
// service's review feed). The category census replaces all of it: services now
// arrive from the crawl, and artist names ride along in the listing instead of
// needing their own lookup + cache.
//
// Everything still in use is deliberately absent from this list:
//   vgsd:categories  the hand-curated category map (names + colours)
//   vgsd:cat:*       the new census (chunks / meta / in-flight jobs)
//   vgsd:fx          the cached exchange rates
//   vgsd:reviews:*   the pulled review feeds
//   vgsd:meta:*      their freshness/window summaries
//
// The last two USED to be listed here, on the reading that they belonged to the
// old per-service flow. They do not. The census replaced how services are
// DISCOVERED; the review pull that follows kept the same two key shapes, so
// these patterns matched every live feed rather than any leftover. Deleting
// them would have cost far more than the data: setCachedReviews is the only
// writer, so rebuilding means re-fetching one VGen request per service, for the
// busiest ~1000 of every category, through Cloudflare.
const LEGACY_PATTERNS = [`${NS}:services`, `${NS}:artist:*`]

const SCAN_COUNT = 200

async function scanKeys(pattern) {
  const r = ensureRedis()
  const found = []
  let cursor = '0'
  do {
    const [next, keys] = await r.scan(cursor, {
      match: pattern,
      count: SCAN_COUNT,
    })
    cursor = String(next)
    if (Array.isArray(keys)) found.push(...keys)
    // Upstash returns '0' when the sweep is complete.
  } while (cursor !== '0')
  return found
}

/**
 * Find (and optionally delete) every key left over from the pre-census flow.
 *
 * @param {object} [options]
 * @param {boolean} [options.dryRun] when true, only report what WOULD go
 * @returns {Promise<{ dryRun: boolean, deleted: number, byPattern: Record<string, number>, sample: string[] }>}
 */
export async function purgeLegacyServiceData(options = {}) {
  const { dryRun = true } = options
  const r = ensureRedis()

  const byPattern = {}
  const all = []
  for (const pattern of LEGACY_PATTERNS) {
    const keys = await scanKeys(pattern)
    byPattern[pattern] = keys.length
    all.push(...keys)
  }

  if (!dryRun) {
    for (const key of all) await r.del(key)
  }

  return {
    dryRun,
    deleted: dryRun ? 0 : all.length,
    found: all.length,
    byPattern,
    // A short sample so the caller can eyeball that nothing unexpected matched.
    sample: all.slice(0, 10),
  }
}
