# Maintenance backlog

Known issues to fix in a future maintenance task. Nothing here has been
changed yet.

## Vercel Preview deployments send hits to production GA4

- **Found:** 2026-12-05, while PageSpeed-testing a Vercel Preview.
- **What happens:** every page loads gtag.js with the production GA4 ID
  (`G-WC7NX6SETQ`), whatever the hostname. Visiting a preview URL
  (`*.vercel.app`) records page views and events, including scroll and
  lead/booking events, in the production property.
- **Not affected:** there are no Google Ads or other advertising tags on the
  site, so no ad conversion tags fire. GA4 key events from a preview could
  still be imported into Google Ads if the accounts are linked.
- **Indexing is fine:** Vercel sends `X-Robots-Tag: noindex` on preview URLs to
  crawlers (Googlebot, Bingbot), and canonicals point to the production domain.
  Vercel omits that header for Lighthouse, so preview SEO scores are not
  marked down.
- **Workaround until fixed:** add `?internal=1` to preview URLs. It turns GA off
  for that browser (verified: 0 hits). PageSpeed starts a fresh browser
  every run, so the parameter is needed on every tested URL.
- **Possible fix (needs approval, since it changes tracking):** only call
  `gtag('config', ...)` when `location.hostname` is
  `www.milehighjunkremoval.net`, or filter GA4 by hostname. Test that
  production page views, the internal opt-out, and conversion events still
  work afterward.
