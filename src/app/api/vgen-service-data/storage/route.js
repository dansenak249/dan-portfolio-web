// Storage housekeeping for the service-data database (admin)
// ----------------------------------------------------------
// GET                                   -> read-only report: estimated MB per
//                                          key group, orphan counts, and how much
//                                          of the review cache is compact yet
// GET ?backup=<pattern>&cursor=&skip=   -> read-only backup page: { entries:
//                                          [{ k, v }], done, cursor, skip } for
//                                          every key matching the SCAN pattern
// POST { action: 'purge-orphans', cursor?, dryRun? }
//                                       -> delete review/meta records no census
//                                          references (DESTRUCTIVE)
// POST { action: 'compact', cursor? }   -> rewrite verbose review records into
//                                          the compact shape (lossless for every
//                                          field a reader uses)
//
// Each POST is time-boxed. When the reply says `done: false`, send its `cursor`
// back to continue. Both actions are idempotent, so repeating a page is safe.
//
// All three require `Authorization: Bearer <VGEN_ADMIN_SECRET>`, the same
// dedicated destructive-op secret purge-legacy uses; with it unset the route
// refuses everything.
//
// Order matters when the database is at its cap: purge first. Upstash rejects
// writes over quota, including the shrinking rewrites `compact` performs.

import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { storageReport, purgeOrphans, compactReviews, dumpKeys } from '@/lib/vgenServiceData/storage'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const revalidate = 0
export const maxDuration = 60

const NO_STORE = { 'Cache-Control': 'no-store' }

function isAuthorized(request) {
  const secret = process.env.VGEN_ADMIN_SECRET
  if (!secret) return false
  const header = request.headers.get('authorization') || ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : header
  const a = Buffer.from(token)
  const b = Buffer.from(secret)
  // timingSafeEqual requires equal-length buffers.
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function reply(body, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE })
}

function unauthorized() {
  return reply({ error: 'Unauthorized: send Authorization: Bearer <VGEN_ADMIN_SECRET>' }, 401)
}

function failure(label, error) {
  const message = error instanceof Error ? error.message : 'Unknown error'
  return reply({ ok: false, error: `${label} failed: ${message}` }, 500)
}

export async function GET(request) {
  if (!isAuthorized(request)) return unauthorized()
  const params = new URL(request.url).searchParams
  const match = params.get('backup')
  try {
    if (match) {
      const page = await dumpKeys({ match, cursor: params.get('cursor') || '0', skip: params.get('skip') })
      return reply({ ok: true, match, ...page })
    }
    return reply({ ok: true, ...(await storageReport()) })
  } catch (error) {
    return failure(match ? 'Backup' : 'Storage report', error)
  }
}

export async function POST(request) {
  if (!isAuthorized(request)) return unauthorized()

  let body = {}
  try {
    body = (await request.json()) || {}
  } catch {
    return reply({ ok: false, error: 'Send a JSON body with an `action`.' }, 400)
  }
  const cursor = typeof body.cursor === 'string' ? body.cursor : '0'

  try {
    if (body.action === 'purge-orphans') {
      return reply({ ok: true, action: body.action, ...(await purgeOrphans({ cursor, dryRun: body.dryRun === true })) })
    }
    if (body.action === 'compact') {
      return reply({ ok: true, action: body.action, ...(await compactReviews({ cursor })) })
    }
    return reply({ ok: false, error: "Unknown action: use 'purge-orphans' or 'compact'." }, 400)
  } catch (error) {
    return failure(String(body.action), error)
  }
}
