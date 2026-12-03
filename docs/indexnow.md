# IndexNow

IndexNow tells Bing (and Yandex, Seznam, Naver, Yep, ...) right away which
pages changed, instead of waiting for a crawl. Spec:
https://www.indexnow.org/documentation

## Pieces

| File | What it does |
|---|---|
| `8081c1050321424eb5f0817f796e9385.txt` | Key file. Served at `https://www.milehighjunkremoval.net/8081c1050321424eb5f0817f796e9385.txt`. Contents are only the key. Do not edit, rename or delete it. |
| `scripts/indexnow.js` | Picks URLs and sends them to `https://api.indexnow.org/indexnow`. Dry run unless `--submit`. |
| `scripts/indexnow-previous-deploy.js` | Finds the commit of the previous successful Vercel Production deployment (GitHub Deployments API). |
| `.github/workflows/indexnow.yml` | Runs on every push to `main`, waits for Vercel's **Production** deployment of that commit to succeed, then submits. Also has a manual run for one-off lists. |
| `scripts/indexnow-baseline.js` | Finds / writes the "reported up to here" marker: a GitHub commit status `indexnow` = success on the last commit that was fully reported. |
| `scripts/indexnow-wait-deploy.js` | Waits (up to 10 minutes) for the Production deployment of a commit, via the GitHub Deployments API. |
| `scripts/indexnow-initial-urls.txt` | The reviewed one-time initial list (27 URLs). |
| `tests/indexnow.test.js` | Tests (no network). |

## Which URLs get sent after a deployment

The workflow compares the commit that just went live with the newest commit
that IndexNow has fully reported (see "Nothing is skipped for good" below).
Before the first live run has marked a commit, it compares from
`5c56e9d`, the commit the initial 27-URL list was built from (`BOOTSTRAP_SHA`
in `scripts/indexnow-baseline.js`). That starting point never moves on its
own, so nothing pushed after the initial list is missed. A URL is sent only if it is
`https://www.milehighjunkremoval.net/...` and one of these is true:

- it was added to or removed from `sitemap.xml`
- its page file was added, or deleted (old URL is sent so engines see the 404/redirect)
- its page content changed: the title, meta description, meta robots, canonical,
  JSON-LD, or the text, links and image alt text inside `<main>`

Ignored: CSS/JS/images, layout and class changes, the shared header/nav/footer,
`admin/`, `api/`, `invoice/`, `agent/`, `404.html`, and any page not in the
sitemap. A redeploy of the same commit, or a commit that only touches those
files (for example the daily Website Agent history commit), sends nothing.

The URL used is the page's canonical tag (`index.html` -> `/`, `book/index.html` -> `/book/`).

## Nothing is skipped for good

After a live run that got HTTP 200/202 from IndexNow, or had nothing to send,
the workflow marks that commit with the GitHub commit status `indexnow` =
success. The next run compares from the newest marked commit on `main`. So
these never lose a change, they only delay it to the next run:

- IndexNow errors (400/403/422/429/5xx, network) or a failed key check
- a production deploy that failed or took longer than 10 minutes
- a run cancelled because a newer push queued behind it
- pushes made by GitHub Actions itself (the Website Agent's daily commit and
  its Execute pipeline): those never start workflows, so a daily scheduled run
  picks them up. It runs at 14:40 UTC: 07:40 Denver time in winter (MST),
  08:40 in summer (MDT). GitHub cron has no time zones and may start a few
  minutes late

Push, scheduled and manual runs never overlap (one shared concurrency
group). If a run is queued behind a waiting run, GitHub cancels the waiting
one: harmless for automatic runs (the newer one covers it), but a cancelled
manual run has to be started again. A scheduled run checks, like a push run,
that Vercel's Production deployment of the commit it processes succeeded. Runs
never overlap and a marked commit is never
compared again, so a URL is not sent twice for the same change. Dry runs never
mark anything.

## Safety switches

- Only pushes to `main` start the job, so Preview deployments (branch pushes)
  never do. The job then submits only if Vercel's Production deployment of that
  exact commit succeeded; a failed, cancelled or unfinished (10 minutes)
  deployment submits nothing. Vercel's own events (`deployment_status`,
  repository_dispatch `vercel.deployment.success`) did not start workflows in
  this repo (checked 2026-12-02), so they are not used.
- **Live sending is off until the repository variable `INDEXNOW_SUBMIT` is set
  to `true`** (GitHub > Settings > Secrets and variables > Actions > Variables).
  Until then every run is a dry run that logs what it would send.
- The script checks that the live key file returns the key before sending.
- The job runs after Vercel has finished, is `continue-on-error`, and the script
  exits 0 on IndexNow errors, so it can never fail or undo a site deployment.
- Responses (status, meaning, body, Retry-After) are printed in the job log and
  job summary and saved as an `indexnow-log-*` artifact for 90 days.

To turn it off: delete the `INDEXNOW_SUBMIT` variable (back to dry runs), or
disable the "IndexNow" workflow in the Actions tab.

## One-time initial submission

After the key file is live in production:

1. Actions > IndexNow > Run workflow, leave **submit** off. Check the dry-run
   output lists the 27 URLs and says the key file matches.
2. Run it again with **submit** on. Expect HTTP 200 or 202.

Done 2026-12-03 from main@c391969: 27 URLs, HTTP 202 Accepted.

Local equivalent: `node scripts/indexnow.js --urls-file=scripts/indexnow-initial-urls.txt --verify-key` (add `--submit` to send).

## Response codes

200 OK, 202 accepted (key check pending), 400 bad format, 403 key not valid,
422 URL not on this host, 429 too many requests (wait at least 10 minutes).
