// b4u.fish walkthrough (first-run tour, "?" help button, "How to use b4u.fish" guide): master switches.
// Nothing here is secret; it all ships to browsers. See docs/WALKTHROUGH.md.
export const WALKTHROUGH_CONFIG = {
  // Master switch. false (the shipped default) = visitors get no tour, no help button and no link to
  // the guide. scripts/walkthrough_hook.py reads this line at deploy time (scripts/build_site.sh).
  WALKTHROUGH: false,
  // Preview switch, used only while WALKTHROUGH is false. true = the published pages carry a tiny inline
  // loader that does nothing (no request, no layout change) unless the visitor opened a page with
  // ?walkthrough=1 (remembered in this browser until ?walkthrough=0). false = the published pages are
  // byte-identical to a build without the walkthrough, and /walkthrough/ and /guide/ are not published.
  PREVIEW_PARAM: true,
  // Bump to show the tour once more to everyone (for a future bigger tour). Part of the storage key.
  TOUR_VERSION: 1,
  // Site features that exist in the code but are not reachable (or not working) on the live pages today.
  // The guide and tour leave them out while false; set one to true when the feature is live and its
  // guide section / tour step appears by itself (walkthrough/walkthrough-data.js, `requires`).
  SITE_FLAGS: {
    // Homepage lake cards no longer expand (a tap opens the lake guide), so the card body with
    // "Show fish-structure map" and "Fish here today" (Focus mode) cannot be reached.
    LAKE_CARD_DETAILS: false,
  },
};
