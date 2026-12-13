# DRAFT: privacy policy update for the b4u.fish web pass

Status: DRAFT for Tim's approval. Dec 13, 2026: the core web pass section ("The b4u.fish web
pass": what is stored, Stripe, Resend, Cloudflare, who sees the names, how to delete) is now on the
live page (`privacy/index.html`, effective December 13, 2026) and matches this draft. Still draft
only, not on the live page yet: the website pageview counter, the web pass analytics, the
"how long" retention numbers and the California line. Bracketed items are Tim's to fill in.

---

**B4UFish and b4u.fish Privacy Policy** (Effective December 13, 2026)

This policy covers the B4UFish iPhone app and the b4u.fish website, including the optional
b4u.fish web pass. The app part is unchanged: the app collects no personal data, and its
purchases go through Apple.

## The website without a web pass
- No account and no sign-in.
- A cookieless pageview counter (`pv.js`) records the page path, the date, the referring site's
  domain, a once-per-day "new visitor" flag kept in your browser's local storage, and a
  country / US-state code. To get that code, your browser asks geojs.io, which sees your IP
  address; b4u.fish keeps only the 2-letter codes, never the IP address, city or coordinates.

## The web pass (only if you start a trial or buy one)
The web pass is sold in the United States only (see the Terms of Sale).

**What we store:** your email address (kept in your record so we can email you; the record is
looked up by a keyed hash of the address); when your free trial started and ends; whether you have
a paid pass and until when; your Stripe customer and subscription ids; whether you turned off
trial reminders; and random ids for the (at most 2) browsers signed in to your pass, so a pass
works on two devices at a time (the id is made up by your browser and says nothing about your
device). If you pick a screen name we store it, along with whether you turned
"Friendly messages" off; if you buy a pass we also keep the name you typed at checkout. These names
are shown only to you, on b4u.fish pages while you are signed in. That's kept by our Cloudflare
Worker in Cloudflare KV.

**Why:** to send your sign-in link, to give each email one free trial, to know you have paid, to
send one reminder about 48 hours before your trial ends (you can turn this off with the link in
any email), and to answer support questions.

**On your device:** a signed pass token in your browser's local storage (not a cookie). It's
sent with requests for the 3D files so we can check your pass. "Sign out" removes it. Also a
random device id (made up by your browser, not derived from your device) so the pass can be limited
to two devices; it's sent with web pass requests and clearing site data removes it.

**Who handles it for us:**
- **Stripe** processes payments. Your card details go to Stripe and never reach us. Stripe keeps its own
  payment records under its privacy policy (stripe.com/privacy) and the law.
- **Cloudflare** runs the Worker, stores the pass record (KV) and the 3D files (R2), and runs
  Turnstile, a bot check on the email form. Cloudflare processes your IP address to deliver
  requests, block abuse and run Turnstile; b4u.fish doesn't store or hash IP addresses and doesn't
  fingerprint your device.
- **Resend** sends our emails (sign-in links, trial reminder).

**Analytics on web pass pages:** anonymous events (for example "page viewed", "trial started",
"3D lake opened") with a random session id that's deleted when you close the tab, your rough
device type (phone, tablet or desktop) and operating system, and whether you're on a trial or
pass. No cookies, no IP addresses, no email or account ids. They're stored in Google Firebase
and PostHog (anonymous events, no profiles), and page counts in Cloudflare Web Analytics
(cookieless). If your browser sends Do Not Track or Global Privacy Control, none of this is
sent.

**How long:** the pass record is kept while your trial or pass is active and for [12] months
after it ends, then deleted (so the one-trial-per-email rule keeps working for a while).
Sign-in links expire after 15 minutes. Analytics events are kept for [13] months.

**Your choices:** delete your web pass record (email, device ids, screen name, Checkout name and
settings) any time with "Delete my data" on the pass page (cancel an active subscription first), or
email us. Stripe keeps its own payment records as the law requires. California residents: we don't sell or
share personal information for cross-context advertising.

**Not used for:** ads, selling data, or anything in the B4UFish app. The app doesn't read any
web pass data.

## Contact
Before You Fish: timjones+b4ufish@mail.grokbot.com (the same address as the current privacy page).
