# Performance baselines (homepage, mobile)

Reference numbers for comparing future performance work. All runs are Google
PageSpeed Insights (pagespeed.web.dev), **mobile**, for
`https://www.milehighjunkremoval.net/` (emulated Moto G Power, Slow 4G).

## How to measure so results are comparable

- Use pagespeed.web.dev, mobile, homepage URL, as above.
- Run it **3 times** and record the **median**. Single runs on the same build
  swing by 10+ performance points (for example 85 / 89 / 99 on Dec 5).
- Record the time, the Lighthouse version shown under the metrics, and the
  commit that was live.
- To test unreleased code, use a Vercel Preview URL (only if it is publicly
  reachable). Local Lighthouse runs use different hardware and network and
  are not comparable with these numbers.
- When comparing a preview with production, alternate the runs (preview,
  production, preview, ...) and add `?internal=1` to **both** URLs. Preview
  deployments otherwise send hits to the production GA4 property (see
  `docs/maintenance-backlog.md`). The parameter also shows a small opt-out
  notice for about 6 s, so results are comparable between URLs tested this way
  but not exactly with runs that did not use it.

## Recorded results

| Date / time (MT) | Live commit | Runs | Perf | A11y | Best Pr. | SEO | FCP | LCP | TBT | CLS | Speed Index | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Nov 27, 2026 | before the Nov 29 image work | 1 | 75 | 93 | 100 | 100 | 3.3 s | 4.8 s | 110 ms | 0.006 | 3.3 s | Reported by the owner; the PSI run itself was not saved |
| **Dec 5, 2026, 2:38 PM** | `46c5c12` (before Bing alt / hero changes) | 1 | **88** | **92** | **96** | **100** | **2.8 s** | **2.8 s** | **20 ms** | **0** | **4.9 s** | **Baseline** supplied by the owner |
| Dec 5, 2026, 4:09-4:12 PM | `b1e68c5` (decorative icons to CSS, hero checkmarks) | 3 | 89 (median of 85 / 89 / 99) | 92 | 96 | 100 | 1.7 s | 2.7 s | 30 ms | 0.027 | 1.7 s | Lighthouse 13.6.0. CLS from text re-wrapping when Google Fonts swap in (fixed in the next update) |
| Dec 5, 2026, 5:10-5:19 PM | `b1e68c5` (production, tested alongside the preview below) | 3 | 88 (median of 99 / 88 / 87) | 92 | 96 | 100 | 2.9 s | 2.9 s | 40 ms | 0 (one run 0.027) | 4.7 s | `?internal=1`. Total size 871 KiB |
| Dec 5, 2026, 5:09-5:18 PM | `b6954e2` **Vercel Preview** (not production) | 3 | 93 (median of 99 / 93 / 88) | 100 | 100 | 100 | 1.7 s | 1.7 s | 30 ms | 0 (max 0.003) | 2.7 s | `?internal=1`, runs alternated with the row above. Total size 577 KiB |
| **Dec 5, 2026, 5:35-5:36 PM** | `b6954e2` (font fallback, a11y fixes, resized images) | 3 | **88** (median of 88 / 87 / 99) | **100** | **100** | **100** | 2.8 s | 2.8 s | 50 ms | 0 (max 0.003) | 4.6 s | Final production after deploy, `?internal=1`. Total size 577 KiB |

Performance swings between roughly 87 and 99 on the same build, mostly with
first paint time (about 1.7 s vs 2.8 s), so compare medians, not single runs.
The gains from the Dec 5 evening update show in every run: accessibility and
best practices 100, total size 871 -> 577 KiB, CLS 0.027 -> 0.

Add new rows at the bottom. Keep the Dec 5 2:38 PM row as the reference
baseline unless it is deliberately replaced.

## Known items at the Dec 5 baseline (status after `b6954e2`)

- **Fixed:** image delivery (mascots, logo and offer graphic resized; Lighthouse
  savings estimate 369 KiB -> 63 KiB), invalid slider ARIA, contact-section
  link contrast, redundant header logo alt, TikTok icon aspect ratio, hero
  layout shift from the web-font swap.
- **Still flagged, left alone on purpose (minor):**
  - Render-blocking Google Fonts CSS.
  - Unused JavaScript, about 91 KiB, mostly Google's tag.
  - Cache lifetimes, about 4 KiB.
  - Image delivery, about 63 KiB, mostly the hero photo (it is the LCP image
    and is tied to its preload links).
  - BBB seal without width/height.
  - Minify CSS, about 2 KiB: the comments in `styles.css` pushed it over the
    threshold.
  - "Forced reflow" and "network dependency tree" insights.
- **Limit of the font fallback:** Android has no Arial, so it renders in the
  system font (Roboto) until Work Sans loads. Simulated Android CLS was 0.005-0.023
  (production before: 0.005-0.039). Windows, Mac and iPhone: about 0.0002-0.0006.
