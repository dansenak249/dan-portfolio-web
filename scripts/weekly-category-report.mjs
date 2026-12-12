// Weekly category report: completed orders last week + the top 5 artists
// ----------------------------------------------------------------------
// Runs on GitHub Actions every Monday morning (see
// .github/workflows/weekly-report.yml) and emails the result through Gmail.
//
// Everything is read LIVE from VGen's public API, not from the site's Upstash
// database: the stored data is refreshed only when the rotation reaches a
// category (every week or two), which is too stale for a weekly figure, and a
// direct read costs zero Redis commands against the free-tier budget.
//
//   1. Crawl the whole category through the public search endpoint.
//   2. For every listing whose artist has any reviews at all, read the review
//      feed newest-first and stop as soon as it passes the start of the week.
//   3. Count reviews per artist inside the window.
//
// Reviews stand in for completed orders, as everywhere else in this project:
// VGen publishes no per-order feed, and a client can only review a commission
// once it is complete. Not every client leaves one, so these are lower bounds.
//
// Usage:
//   node scripts/weekly-category-report.mjs --dry-run        print, no email
//   GMAIL_USER=... GMAIL_APP_PASSWORD=... node scripts/weekly-category-report.mjs
// Optional: REPORT_TO (defaults to GMAIL_USER).

import { writeFileSync } from 'node:fs'

const CATEGORY_ID = 'rechY6VVD1EyfZbHe'
const CATEGORY_LABEL = 'Illustration Animation (animation-only)'
const TOP_N = 5
// The week is counted in Vietnam time (UTC+7), Monday 00:00 to Monday 00:00.
const TZ_OFFSET_HOURS = 7

const SEARCH_URL = 'https://api.vgen.co/commission/services/search'
const REVIEWS_URL = 'https://api.vgen.co/discoverability/reviews/service/'
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const REVIEW_PAGE_SIZE = 20 // API hard cap
const MAX_REVIEW_PAGES = 10 // 200 reviews in one week from one listing is far past anything seen
const MAX_SEARCH_PAGES = 400
const CONCURRENCY = 4
const PAGE_GAP_MS = 250
const MAX_TRIES = 4
const TRANSIENT = new Set([403, 408, 429, 500, 502, 503, 504])
// Above this share of failed review feeds the totals are flagged as incomplete
// in the email rather than presented as the week's real figure.
const MAX_ERROR_SHARE = 0.05

const DAY_MS = 24 * 60 * 60 * 1000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The most recent full week, Monday 00:00 to Monday 00:00 in local time.
 * @param {number} now epoch ms
 * @returns {{ start: number, end: number }}
 */
export function lastFullWeek(now) {
  const offset = TZ_OFFSET_HOURS * 60 * 60 * 1000
  const local = new Date(now + offset)
  const daysSinceMonday = (local.getUTCDay() + 6) % 7
  const mondayLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) -
    daysSinceMonday * DAY_MS
  const end = mondayLocal - offset
  return { start: end - 7 * DAY_MS, end }
}

async function request(url, init = {}) {
  let lastError = null
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        headers: { accept: 'application/json', 'user-agent': BROWSER_UA, ...(init.headers || {}) },
        signal: AbortSignal.timeout(30000),
      })
      if (res.ok) return res.json()
      lastError = new Error(`HTTP ${res.status} for ${url}`)
      if (!TRANSIENT.has(res.status)) throw lastError
    } catch (error) {
      lastError = error
    }
    if (attempt < MAX_TRIES) await sleep(1000 * 2 ** attempt)
  }
  throw lastError
}

async function crawlCategory() {
  const services = new Map()
  let cursor = null
  for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
    const data = await request(SEARCH_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        cursor,
        // The plural key is the one VGen honours; see src/lib/vgenServiceData/fetchCategory.js.
        filters: { artist: {}, service: { searchCategoryIDs: [CATEGORY_ID], searchCategoryVariantKeys: [] } },
        sortType: 'relevance',
        textQuery: '',
      }),
    })
    const items = Array.isArray(data && data.services) ? data.services : []
    for (const item of items) {
      if (!item.serviceID || services.has(item.serviceID)) continue
      const user = item.user || {}
      const stats = item.artistReviewStats || {}
      services.set(item.serviceID, {
        serviceID: item.serviceID,
        userID: item.userID,
        serviceName: item.serviceName || '',
        username: user.username || null,
        displayName: user.displayName || null,
        artistTotalReviews: typeof stats.totalReviews === 'number' ? stats.totalReviews : 0,
      })
    }
    const next = data && data.nextCursor
    if (!next || next === cursor || items.length < 20) break
    cursor = next
    await sleep(PAGE_GAP_MS)
  }
  return [...services.values()]
}

// Reviews left on one listing inside [start, end). The feed is newest-first,
// so paging stops at the first review older than the window.
async function reviewsInWindow(serviceID, start, end) {
  let count = 0
  for (let page = 0; page < MAX_REVIEW_PAGES; page++) {
    const url = `${REVIEWS_URL}${encodeURIComponent(serviceID)}?offset=${page * REVIEW_PAGE_SIZE}&limit=${REVIEW_PAGE_SIZE}`
    const items = await request(url)
    const list = Array.isArray(items) ? items : []
    let passedStart = false
    for (const review of list) {
      const created = Date.parse(review && review.created)
      if (!Number.isFinite(created)) continue
      if (created < start) {
        passedStart = true
        continue
      }
      if (created < end) count++
    }
    if (passedStart || list.length < REVIEW_PAGE_SIZE) break
  }
  return count
}

async function countAll(services, start, end) {
  const results = []
  const errors = []
  let next = 0
  async function worker() {
    while (next < services.length) {
      const svc = services[next++]
      try {
        const count = await reviewsInWindow(svc.serviceID, start, end)
        if (count > 0) results.push({ ...svc, count })
      } catch (error) {
        errors.push({ serviceID: svc.serviceID, message: error.message })
      }
      await sleep(PAGE_GAP_MS)
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
  return { results, errors }
}

/**
 * Group listing counts by artist and rank them.
 * @param {{ userID: string, username: string|null, displayName: string|null, serviceName: string, count: number }[]} rows
 */
export function rankArtists(rows) {
  const byArtist = new Map()
  for (const row of rows) {
    const a = byArtist.get(row.userID) || {
      userID: row.userID,
      username: row.username,
      displayName: row.displayName,
      count: 0,
      services: [],
    }
    a.count += row.count
    a.services.push({ serviceName: row.serviceName, count: row.count })
    byArtist.set(row.userID, a)
  }
  return [...byArtist.values()]
    .map((a) => ({ ...a, services: a.services.sort((x, y) => y.count - x.count) }))
    .sort((x, y) => y.count - x.count || String(x.username).localeCompare(String(y.username)))
}

function fmtDay(ms) {
  const d = new Date(ms + TZ_OFFSET_HOURS * 60 * 60 * 1000)
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

function buildReport({ start, end, total, ranked, scanned, listed, errors }) {
  const range = `${fmtDay(start)} – ${fmtDay(end - DAY_MS)}`
  const incomplete = scanned > 0 && errors.length / scanned > MAX_ERROR_SHARE
  const top = ranked.slice(0, TOP_N)
  // A cut at exactly TOP_N drops whoever ties with the last place arbitrarily,
  // so the report says how many more share that count.
  const lastCount = top.length === TOP_N ? top[TOP_N - 1].count : null
  const tied = lastCount === null ? 0 : ranked.slice(TOP_N).filter((a) => a.count === lastCount).length
  const tieNote = tied ? `+${tied} artist khác cũng có ${lastCount} đơn` : ''
  const subject = `[VGen] ${CATEGORY_LABEL}: ${total} đơn hoàn thành (${range})`

  const textLines = [
    `${CATEGORY_LABEL}`,
    `Tuần ${range} (giờ Việt Nam)`,
    '',
    `Đơn hoàn thành: ${total}`,
    `Số artist có đơn: ${ranked.length}`,
    '',
    `Top ${TOP_N}:`,
    ...top.map((a, i) => `${i + 1}. ${a.displayName || a.username} (@${a.username}) - ${a.count} đơn`),
    tieNote,
    '',
    `Đã quét ${scanned}/${listed} listing (bỏ qua listing của artist chưa có review nào).`,
    incomplete ? `CẢNH BÁO: ${errors.length} listing không đọc được, số liệu có thể thiếu.` : '',
    'Đơn hoàn thành được đếm qua review, nên là con số tối thiểu.',
  ].filter((line) => line !== '')

  const rows = top.map((a, i) => {
    const name = escapeHtml(a.displayName || a.username)
    const link = a.username ? `https://vgen.co/${encodeURIComponent(a.username)}` : '#'
    const services = a.services.map((s) => `${escapeHtml(s.serviceName)} (${s.count})`).join('<br>')
    return `<tr>
      <td style="padding:10px 8px;font:600 18px Georgia,serif;color:#6C6284;vertical-align:top">${i + 1}</td>
      <td style="padding:10px 8px;vertical-align:top">
        <a href="${link}" style="color:#221A31;font-weight:600;text-decoration:none">${name}</a>
        <span style="color:#6C6284">@${escapeHtml(a.username)}</span>
        <div style="font-size:12px;color:#6C6284;margin-top:4px">${services}</div>
      </td>
      <td style="padding:10px 8px;text-align:right;font:700 20px Arial,sans-serif;color:#2F8F86;vertical-align:top">${a.count}</td>
    </tr>`
  }).join('')

  const html = `<!doctype html><html><body style="margin:0;background:#EDE7F3;font-family:Arial,sans-serif;color:#221A31">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px">
    <div style="font:500 11px monospace;letter-spacing:.16em;text-transform:uppercase;color:#6C6284">VGen · Weekly report</div>
    <h1 style="font-size:22px;margin:8px 0 2px">${escapeHtml(CATEGORY_LABEL)}</h1>
    <div style="color:#6C6284;font-size:14px">Tuần ${range} (giờ Việt Nam)</div>
    <div style="background:#FCFAFD;border:1px solid #DAD1E4;border-radius:14px;padding:18px 20px;margin-top:18px">
      <div style="font-size:13px;color:#6C6284">Đơn hoàn thành</div>
      <div style="font:800 44px Arial,sans-serif;color:#2F8F86;line-height:1.1">${total}</div>
      <div style="font-size:13px;color:#6C6284">${ranked.length} artist có đơn trong tuần</div>
    </div>
    <div style="background:#FCFAFD;border:1px solid #DAD1E4;border-radius:14px;padding:12px 12px;margin-top:14px">
      <div style="font:500 11px monospace;letter-spacing:.16em;text-transform:uppercase;color:#6C6284;padding:6px 8px">Top ${TOP_N} artist</div>
      <table style="width:100%;border-collapse:collapse">${rows || '<tr><td style="padding:10px 8px;color:#6C6284">Không có đơn nào trong tuần.</td></tr>'}</table>
      ${tieNote ? `<div style="font-size:12px;color:#6C6284;padding:4px 8px 6px">${escapeHtml(tieNote)}</div>` : ''}
    </div>
    ${incomplete ? `<p style="color:#E1275F;font-size:13px">Cảnh báo: ${errors.length} listing không đọc được, số liệu có thể thiếu.</p>` : ''}
    <p style="font-size:12px;color:#6C6284;margin-top:18px">Đã quét ${scanned}/${listed} listing trong category (bỏ qua listing của artist chưa có review nào). Đơn hoàn thành được đếm qua review, vì VGen không công khai số đơn theo tuần, nên đây là con số tối thiểu.</p>
  </div></body></html>`

  return { subject, text: textLines.join('\n'), html }
}

// Gmail's SMTP login accepts a bare username, so a secret saved as "name"
// instead of "name@gmail.com" signs in fine and then fails as a recipient.
function asAddress(value) {
  const trimmed = String(value || '').trim()
  if (!trimmed) return ''
  return trimmed.includes('@') ? trimmed : `${trimmed}@gmail.com`
}

function masked(address) {
  const [name, domain] = address.split('@')
  return `${name.slice(0, 2)}***@${domain}`
}

async function sendMail(report) {
  const user = asAddress(process.env.GMAIL_USER)
  const pass = String(process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '')
  if (!user || !pass) throw new Error('GMAIL_USER and GMAIL_APP_PASSWORD must be set to send the email.')
  const to = asAddress(process.env.REPORT_TO) || user
  const { default: nodemailer } = await import('nodemailer')
  const transport = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass } })
  await transport.sendMail({
    from: `VGen Weekly <${user}>`,
    to,
    subject: report.subject,
    text: report.text,
    html: report.html,
  })
  return to
}

async function main() {
  const dryRun = process.argv.includes('--dry-run') || process.env.DRY_RUN === '1'
  const { start, end } = lastFullWeek(Date.now())
  console.log(`Window: ${new Date(start).toISOString()} -> ${new Date(end).toISOString()}`)

  const listed = await crawlCategory()
  // An artist with no reviews anywhere cannot have received one this week.
  const candidates = listed.filter((s) => s.artistTotalReviews > 0)
  console.log(`Listings: ${listed.length}, with reviewed artists: ${candidates.length}`)

  const { results, errors } = await countAll(candidates, start, end)
  const total = results.reduce((sum, r) => sum + r.count, 0)
  const ranked = rankArtists(results)
  console.log(`Completed orders: ${total} across ${ranked.length} artists, ${errors.length} feed errors`)

  const report = buildReport({ start, end, total, ranked, scanned: candidates.length, listed: listed.length, errors })
  console.log('\n' + report.text + '\n')

  if (dryRun) {
    const out = process.env.REPORT_HTML || 'weekly-report-preview.html'
    writeFileSync(out, report.html)
    console.log(`Dry run: email not sent. HTML preview written to ${out}`)
    return
  }
  const to = await sendMail(report)
  console.log(`Email sent to ${masked(to)}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
