// /geo — coarse visitor location for the b4u.fish pageview beacon (pv.js).
// Returns only the 2-letter country code and 2-letter subdivision (US state) code.
// Reads nothing else from context.geo or the request: no IP, city, postal code,
// or coordinates. Wired to /geo in netlify.toml ([[edge_functions]]).
const CODE = /^[A-Z]{2}$/;

export default async (_request, context) => {
  const out = {};
  try {
    const geo = context && context.geo;
    const country = geo && geo.country && geo.country.code;
    const region = geo && geo.subdivision && geo.subdivision.code;
    if (typeof country === "string" && CODE.test(country)) out.country = country;
    if (typeof region === "string" && CODE.test(region)) out.region = region;
  } catch (_e) {
    // geo unavailable: return {}
  }
  return new Response(JSON.stringify(out), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate, private",
      "Netlify-CDN-Cache-Control": "no-store",
    },
  });
};
