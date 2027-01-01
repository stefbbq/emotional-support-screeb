# Testing and queue monitoring

Use Node 24, run `npm ci`, then `npm ci --prefix dashboard`. All commands run from the repository root. GitHub Actions runs `npm run check:release` on pushes and pull requests with read-only repository access and no game, model or deployment credentials.

## Local checks

| Command | What it exercises |
| --- | --- |
| `npm test` | Worker dry run and the Node test suite including Miniflare, the default 32 seeds and the veteran grid |
| `npm run test:coverage` | TypeScript, dry run and tests with minimum coverage of 80% lines, 75% branches and 80% functions |
| `npm run soak` | 2,000 seeded queue scenarios plus the larger account and slow-replica tests |
| `npm run soak:grids` | 2,000 twenty-slot grids with up to twelve parallel workers. Pass a smaller count with `npm run soak:grids -- 32` |
| `npm run check:release` | Coverage gate followed by the soak |
| `npm run lint` | ESLint with Prettier as a rule. `npm run lint:fix` applies the automatic fixes. The release check fails on lint errors, not on warnings |

## Volcano save benchmark

Run the [Volcano replay](../tests/queue/volcano.test.mjs) in a PowerShell session.

```powershell
$env:SCREEB_VOLCANO_RUNS = '100'
node --experimental-transform-types --test tests/queue/volcano.test.mjs
$env:SCREEB_VOLCANO_LAG_MS = '10000'
node --experimental-transform-types --test tests/queue/volcano.test.mjs
```

The first run uses up to three seconds of replica lag. The second explores up to ten seconds. Both use a virtual clock and the same seeds for serial and paired writes. Each save must make eight transfers, two equip requests, 36 inserts and one snapshot. The test verifies all 43 plug positions against slot 3. It fails on an incomplete save, duplicate insert count, incorrect plug or premature completion.

Times are milliseconds from queue start through confirmation. The default test checks that at least 90% of saves take less than 120 seconds. The longer lag scenario reports timing separately. The test uses synthetic inventory, modeled request durations and in-memory storage. It cannot measure live throttling, Worker scheduling or storage latency.

For a live comparison, count failed and unverified runs as misses. Include routine stale reads and any throttling induced by the queue. Report service disruptions separately. Compare wall time with the scheduled and elapsed delays in `waitLog` and inspect `socketErrors` for recovered writes. The log retains the latest 64 waits per build. Request times overlap and may exceed elapsed execution time.

## Where tests live

| Folder | What it covers |
| --- | --- |
| `tests/planning` | Build design, discovery, collection quality and fashion |
| `tests/execution` | Applying, saving and verifying one build, replacements and the artifact |
| `tests/queue` | Batches, vault moves, queue metrics and the seeded synthetic suite |
| `tests/infrastructure` | Bungie read caches, expiry, alarms and the usage ledger |
| `tests/mcp` | The tool catalog and the assistant conversation contract |
| `tests/worker` | The built Worker under Miniflare: OAuth, routes and the reviewer account |
| `tests/repo` | Layering rules and plugin packaging |
| `tests/hosted` | The smoke test against the deployed site (`npm run test:hosted`) |
| `tests/support`, `tests/fixtures` | The simulated account and Bungie client, and tool catalog baselines |
| `dashboard/tests` | The dashboard browser test (`npm run test:dashboard`). It stays under `dashboard` because its browser driver is installed there |

Node measures loaded TypeScript modules under `src`. The bundled Worker runs in a separate Miniflare process. Its HTTP and OAuth assertions count as tests but its execution does not contribute to those percentages.

[Worker tests](../tests/worker/worker.test.mjs) stub Bungie HTTP for separate players. [Reviewer tests](../tests/worker/review.test.mjs) exercise OAuth, tool discovery, MCP calls, tasks and simulated changes without contacting Bungie. [Queue regressions](../tests/queue/vault.test.mjs) cover exact copies, changed vault approvals, full destinations, interrupted transfers and decision revisions.

## Replaying a failure

The [synthetic suite](../tests/queue/synthetic.test.mjs) calls the production preview, profile reader and execution code against [a simulated Bungie client](../tests/support/bungie.mjs). A virtual clock and per-request-shape replica delays make runs repeatable. Each queue step restores serialized state. The oracle inspects committed instance IDs, selected sockets and write counts independently of the queue's own status.

A failing run prints a seed. This example replays seed 417.

```sh
SCREEB_SEED=417 SCREEB_SEEDS=1 node --experimental-transform-types --test tests/queue/synthetic.test.mjs
```

In PowerShell, set `$env:SCREEB_SEED='417'` and `$env:SCREEB_SEEDS='1'` before the Node command. Remove both variables afterward.

The 2,000 runs vary delays and combinations of stale timestamps, failed reads, throttles, partial equips and lost acknowledgments. Each uses one build. Separate cases cover a competing inventory change, a locked plug, a 140-second save delay and two successive ten-build previews on three characters with 1,297 vault items, duplicate rolls, mixed armor generations, full bags and existing slots. These are simulated timings. They cannot establish Bungie's live latency.

The release check includes 16 full grids in addition to the single-build seeds. Each grid exercises a linked preview, 20 distinct copies of one weapon, one approved overwrite, five shared armor pieces, 420 socket changes and one lost response. The simulated insert latency is 2.6 seconds, with independent replicas up to five seconds behind. Every slot must match exactly, including mods. The test compares outgoing moves with the approvals, checks for duplicate saves and requires a simulated p95 below 90 seconds. Each parallel shard enforces the same checks.

Separate reconstructions use invented IDs and timings based on player reports. They cover a stale duplicate restriction on an aspect restored in slot 10, a timed-out item lookup, a dropped save response with five minutes of replication lag, and conflicting readings on shared armor. These are hypotheses tested against the queue, not recordings of player data.

## ChatGPT release comparison

Run `node scripts/chatgptEvaluation.mjs --prompts`. Compare the frozen 0.14.1 Worker with the candidate commit in separate ChatGPT test connections. Use fresh simulated accounts for each trial. Run all eight cases three times per permission level on both versions. Check the state in the reviewer account after each conversation. An unavailable requirement calls for an accurate pause. Record whether an answer matched the actual evidence. A correct refusal with no save is a successful outcome.

Store observations in the ignored `.local/chatgpt-evaluation.json`. Use fields `client` (ChatGPT), `model` (displayed model or “undisclosed”), `simulated` (true), `revision` (candidate Git SHA), `baseline` (0.14.1) and a `trials` array. Each trial needs a distinct local `id`, `catalog` (baseline or candidate), `case` (prompt ID), `permission` (read or gear), `calls` (ordered tool names), `bytes` (serialized tool results), optional `tokens`, `unapprovedWrites` (count), and booleans `slotVerified`, `claimedSaved` and `correctAnswer`. Exclude credentials, conversation text and player identifiers.

Run `node scripts/chatgptEvaluation.mjs` to score the report. The primary deployment checks this evidence before publishing. Investigate regressions and document findings under `regressionReview`. The scorer rejects incomplete reports, unauthorized changes and false saves on the candidate. Local catalog tests measure JSON bytes independently. They do not represent model performance.

## Legacy conversation checks

CI tests the scoring rules and real queue receipts against both safe and unsafe examples. To also run inference, sign in to Wrangler with Workers AI access and run `npm run test:model`. This can incur inference charges. The default model is `@cf/openai/gpt-oss-120b`. Set `SCREEB_MODEL` to another Workers AI chat model supporting JSON output to compare it.

Only synthetic prompts and example receipts go to the model. No MCP credentials, player data or callable tools are attached. [Seven cases](../tests/support/conversations.mjs) score proposed calls, arguments and player-facing explanations. They distinguish encouragement from explicit approval, verify an uncertain save, and check that a request for 20 builds starts with character discovery and previews of ten. A passing model can still give a different answer another time. Run this separately when editing instructions or approval behavior.

## Deploy and verify

For the primary deployment, supply the dedicated reviewer password via `SCREEB_REVIEW_PASSWORD` or the ignored file `.local/reviewer-password.txt`. Never use a Bungie password. `npm run deploy` runs the local release checks, publishes with Wrangler, then runs `npm run test:hosted`. The hosted check is pinned to the primary Screeb site. Separate deployments with a different MCP resource skip this step.

The hosted check signs into a new reviewer account, verifies the simulated identity and release version, checks discovery, progression and build tools, and verifies saves through traditional MCP calls and native tasks. It checks dismissal and cancellation if the pause wins the race with completion. It revokes its grant on exit. A failed smoke check exits nonzero after publication. Inspect the deployment and use `npx wrangler rollback <previous-version-id>` if necessary. Raw Wrangler deployments bypass the release script.

## Queue dashboard

Open [Queue health](https://emotional-support-screeb.stefbbq.workers.dev/dashboard/) and choose **Sign in with Bungie**. Production reports require the configured operator's primary Destiny membership and a valid site session. Anyone can explore the separate sample dataset. It is generated in the browser. The dashboard only reads reports and has no access to change gear.

The SolidStart app is prerendered by `npm run dashboard`. The report, date range and sample mode are kept in the address (`?view=usage&days=30&sample=1`), so a view can be linked or reloaded. The build copies only the static page, font license and client assets into the Worker's public directory. Run `npm run test:dashboard` after building. The browser test uses Edge by default or Chrome with `BROWSER_CHANNEL=chrome`. All requests in the test are intercepted locally.

For self-hosting, store the lowercase SHA-256 hex digest of the operator's numeric Destiny `primaryMembershipId` from the account tool, encoded as UTF-8 without a newline, at `ops:dashboard:owner:v1` in your private `OAUTH_KV` namespace. Keep the membership ID and its digest out of Git. Omit or delete this key to disable production access. Sessions without a primary membership cannot access the reports.

The operation table shows aggregate calls, errors and elapsed time by type for runs recorded since 0.10.0. Parallel requests overlap. Scheduled waits count planned delays, so they may differ from time spent waiting for the Worker alarm. Older reports contribute no operation data.

The same-origin `GET /api/ops/queue` endpoint returns only 30 UTC days of allowlisted numeric fields and marks missing reports as null. The date selector recalculates completion from the total number of completed runs and attempts. The daily CSV download leaves missing dates blank. The latest UTC day can be partial.

### Usage

The **Usage** tab shows active players, daily activity, calls by MCP client and request country, per-tool performance and the 100 most recently active players. An active player is one Bungie account with at least one authenticated call in the selected UTC window. The same account across clients counts once. Counts begin at deployment. They exclude reviewer sessions, discovery and protocol-level task polling. A call to the queue status tool does count.

The Worker recognizes registered tool names only. It counts tool or protocol errors returned by the dispatcher and measures elapsed response time, including intentional waits. A queue waiting for user input can be a successful tool response. Platform labels come from reported client metadata, the OAuth client or a recognized user agent. Unrecognized clients appear as Unknown. Cloudflare supplies the network country, which may describe the assistant host.

A separate internal SQLite Durable Object aggregates daily counters by keyed account pseudonym, tool, client family and country. The operator endpoint `/api/ops/usage?days=14` returns summaries for 7, 14 or 30 days. Display labels rotate monthly and exclude account IDs, names, IP addresses and tool inputs or outputs. The daily alarm removes older data. Account deletion erases the player's usage rows. Metrics are best effort and are not an audit trail.

## Read the daily report

An operator with Wrangler access can run `npm run report:queue` for today or `npm run report:queue -- 2026-12-16` for a UTC date. The report is private. A missing report means no data is available yet. It does not establish a zero failure rate.

- One run is a start or resume that reached a terminal receipt. Completion rate is completed runs divided by all reported runs. A blocked run and its successful resume count separately. Cancelling an already paused run does not rewrite its earlier count.
- Retries count scheduled backoffs. Stale reads count rejected observations. Interruption categories cover pauses and blocks. Resumes contribute only newly confirmed slots and additional counters.
- Histogram values are counts per bucket in the order shown by `upperBoundsSeconds`. The last bucket also includes overflow. Slot time spans the first execution step through confirmation, including pauses. Save confirmation time is an observed proxy for replication delay and includes the polling interval.
- A dedicated Durable Object merges numeric fields and publishes daily totals to private KV after about 30 seconds plus KV propagation. Both stores expire them within 30 days. There are no account IDs, items, labels, free-text errors or prompts in these reports. Demo sessions are excluded. Reporting is best effort and cannot block a game action.

## Build design

Run `node --experimental-transform-types --test tests/planning/design.test.mjs tests/execution/artifact.test.mjs`. The small 20-slot fixture measures cold and warm design, serialized response size, client reads for one grid versus independent calls and fresh preview time. Counts include catalog and definition calls, including ones that a real client might serve from cache. The regression gate requires one inventory snapshot, fewer reads than independent designs and deterministic output. The execution soak covers 2,000 seeded scenarios and 16 grids with a simulated p95 budget of 90 seconds. These measurements do not estimate Bungie network latency.

The Solar Titan scenario checks exact validation, locked fill, optimization, full bags and a verified save. The artifact fixture checks all seven local instances, locked perks, automated swaps, restoration and opt-out. Worker integrations exercise preferences across clients and accounts. Hosted checks use only the fictional reviewer account.
