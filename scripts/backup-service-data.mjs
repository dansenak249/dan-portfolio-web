// Download a backup of the service-data review cache before anything destructive
// ------------------------------------------------------------------------------
// Pages through GET /api/vgen-service-data/storage?backup=<pattern> on the
// deployed site (the live database is reachable only from there) and writes one
// gzipped NDJSON file per pattern into ./backups/, one { k, v } object per line.
//
// Run from the web project root with the env file that holds VGEN_ADMIN_SECRET:
//   node --env-file=.env scripts/backup-service-data.mjs [siteUrl]
//
// Restoring a key is SET k JSON.stringify(v): every value in these prefixes was
// written with JSON.stringify, and the endpoint returns it parsed.

import { createWriteStream, mkdirSync } from 'node:fs'
import { createGzip } from 'node:zlib'
import { once } from 'node:events'
import { join } from 'node:path'

const SITE = (process.argv[2] || 'https://dansenak249.com').replace(/\/$/, '')
const PATTERNS = ['vgsd:reviews:*', 'vgsd:meta:*']
const MAX_RETRIES = 4

const secret = process.env.VGEN_ADMIN_SECRET
if (!secret) {
  console.error('VGEN_ADMIN_SECRET is missing. Run with: node --env-file=.env scripts/backup-service-data.mjs')
  process.exit(1)
}

async function fetchPage(match, cursor, skip) {
  const url = `${SITE}/api/vgen-service-data/storage?backup=${encodeURIComponent(match)}&cursor=${cursor}&skip=${skip}`
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { authorization: `Bearer ${secret}` } })
      const body = await res.json()
      if (!res.ok || !body.ok) throw new Error(body.error || `HTTP ${res.status}`)
      return body
    } catch (error) {
      if (attempt >= MAX_RETRIES) throw error
      console.warn(`  retry ${attempt} after: ${error.message}`)
      await new Promise((resolve) => setTimeout(resolve, 3000 * attempt))
    }
  }
}

async function backup(match, dir, stamp) {
  const file = join(dir, `${match.replace(/[:*]+/g, '-').replace(/-+$/, '')}-${stamp}.ndjson.gz`)
  const gzip = createGzip()
  const out = createWriteStream(file)
  gzip.pipe(out)

  const seen = new Set()
  let cursor = '0'
  let skip = 0
  let pages = 0
  let duplicates = 0
  for (;;) {
    const page = await fetchPage(match, cursor, skip)
    pages++
    for (const entry of page.entries) {
      // SCAN may return a key twice; the backup keeps the first copy.
      if (seen.has(entry.k)) {
        duplicates++
        continue
      }
      seen.add(entry.k)
      if (!gzip.write(JSON.stringify(entry) + '\n')) await once(gzip, 'drain')
    }
    process.stdout.write(`\r  ${match}: ${seen.size} keys, ${pages} pages`)
    if (page.done) break
    cursor = page.cursor
    skip = page.skip
  }
  gzip.end()
  await once(out, 'finish')
  console.log(`\n  -> ${file} (${seen.size} keys, ${duplicates} duplicates dropped)`)
  return { match, file, keys: seen.size }
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const dir = join(process.cwd(), 'backups')
mkdirSync(dir, { recursive: true })

const results = []
for (const match of PATTERNS) results.push(await backup(match, dir, stamp))
console.log('\nDone:')
for (const r of results) console.log(`  ${r.match}  ${r.keys} keys  ${r.file}`)
