# DRAFT: member messages, privacy and terms wording (not published; for Tim's review)

Status: draft from the overnight build, Dec 13 2026. Add to `privacy/` and `paid/terms.html` only when chat
launches (web and app together, see the release gate in `docs/chat-api.md`). Not legal advice.

## Privacy policy: new section "Member messages"
- **What we store:** your handle (your screen name plus 4 digits), your message settings, the date you
  confirmed you are 13 or older, the messages you send and receive, who you blocked, and reports you make.
  We do not store your email with your messages and we never show it to other members.
- **Who sees your messages:** the member you are writing to. The b4u.fish team can read a conversation only
  when someone reports it (the report includes a copy of up to the last 20 messages) or when an automatic
  check holds a message for review.
- **Automatic safety checks:** messages may be checked by OpenAI's moderation service before they are
  delivered. Only the message text is sent, never your name, email or handle. OpenAI says it does not use API data
  to train its models (confirm against OpenAI's current terms before publishing).
- **Where it is stored:** on Cloudflare (Workers, Durable Objects, D1). Confirm the D1 location hint chosen
  at creation before naming a country.
- **How long:** the messages you send stay until you delete your account (the other member's messages stay
  until they delete theirs). Reports are kept for 90 days.
- **Deleting:** deleting your account (on the web pass page, or in the app) removes your handle and settings
  and blanks every message you sent; the other member sees "Former member".

## Terms: new section "Member messages"
- Messages are for b4u.fish members aged 13 and older. Be respectful; no harassment, hate, sexual content,
  scams, spam, or sharing other people's personal information.
- Don't share your address, money details or passwords. We will never ask for them in a message.
- You can block or report any member. We may hold, remove messages, or suspend messaging for an account
  that breaks these rules.
- Text only. Links are shown as plain text and are not clickable.
- Questions or something feels wrong: email the support address on the pass page.

## App Store notes (Guideline 1.2 user-generated content)
Required pieces and where they live: filter (OpenAI moderation, `SOCIAL_CHAT_MODERATION`), report (thread
menu and per message), block (thread menu), published contact (Contact us link on every chat screen),
in-app account deletion (existing `/account/delete`, chat data included). App privacy label: add "User
Content: Other User Content (messages)", linked to the user, not used for tracking.

App sign-in (phase A2) changes the label further (email, user id, device id, purchase history): see
`docs/drafts/app-accounts-privacy-terms-note.md`.
