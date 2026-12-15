# x-web-social-photos: catch photos for b4u.fish (photos only)

Branch `web/social-photos-tests-1215` (from `origin/web/social-media`, with `origin/main` merged in on Dec 15).
**Both flags are OFF** (`SOCIAL_MEDIA = "off"` in the Worker, `PAID_CONFIG.SOCIAL_MEDIA: false` on the site).
Not merged to main, nothing deployed, no real OpenAI / xAI / Cloudflare call. Design: `docs/SOCIAL-MEDIA.md`.

## State

The feature works end to end behind the flag: add a photo, checks, lake gallery, report, appeal, delete.

**Video.** The branch had no video upload, processing or moderation. One way in was left: a HEIC "motion photo"
carries a whole video clip (with the clip's own location) inside the photo file, and it was stored and
downloadable. It is now removed and the still photo is kept. 19 kinds of video file are refused, including real
.mov and .mp4 files renamed to .jpg; four of them (camcorder m2ts, Ogg, RealMedia, MP4 fragments) used to get the
general "file type" message and now say videos aren't supported.

## Fixed

Upload
1. HEIC: motion photo clips, unknown boxes, text and date notes, and hidden data no picture uses are blanked.
   12 Apple HEIC files decode to identical pixels before and after.
2. Turned PNG photos came out sideways, because the rotation was removed with the location (WebP too, in Safari).
   Rotation is now kept, alone.
3. A tiny file claiming billions of pixels was accepted and could crash phones that open the gallery. Limit: 64
   megapixels, 20,000 px a side. Normal phone photos and panoramas fit.

Moderation
4. Grok now runs only on photos OpenAI flagged. Before, it also got 5% of clean photos and every photo OpenAI
   failed on. `MEDIA_SECOND_PASS_SAMPLE` is gone.
5. An empty OpenAI answer counted as "clean" and the photo went public. It is now held. Every failed check is
   held; a dropped connection or server error gets one more try first.
6. If Grok says a flagged photo may involve a minor, it is kept for you and hidden, not deleted automatically.
7. A photo whose check was cut off stayed on "Checking" forever. After 15 minutes it goes to your queue.
8. If storage was down when a photo was refused, the file stayed behind for good. It is now retried hourly.
9. After you approved a reported photo, one more report hid it again. Now it takes three new ones.

Web page
10. Trying again after a failed upload used up another of the day's 10 photos. It no longer does.
11. A photo shared from a lake card appears there right away; the "Only you / Shared" label follows a change;
    "Photo deleted." stays readable; a double tap opens one dialog; buttons and menus are 44 px tall.

## Tests

| what | result |
|---|---|
| Worker, all files | 380 pass (289 before) |
| of those, photos | 183, of which 94 are in the 3 new files; 37 of the 94 fail on the old code |
| Web pages (`node --test paid/test/*.test.mjs`) | 190 pass, 1 fail, 3 skipped (7 new) |
| Site (`python3 -m unittest discover -s tests`) | 83 pass |
| Local wrangler dev, real local D1 and R2 | 19 of 19 |
| Headless Chrome at 320, 390 and 1280 px, flag off and on | 22 of 22 |

The 1 web failure is `index-hook-chrome.test.mjs`: Chrome itself crashed while closing on the busy machine. Run
alone afterwards it passed twice.

New files: `worker/src/media/dimensions.js`, `worker/test/media-{harness,upload.test,moderation.test,display.test}.js`,
`worker/test/photos/` (6 small made-up pictures and clips), `worker/e2e/run-media-chrome.mjs`,
`paid/test/media-flows.test.mjs`.

## What remains

Tim decides
- **Possible child abuse images.** They are held for you, but the owner can still delete the photo or the account,
  and the file goes with it. A reporting procedure (NCMEC) is needed before launch, and it should settle this.
- **HEIC.** Neither OpenAI nor Grok reads HEIC, so every HEIC waits for you. Safari and the app send JPEG instead,
  so this is mostly Chrome and Android uploads of iPhone files.
- The other open choices are in `docs/SOCIAL-MEDIA.md` section 12 (trial accounts, limits, signed-out gallery).

Before turning it on
- Create the storage bucket, apply the database change `0300_media_photos.sql`, set the keys, update the privacy
  policy. A deploy of this branch fails until the bucket exists, even with the flag off.
- Check the Grok model name, and that OpenAI still scores "sexual/minors" on text only (from its docs as I know
  them, not checked live).
- Not tested: a real iPhone or Safari, and the real OpenAI / xAI services.

Merging
- Clean with main and `web/worker-tests-1215`. Small conflicts in shared files with `web/social-alerts-tests-1215`
  and `web/social-derby-tests-1215` (`paid-config.js`, `pass.html`, `worker/src/index.js`) and with
  `web/gated-lake-data-1215` (`worker/src/index.js`). I only listed them; I didn't look at how to resolve them.
- The iPhone app's photo code (`ios/catch-photos-1215`) doesn't know the new `too_many_pixels` answer. It shrinks
  photos before sending, so it shouldn't meet it.
