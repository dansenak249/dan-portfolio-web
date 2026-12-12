// Compact encoding for cached review pulls (vgsd:reviews:<serviceID>)
// ------------------------------------------------------------------
// The review cache is the bulk of the database: ~45k services x ~10 reviews
// each, and the original one-object-per-review JSON spent ~250 bytes on every
// review. Most of that was repeated key names, two fields nothing reads
// (reviewID, commissionID, isHidden) and the same client UUID written once per
// review even for a repeat client. Measured on a real 518-review listing this
// format is 64 bytes per review, a 74% cut.
//
// v2 record shape:
//   { v: 2, serviceID, artistUserID, count, fetchedAt, sourceTotalReviews,
//     clients: [[clientUserID, clientUsername|null], ...],
//     rows:    [[createdEpochMs|null, rating|null, clientRef], ...] }
//
// Milliseconds, not seconds: firstReview / lastReview are passed through to the
// dashboard verbatim, and dropping the fraction would make the decode differ
// from the original for three bytes of saving per review.
//
// clientRef is an index into `clients`, or one of the two sentinels below. The
// two are kept apart even though the analysis treats them alike today: they are
// different facts, and collapsing them would make the decode lie about one.
//
// decodeRecord() hands back the ORIGINAL shape (`reviews` as objects), so every
// reader - analyze.js above all - is unaware the storage changed. Records still
// in the old shape pass through untouched, which is what lets the migration run
// gradually instead of all at once.

export const CODEC_VERSION = 2

const ANONYMOUS = -1 // the reviewer chose to hide who they are
const NO_CLIENT = -2 // a named review VGen returned without a client id

function toEpochMs(iso) {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

/**
 * True when a stored record is already in the compact shape.
 * @param {object|null} record
 */
export function isCompact(record) {
  return !!record && record.v === CODEC_VERSION && Array.isArray(record.rows)
}

/**
 * Pack a review pull into the compact record that gets stored.
 * @param {{ serviceID: string, artistUserID: string|null, count: number,
 *   reviews: object[], fetchedAt: string, sourceTotalReviews: number|null }} record
 * @returns {object}
 */
export function encodeRecord(record) {
  const clients = []
  const clientIndex = new Map()
  const rows = (Array.isArray(record.reviews) ? record.reviews : []).map((review) => {
    let ref
    if (review.isAnonymous) {
      ref = ANONYMOUS
    } else if (!review.clientUserID) {
      ref = NO_CLIENT
    } else {
      ref = clientIndex.get(review.clientUserID)
      if (ref === undefined) {
        ref = clients.length
        clientIndex.set(review.clientUserID, ref)
        clients.push([review.clientUserID, review.clientUsername || null])
      } else if (!clients[ref][1] && review.clientUsername) {
        // One name per client: keep a real one over a missing one, whichever
        // review happened to carry it.
        clients[ref][1] = review.clientUsername
      }
    }
    const rating = typeof review.rating === 'number' ? review.rating : null
    return [toEpochMs(review.created), rating, ref]
  })

  return {
    v: CODEC_VERSION,
    serviceID: record.serviceID,
    artistUserID: record.artistUserID ?? null,
    count: record.count ?? rows.length,
    fetchedAt: record.fetchedAt,
    sourceTotalReviews: record.sourceTotalReviews ?? null,
    clients,
    rows,
  }
}

/**
 * Unpack a stored record into the shape readers expect. Old-shape records are
 * returned as they are.
 * @param {object|null} stored
 * @returns {object|null}
 */
export function decodeRecord(stored) {
  if (!isCompact(stored)) return stored
  const clients = Array.isArray(stored.clients) ? stored.clients : []
  const reviews = stored.rows.map(([ms, rating, ref]) => {
    const client = ref >= 0 ? clients[ref] : null
    return {
      clientUserID: client ? client[0] : null,
      clientUsername: client ? client[1] : null,
      created: typeof ms === 'number' ? new Date(ms).toISOString() : null,
      rating,
      isAnonymous: ref === ANONYMOUS,
    }
  })
  return {
    serviceID: stored.serviceID,
    artistUserID: stored.artistUserID ?? null,
    count: stored.count ?? reviews.length,
    reviews,
    fetchedAt: stored.fetchedAt,
    sourceTotalReviews: stored.sourceTotalReviews ?? null,
  }
}
