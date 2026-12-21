# Job Finder

A private Telegram bot that finds new backend, full-stack and software-engineering Node.js / TypeScript jobs open to someone in Egypt (on-site or hybrid in Egypt only; remote in any country) and alerts you within seconds of discovering them. It runs on AWS Lambda, DynamoDB, EventBridge Scheduler and SQS FIFO, with no servers, VPC, NAT, RDS, Redis or paid APIs. The design is in [JOB-FINDER-PLAN-v3.md](JOB-FINDER-PLAN-v3.md); section numbers (§) below refer to it.

## How it works

```
EventBridge Scheduler ─┬─ sync-source (Himalayas daily · Remote OK 2 h · Jobicy 65 min · HN hourly→daily · Wuzzuf off)
                       ├─ sync-company-boards (every minute; Egyptian boards every 5 min, others every 15)
                       ├─ sync-rendered-pages (headless Chromium for JavaScript-only career sites, every 3 h)
                       ├─ linkedin-orchestrator (every 3 min, the 6 scraped LinkedIn searches when due, Egypt first)
                       ├─ sync-gmail (LinkedIn alert emails, every 10 min — off until configured)
                       ├─ process-indeed-inbox (every 10 min; Indeed cards your browser job left in the inbox)
                       ├─ reconcile-outbox (every 5 min) · digest (09:00, 18:00 Cairo) · maintenance (health/report/backup)
                       ▼
     HTTP policy: domain gate (1 request/host, spacing, breaker) · ETag/Last-Modified · redirect+SSRF guard · robots
                       ▼
     normalize → eligibility (on-site/hybrid in Egypt only; remote in any country unless the text restricts who can apply; citizens-only roles rejected) → score → dedupe → DynamoDB transaction (Job + dedupe + outbox)
                       ▼
     DynamoDB Stream (NOTIF inserts) → dispatcher → SQS FIFO → sender (concurrency 1, ≥1.1 s gap) → Telegram
```

Telegram commands: `/top` `/saved` `/applied` `/search` `/status` `/pause` `/resume [source]` `/mute` `/missed` `/digest` `/friends` `/help`.

**Friends:** `/friends add <user id>` shares the job alerts and digests with another private chat (someone with the same profile). Each friend gets their own outbox copy (`sharedFrom`, `recipientChatId`), created before the owner's send, so each delivery is retried and deduplicated on its own. Friends see an Apply link only: commands, status buttons and system messages stay with the owner, and the webhook still accepts updates from the owner's chat alone. Adding a friend also queues a welcome message and a catch-up list: the best jobs of the last `friendCatchUpDays` (7) days, at most `friendCatchUpMaxJobs` (30), skipping the owner's dismissed jobs and muted companies (once per friend per day). A friend must press Start on the bot first; until then Telegram refuses the message and that copy is marked FAILED. `/pause` and muted companies apply to everyone.

## Repository layout

| Path | What it contains |
|---|---|
| `config/` | Search profile (`profiles.ts`), source policies and cadence floors (`sources.ts`), all numeric limits (`limits.ts`) |
| `src/handlers/` | One file per Lambda |
| `src/sources/` | Adapters, verified against the live APIs on 2026-11-10 (see the header comment in each file) |
| `src/core/` | Matching, scoring, dedupe and the shared ingest pipeline |
| `src/scraping/` | HTTP client, domain gate, retry policy, circuit breaker, redirect/SSRF guard, robots.txt |
| `src/data/` | DynamoDB single-table access; the key layout is in `keys.ts` |
| `src/notifications/`, `src/telegram/` | Outbox delivery, formatting, bot commands |
| `test/` | Unit, contract (real fixtures in `test/fixtures`) and integration tests (DynamoDB Local) |
| `template.yaml` | SAM application |
| `scripts/bootstrap.yaml` | One-time stack: artifact bucket with a 14-day lifecycle rule, and the GitHub OIDC deploy role |

## Development

```bash
npm ci
npm run check                  # typecheck + lint + unit/contract tests
docker run --rm -p 8000:8000 amazon/dynamodb-local:3.3.2
npm run test:integration       # DynamoDB Local tests incl. end-to-end fixture → Telegram payload
npm run build                  # sam build (runs through npm so SAM finds the project's esbuild)
```

**Windows + this NVM installation:** SAM's esbuild workflow runs `npm.cmd`, but NVM here only ships `npm.exe`. For local `sam build`, put a one-line `npm.cmd` containing `@npm.exe %*` on your PATH. CI runs on Linux and doesn't need it.

## First deployment (Phase 0, §17)

1. **Check the AWS account plan.** Free and Paid plans differ (§14). Create AWS Budgets alerts at **$1 and $5** before deploying.
2. **Telegram:** create the bot with @BotFather, send it `/start`, and get your chat ID (for example from `https://api.telegram.org/bot<token>/getUpdates` before the webhook is set).
3. **Bootstrap stack** (artifact bucket and CI role), once per account and region:
   ```bash
   aws cloudformation deploy --template-file scripts/bootstrap.yaml --stack-name job-finder-bootstrap \
     --capabilities CAPABILITY_NAMED_IAM --parameter-overrides GitHubRepositorySubject=ahmedhesein1@128300030/Job-Hunt@1451717924
   ```
4. **Secrets** (SSM Standard SecureString; prompts without echo): `scripts/put-secrets.sh --region <region>`. Add `--gmail` later for LinkedIn alerts.
5. **Deploy:** `npm run build && sam deploy --guided --s3-bucket <ArtifactBucketName>`. Use one region. Set `TelegramChatId`, `AlarmEmail` and, optionally, `UserAgentContact` (e.g. `mailto:you@example.com`, §5.2). Confirm the SNS subscription email.
   If the deploy fails on reserved concurrency (new accounts can have a low concurrency limit), redeploy with `SenderReservedConcurrency=0`. The single FIFO message group still serializes sending.
6. **Webhook:** `scripts/set-webhook.sh --region <region>`.
7. **Smoke test (§16):** `/status`, `/top`, then `aws lambda invoke --function-name job-finder-sync-source --payload '{"sourceId":"remoteok"}' --cli-binary-format raw-in-base64-out out.json`. A source's first run stores matches and sends one "connected" summary instead of a flood of alerts.

**CI/CD:** push to `main`. The workflow tests, then deploys through OIDC using GitHub environment `production`. Set repo secret `AWS_DEPLOY_ROLE_ARN` and repo variables `AWS_REGION`, `SAM_ARTIFACT_BUCKET`, `TELEGRAM_CHAT_ID`, `ALARM_EMAIL`, and optionally `USER_AGENT_CONTACT`, `GMAIL_ENABLED`, `SENDER_RESERVED_CONCURRENCY`.

## Sources: status and what blocks the disabled ones

| Source | State | Notes |
|---|---|---|
| Himalayas | on, daily | Apply must use Himalayas' `applicationLink`, and its jobs can't seed board discovery (no re-syndication) |
| Remote OK | on, 2 h | Must link back to the Remote OK listing (in every alert) |
| Jobicy | on, 65 min | Never more often than hourly; this is also enforced in code |
| Hacker News | on | Hourly for 72 h after the monthly thread opens, then daily; only new comments are fetched |
| Company boards | on | Greenhouse, Lever, Ashby, Workable, Recruitee, Teamtailor and Personio. Add boards in `config/sources.ts` `watchlistBoards`, or send `/missed <job URL>`. Recruitee needs a per-company token from 2027-02-10, after which its boards pause for review |
| Wuzzuf | off | The official RSS feed has not updated since 2026-11-03, so it is off; Wuzzuf jobs come from its category pages under Career pages. Official RSS feed (site footer). Terms allow personal, non-commercial use and forbid redistribution; this bot republishes nothing. The ~15 MB feed is streamed |
| Career pages | on, 2 h | Custom career sites in `config/sources.ts` `careerPages`. Jobs are read from schema.org `JobPosting` data; robots.txt is checked on every run; each job page is fetched once. Check a site's terms before adding it . Pages with no `JobPosting` data fall back to the page heading and text. robots.txt `Crawl-delay` is honoured, and hidden or `nofollow` links are never followed |
| Career pages (rendered) | on, 3 h | Career pages marked `render: true` load in headless Chromium (separate x86_64 function with a Chromium layer). It identifies itself honestly and follows the same robots.txt, per-host gate and stop-on-block rules |
| **LinkedIn search** | **on, 3 min (≤2 searches per cycle)** | Primary LinkedIn source. Scrapes LinkedIn's logged-out results endpoint (`jobs-guest/jobs/api/seeMoreJobPostings/search`) for every search in `config/linkedin-searches.ts`, with all its filters as URL parameters (`src/sources/linkedin/linkedIn-adapter.ts`). Cards are parsed by `src/sources/linkedin/search-page.ts`; new jobs get their description from the job page (`job-detail.ts`, up to 2 per cycle, Egypt first) before scoring, so the Node.js must-have is checked on the text. Jobs over that cap are judged from the title. The guest endpoint ignores the workplace, experience and sort filters (verified 2026-11-17), so a job counts as remote only when its own title, location or description says so, and remote-only searches add a remote keyword clause |
| LinkedIn saved pages | on, when you send one | `/linkedin` lists the saved searches in `config/linkedin-searches.ts` as buttons that open in **your** browser. Save the results page (Ctrl+S, after scrolling to the end of the list) and send the `.html` file to the bot: it is parsed (`src/sources/linkedin/search-page.ts`), scored and deduplicated like any source, and the bot replies with each job's score and reason. A sign-in or security-check page is reported and not imported |
| **Not supported** | — | SmartRecruiters (robots.txt blocks bots on its API), Breezy (terms forbid scraping), Bayt (robots.txt + Cloudflare challenge), Forasna (terms silent; needs written permission) |
| **LinkedIn alerts** | **off** | Needs Gmail OAuth (scope `gmail.readonly`) in SSM, plus saved examples of *your* alert emails as fixtures to validate the parser (§12). Then deploy with `GmailEnabled=true` |
| Indeed Egypt | on, when your browser job delivers | Indeed answers requests from servers with a security check (HTTP 403), so the stack never contacts it. A job in **your** browser reads the searches in `config/indeed.ts` and writes the cards to the Indeed inbox; `process-indeed-inbox` drains it every 10 minutes. See [Indeed](#indeed) |

When a source is paused for manual review (401, 403, CAPTCHA or a changed response shape), check the cause first, then send `/resume <source>`. Nothing ever retries around a block (§5.6).

## Indeed

```
Claude in Chrome job (your browser, 10×/day) ── scripts/indeed-extract.js on each search page
        └─ npm run indeed:push ──BatchWriteItem──▶ jobfinder  INDEED#INBOX / JOB#<id>  (TTL 7 days)
EventBridge rate(10 min) ──▶ process-indeed-inbox ──Query──▶ Indeed filter ──▶ pipeline ──▶ Telegram
```

- **Why a browser job.** Indeed refuses server requests with a Cloudflare security check (verified 2026-12-21), and nothing here works around a block (§5.6). The searches are read in your own Chrome by a scheduled Claude in Chrome task at 08, 10, 11, 12, 13, 14, 15, 16, 17 and 19 Cairo time; it only reads the page Indeed already rendered (`window.mosaic` job cards) and requests nothing else. If Indeed shows its security check, the push script reports it (exit 2) and nothing is retried.
- **What is stored.** Title, company, location, a one-line snippet, Indeed's index time, salary text and job types. Indeed's job key is not read, so a job is identified by company, title and index time, and its link is an Indeed search for its title and company.
- **Filters.** `config/indeed.ts` `indeedFilter` first keeps titles naming a software engineer/developer or backend role in Egypt; then the search profile in `config/profiles.ts`, muted companies, dedupe and delivery rules apply as for every source. A snippet is not a description, so Node.js cannot be verified: matches go to the digest unless the title names Node, and jobs older than 72 hours are stored for `/top` without an alert. The first batch is stored silently with one "connected" message.
- **Inbox.** One partition of the `jobfinder` table, not a table of its own: the CI deploy role manages `table/jobfinder` only, and a separate table would need the bootstrap stack redeployed. A row is deleted once processed, unless it was captured again meanwhile; a job that fails while being stored keeps its row for the next run.
- **Credentials for the push.** On the machine that runs the browser job, use an IAM identity that can only write the inbox partition:
  ```json
  {
    "Version": "2012-10-17",
    "Statement": [{
      "Effect": "Allow",
      "Action": ["dynamodb:BatchWriteItem", "dynamodb:PutItem"],
      "Resource": "arn:aws:dynamodb:<region>:<account-id>:table/jobfinder",
      "Condition": { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["INDEED#INBOX"] } }
    }]
  }
  ```
  Then `npm run indeed:push -- capture-1.json capture-2.json` with `AWS_REGION` set (or a profile).
- **Health.** `/status` and the daily health check report Indeed as stale after 14 hours without a delivered batch, which is how a stopped browser job shows up.

## Cost and usage measurement

Costs are **measured**, not assumed. The modelled table below is only a starting point; `/cost` replaces it with measured figures.

```
EventBridge Scheduler ──cron 00:20 UTC──▶ maintenance {task:"cost"} ──▶ COST/DAY#<date> items (400-day TTL)
Telegram /cost ──▶ webhook ── reads COST/LATEST ──▶ reply
                         └─ stale (>26 h) or "/cost refresh" ──async invoke──▶ maintenance ──▶ report via outbox
every Lambda invocation ──▶ in-memory counters ──1 UpdateItem (ADD)──▶ USAGE#<date>/APP
```

**What is measured** (`src/cost/collect.ts`, free APIs only):

| Area | Measures | Read with |
|---|---|---|
| Lambda (every stack function) | invocations, errors, throttles, avg / p50 / p95 / max duration, GB-s (memory × duration), timeouts (max ≥ timeout) | `GetMetricStatistics`, `GetFunctionConfiguration` |
| DynamoDB | consumed RCU/WCU (table + GSIs), read/write throttles, provisioned units, table size | `GetMetricStatistics`, `DescribeTable` |
| SQS (all 3 queues) | sent, received, deleted, empty receives (Lambda long-polling), max visible, max age, request count | `GetMetricStatistics` |
| EventBridge Scheduler | invocation attempts, target errors, throttles, dropped | `GetMetricStatistics` |
| CloudWatch | log bytes ingested per group, stored bytes, retention, alarm and dashboard counts | `GetMetricStatistics`, `DescribeLogGroups`, `DescribeAlarms`, `ListDashboards` |
| Network | outgoing HTTP requests and downloaded bytes per host, browser navigations, network errors | in-app counters |
| Telegram | Bot API calls, messages sent, failures, 429s | in-app counters |
| Billing (actual) | budget limit, actual month-to-date spend, AWS forecast; Free plan credits | `budgets:DescribeBudget`, `freetier:GetAccountPlanState` |

Not used, on purpose: `GetMetricData` ($0.01 per 1,000 metrics), Cost Explorer ($0.01 per request), custom CloudWatch metrics ($0.30 each).

**Estimates** (`src/cost/estimate.ts`): eu-north-1 prices from the AWS Price List API (`config/pricing.ts`, dated). Each service's always-free allowance is applied separately, with a `safetyMarginPct` (20 %) on top. Low, expected and high scenarios come from the quietest, average and busiest measured day. The estimate is cost before credits, which is what the `job-hunt` budget (UnblendedCost) tracks. **The bill is the budget's "actual" figure, not the estimate.**

**Budget:** the existing `job-hunt` budget ($1/month) is read, never created or changed (stack parameter `BudgetName`). The daily run sends a warning when the projection, actual or AWS forecast reaches 80 % (`costSettings.warnAtBudgetPct`). Budget email alerts are configured in the AWS Budgets console on that budget.

**Dashboard:** `job-finder-usage` (stack output `UsageDashboardUrl`), 41 metrics, which keeps it within the free dashboard allowance.

**Measured so far** (2026-11-11, collector run read-only against the account): one partial day (2026-11-10, first deployment): 152 invocations, 198 RCU / 451 WCU consumed, 4,321 SQS empty receives; budget actual $0.00; Free plan, $140 credits until 2027-05-10. That is too little to project from: use `/cost` after a few full days.

**Modelled monthly use** (configuration-based, to be replaced by measurement):

| Service | Modelled use | Free allowance |
|---|---|---|
| Lambda requests | ~95k (boards 43k, LinkedIn orchestrator 14.4k, Gmail 14.4k if on, reconciler 8.6k, Indeed inbox 4.3k, sources ~3k, sends/webhook ~2k) | 1M |
| Lambda compute | ~260–310k GB-s; headless browser and board ticks dominate. **The line that can exceed the free allowance** (each extra 10k GB-s ≈ $0.13) | 400k GB-s |
| DynamoDB | 15 RCU / 15 WCU provisioned, auto scaling off | 25 / 25, 25 GB |
| SQS | ~650k requests, mostly the Lambda poller's empty receives on the FIFO queue | 1M |
| Scheduler | ~90k | 14M |
| CloudWatch | 6 alarms, 1 dashboard, ~2.6k API calls, logs kept 14 days | 10 / 3 / 1M / 5 GB |
| S3 (SAM artifacts) | a few MB, 14-day lifecycle | may cost cents |

Modelled scenarios (before credits, +20 %): low **$0.00**, expected **$0.00**, high **≈ $0.10–$1.00**. The high case is reached only if Lambda compute goes over 400k GB-s.

**LinkedIn searches:** one schedule (`rate(3 minutes)`) invokes one orchestrator, which scrapes LinkedIn's search results for the 6 saved searches marked `scrape: true` in `config/linkedin-searches.ts` (outside Egypt, remote roles only); the other saved searches are `/linkedin` buttons for your browser. The 6 are broad (every backend family in one Boolean query), because LinkedIn ignores the workplace, experience and sort filters and narrower variants returned the same jobs; past-hour windows keep most runs to one results page. Pace without a proxy (`limits.linkedinSearch.pacing.direct`): Egypt past hour every 10 minutes and its 24 h sweep every 2 hours; remote past hour every 15 minutes and its 24 h sweep every 3 hours; the Arabic and EMEA week sweeps every 12 hours: ~11 search runs and ~25 requests an hour, free. A cycle starts at most 2 due searches, Egypt searches first, then the most overdue; last-run times are kept in the source state. Results come in relevance order, so a search reads further pages (up to 3) while a page still holds jobs not seen before, within 3 results pages per cycle; a 30-day seen store (`src/data/seen.ts`) tells new jobs from ones processed in an earlier cycle, and only new jobs go through the pipeline, the first 2 per cycle (Egypt first) with their job page. That is at most 5 requests to linkedin.com per cycle, typically ~25 an hour, one at a time through the domain gate with a random 2–6 s gap (`requestGapMs`); each cycle also starts at a random moment within 2 minutes of its 3-minute tick (EventBridge flexible window), so the requests keep no fixed rhythm. **Transport chain (automatic):** LinkedIn is reached the cheapest way that works (`src/sources/linkedin/transport.ts`): 1. **direct** (Lambda's IPs, free); 2. **proxy list**: SSM SecureString `/jobfinder/linkedin/proxy-list-url` holding your proxy provider's list-download URL (one proxy per line: `host:port:user:pass`, `host:port` or `http://user:pass@host:port`; e.g. Webshare's download link, which its free plan includes; or `webshare:<API key>`, which reads the list from Webshare's API and keeps working when download links or passwords are regenerated, whereas a stored download link dies when Webshare issues a new one), re-downloaded every 6 h and used in rotation, a proxy that fails to connect resting 30 minutes; 3. **proxy gateway**: SSM SecureString `/jobfinder/linkedin/proxy-url` (`http://user:password@host:port`). After 3 cycles in a row in which LinkedIn refused every request, the bot moves to the next configured transport (after the last, back to direct) and sends a Telegram notice; while on a proxy it tries direct again every 6 hours and returns to it when LinkedIn answers. Unconfigured transports are skipped; each keeps its own linkedin.com cooldown; `/status` shows the transport in use and `/resume linkedin-search` clears all their cooldowns. Settings are re-read every 10 minutes and the value `none` switches one off; nothing else uses the proxies. Public free-proxy lists are deliberately not supported: many are other people's machines relaying traffic without consent, and LinkedIn blocks them first. A 429 still ends the cycle and cools linkedin.com down, which also caps proxy traffic. With a proxy the `proxied` pacing applies (`limits.linkedinSearch.pacing`): every scraped Egypt search every 15 minutes and every other one hourly (15 search runs an hour), up to 5 searches, 7 results pages and 4 job pages per cycle, 1–2.5 s apart; ~0.3–0.5 GB of proxy traffic a month (~20 KB per request). Without one, the `direct` pacing above applies. Measured: ~12 requests a minute drew HTTP 429 after 2–3 cycles (2026-11-13); 100–150 requests an hour ran 11 hours, then LinkedIn rate-limited nearly every cycle for over a day (2026-11-16/17). linkedin.com refuses about half of all guest requests at random with a 429 and no Retry-After (measured from Lambda in five regions, 2026-12-15), so a refused page is retried up to twice, a random 4–7 s apart (`rateLimitRetries`), which gets ~88% of pages through; a page refused 3 times ends the cycle and rests linkedin.com for 4 minutes, doubling only while 429s continue, at most 1 hour (`rateLimitCooldownMs`; other hosts start at 15 minutes). When a cycle leaves linkedin.com refused for 1 hour or more (`banAlertMinMs`: the longest cooldown, a long Retry-After, or a manual-review pause), the owner gets one Telegram alert with the time searches resume (or, for a pause, to send /resume linkedin-search). While it rests, cycles are recorded as `DEFERRED` with the time the cooldown ends and send no request. Searches stop starting at 32 s, job pages at 50 s, leaving time to store the results within the 60 s invocation. A 5xx or network error is retried once inside the request; a failed or cut-off search stays due for the next cycle. Cards LinkedIn returns are re-checked against the search's country, workplace, date posted and experience where the card states them; employment type and Easy Apply are applied by LinkedIn only (noted on the search outcome). A rate limit (HTTP 429, or LinkedIn's 999), a sign-in wall or a security check stops the cycle, and the host breaker cools linkedin.com down. A results page LinkedIn returns without recognisable job cards (a markup change), or more than half of a cycle's cards unreadable, pauses the source for review with a Telegram alert; `/resume linkedin-search` after fixing the parser. Real responses saved in `test/fixtures/linkedin-guest-*.html` make a markup change fail CI. Outcomes distinguish `SUCCESS`, `NO_RESULTS`, `RATE_LIMITED`, `BLOCKED`, `AUTH_REQUIRED`, `UNPARSEABLE`, `PROVIDER_STOPPED`, `DEADLINE` and `FAILED`. Alert emails (Gmail) and saved pages are additional LinkedIn inputs.

**LinkedIn schedule cost:** no AWS resources or paid APIs beyond the existing schedule and orchestrator. At 14,400 monthly Lambda invocations, request charges are below the 1M-request monthly free tier; compute depends on duration and total account usage. A conservative upper bound at 512 MB and the full 60-second timeout every invocation is 432,000 GB-s, about $0.53 above a remaining 400,000 GB-s free allowance (at $0.0000166667/GB-s). A cycle sends at most 5 requests and usually ends within ~15 s, well under that bound. Scheduler and DynamoDB usage may add cost depending on the account's remaining free tiers and existing capacity, so the $1 account budget cannot be guaranteed from repository data alone. No budget was changed.

**New data items:** `USAGE#<day>/APP` (counters, ADD), `COST/DAY#<day>` (one collected day), `COST/LATEST` (billing snapshot); `SOURCE#linkedin-search/RUN#…` holds per-search outcomes; `INDEED#INBOX/JOB#<id>` holds Indeed cards until processed (7-day TTL). All are read by key or by a single-partition range query; no scans.

**New IAM (maintenance, read-only):** `cloudwatch:GetMetricStatistics|DescribeAlarms|ListDashboards`, `logs:DescribeLogGroups` (these support no resource scoping); `dynamodb:DescribeTable` on the table; `lambda:GetFunctionConfiguration` on `job-finder-*`; `budgets:ViewBudget` on `budget/job-hunt`; `freetier:GetAccountPlanState`. The webhook gets `lambda:InvokeFunction` on the maintenance function only.

**New environment variables:** `STACK_NAME` (all functions), `ACCOUNT_ID`, `BUDGET_NAME` (maintenance), `MAINTENANCE_FUNCTION` (webhook).

## Where the implementation adds detail the plan left open

- **Retry budget:** SQS `maxReceiveCount` is 10 rather than the plan's example of 5. Waiting for the 1.1 s send slot or for a Telegram 429 counts as a receive.
- **`/resume <source>`** clears a manual-review pause after a human has checked the cause; the plan requires manual review but doesn't name a command. Plain `/resume` still resumes instant alerts.
- **Discovered boards** start at a 180-minute interval and a `low` priority. Watchlist boards marked `high` move to 30 minutes after 24 stable checks.
- **`/missed` reports** are stored under the source's partition (`SOURCE#<id>` / `MISSED#…`, TTL 30 days). The URL is never fetched.
- **Jobs that pass the hard filters** but score below 60 are still stored (no alert), so `/search` and `/top` can find them.
