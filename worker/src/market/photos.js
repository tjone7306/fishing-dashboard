// Listing photos: an INTERFACE only (docs/SOCIAL-MARKET.md section 6).
//
// Catch photos (phase C3, branch web/social-media) own uploads, storage (R2), EXIF/GPS stripping and image
// moderation. The marketplace does NOT import that code. When C3 lands it registers a provider here:
//
//   registerListingPhotoProvider({
//     async claim(env, { accountId, photoId, listingId }) -> { ok: true } | { error: 'not_found'|'not_yours'|'pending'|'rejected' },
//     async urls(env, photoIds) -> Map(photoId -> { thumb, full, w, h }),
//     async release(env, { accountId, photoIds }) -> void,
//   });
//
// claim:   called at create / edit for every photo id the seller sends. Must confirm the photo exists, belongs
//          to accountId and passed moderation (only approved photos are ever attached).
// urls:    display URLs (thumb + full); unknown ids are left out of the map.
// release: the listing was deleted (by the seller, the sweep or account deletion) or a photo was taken off it.
//
// Until then (or while SOCIAL_MARKET_PHOTOS is not "on") listings are text only and any photo id is refused
// with 409 photos_unavailable. Tests register an in-memory fake.
let PROVIDER = null;

export function registerListingPhotoProvider(p) {
  PROVIDER = p && typeof p.claim === 'function' && typeof p.urls === 'function' && typeof p.release === 'function' ? p : null;
}
export const photoProvider = () => PROVIDER;
export const photosEnabled = (env) => !!env && env.SOCIAL_MARKET_PHOTOS === 'on' && !!PROVIDER;

/** Claim every id in `ids` that isn't in `keep` (already on the listing). Returns null or {error, message}. */
export async function claimPhotos(env, accountId, listingId, ids, keep = []) {
  const fresh = ids.filter((id) => !keep.includes(id));
  if (!fresh.length) return null; // nothing new (photos already on the listing stay)
  if (!photosEnabled(env)) return { error: 'photos_unavailable', message: 'Photos are coming soon. Post it without photos for now.' };
  for (const photoId of fresh) {
    let r;
    try { r = await PROVIDER.claim(env, { accountId, photoId, listingId }); } catch (e) { r = { error: 'server' }; }
    if (!r || !r.ok) {
      const why = r && r.error;
      return { error: 'bad_field', field: 'photos', message: why === 'pending' ? 'A photo is still being checked. Try again in a minute.' : 'One of the photos can\'t be used. Remove it and try again.' };
    }
  }
  return null;
}

/** Display URLs for photo ids (empty map without a provider). Never throws. */
export async function photoUrls(env, ids) {
  if (!ids.length || !PROVIDER) return new Map();
  try { return (await PROVIDER.urls(env, ids)) || new Map(); } catch (e) { return new Map(); }
}

/** Free photos. Best effort: never throws (a deletion must not fail because of a photo). */
export async function releasePhotos(env, accountId, ids) {
  if (!ids || !ids.length || !PROVIDER) return;
  try { await PROVIDER.release(env, { accountId, photoIds: ids }); } catch (e) { /* the provider's own sweep catches orphans */ }
}
