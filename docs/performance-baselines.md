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

## Recorded results

| Date / time (MT) | Live commit | Runs | Perf | A11y | Best Pr. | SEO | FCP | LCP | TBT | CLS | Speed Index | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Nov 27, 2026 | before the Nov 29 image work | 1 | 75 | 93 | 100 | 100 | 3.3 s | 4.8 s | 110 ms | 0.006 | 3.3 s | Reported by the owner; the PSI run itself was not saved |
| **Dec 5, 2026, 2:38 PM** | `46c5c12` (before Bing alt / hero changes) | 1 | **88** | **92** | **96** | **100** | **2.8 s** | **2.8 s** | **20 ms** | **0** | **4.9 s** | **Baseline** supplied by the owner |
| Dec 5, 2026, 4:09-4:12 PM | `b1e68c5` (decorative icons to CSS, hero checkmarks) | 3 | 89 (median of 85 / 89 / 99) | 92 | 96 | 100 | 1.7 s | 2.7 s | 30 ms | 0.027 | 1.7 s | Lighthouse 13.6.0. CLS from text re-wrapping when Google Fonts swap in (fixed in the next update) |

Add new rows at the bottom. Keep the Dec 5 2:38 PM row as the reference
baseline unless it is deliberately replaced.

## Known items at the Dec 5 baseline

- Image delivery: about 369-468 KiB of potential savings, mostly the four
  "how it works" mascot PNGs (640 px files shown 110 px tall).
- Accessibility 92: invalid `aria-orient` on the before/after slider,
  low-contrast phone/email links in the contact section (paragraph opacity),
  header logo alt text repeated by the visible wordmark.
- Best Practices 96: footer TikTok icon drawn at the wrong aspect ratio.
- Not addressed yet (no change planned): render-blocking Google Fonts CSS,
  unused JavaScript (~74 KiB, mostly third-party), BBB seal without
  width/height, Book Now glow animation (non-composited).
