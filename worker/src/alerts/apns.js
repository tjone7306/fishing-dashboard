// APNs channel for alerts: STUB ONLY (docs/SOCIAL-ALERTS.md "iOS proposal").
//
// The B4UFish app has no push code and no Push Notifications entitlement yet; nothing here talks to
// Apple. The interface is fixed so the iOS work can land without touching the evaluator:
//
//   sendApns(env, device, message, nowMs, fetchFn) -> {ok, status, gone}
//     device  = {token: hex device token, env: 'production'|'sandbox'}   (a future alert_apns table)
//     message = the same small object web push gets: {title, body, url, lake, day, score, tag}
//
// A real sender would sign an ES256 provider JWT with APNS_KEY_ID / APNS_TEAM_ID / APNS_PRIVATE_KEY (env
// NAMES only, a .p8 key Tim creates) and POST to api.push.apple.com/3/device/<token> with
// apns-topic com.tim.lakeglance, apns-push-type alert. Until then every call answers "unavailable" and the
// evaluator records the delivery as skipped, so turning SOCIAL_ALERTS_APNS on early does no harm.
export async function sendApns(/* env, device, message, nowMs, fetchFn */) {
  return { ok: false, status: 0, gone: false, unavailable: true };
}

/** Devices for an account (none until the app registers tokens). */
export async function apnsDevices(/* env, accountId */) {
  return [];
}
