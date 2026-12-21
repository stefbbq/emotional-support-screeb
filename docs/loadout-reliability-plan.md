# Reliable loadouts and armor advice

Implementation in Screeb 0.7.0. The original findings below refer to [527d058](https://github.com/stefbbq/emotional-support-screeb/commit/527d0586c2695375bc9a0fc456f3df430b7cc3e0). The goal is one preview, one approval for the listed changes and a verified result per slot. The player should only need to intervene when a decision changes the plan or the game cannot confirm an action.

## Verification

[Regression tests](../tests/execution/reliability.test.mjs) replay the two Hunter swaps, an interrupted 20-slot grid, partial refusal, stale profiles, missing or duplicate item results, changed gear, shared armor and legacy upgrade costs. The timing fixture runs ten slots each with zero, three and fifteen mod changes. It advances the clock 50 ms per ordinary request and 550 ms per insert. These synthetic timings test queue overhead. They cannot predict live Bungie latency.

The hosted service needs a separately approved player trial to measure actual timing. Armor advice checks up to four compatible replacement candidates per blocked piece, sorted by reported capacity. A fresh preview is required to use a suggestion. The generator indexes installed masterwork plugs from the English Bungie manifest. Unrecognized rolls and dynamic costs remain unknown.

## What the code explains

| Report | Finding | Work |
| --- | --- | --- |
| 1. Exotic swap | [equipBuild](../src/application/execution/equip.ts) checks the final set for duplicate equip limits, then sends every changed item together. It reads individual results, but [Journal.send](../src/application/execution/operations.ts) records acceptance before those results are evaluated. The incident's exact rejection code is unknown. | A |
| 2. Resume loop | A single recorded equip for the character sends every remaining mismatch into the wait path. Resume resets the batch wait counter. | A |
| 3. Premature save failure | Direct and queued saves already call `saveBuild`. Its short pre-save checks can fail on old data. The queue converts certain old socket values into waits, but excludes missing gear. | B |
| 4. Unexpected preview item | [previewBatch](../src/application/queue/previewBatch.ts) fills omitted slots from starting gear. [Definition lookup](../src/infrastructure/bungie/bungie.ts) can turn a failed request into a missing definition. [The runner](../src/infrastructure/storage/batch-runner.ts) serializes previews and a new preview can replace an old one. Cross-preview contamination is unproven. | C |
| 5. Old appearance | [chooseStyle](../src/application/execution/loadouts.ts) keeps occupied-slot values before considering the new theme. | C |
| 6. Conflicting checks | [verify_build and get_gear](../src/interfaces/mcp/guardianHandlers.ts) both request components 200 and 205 for equipped gear. The queue and save guards request different component sets. Separate reads can disagree. Neither tool is known to be consistently faster. | B |
| 7. Vague progress | The queue drops individual equip results and [stepBatch](../src/application/queue/stepBatch.ts) partly determines retry behavior from human-readable text. | A, B |
| 8. Slow runs | Multiple reads, fixed sleeps and backoff are visible in code. The time spent in each versus Bungie propagation needs measurement. | E |

## A · Make equip operations recoverable first

1. Plan the transition from current to requested equipment in preview. Use equip-limit groups for armor and weapons independently. A same-slot replacement can go straight in. For a move between slots, equip the approved replacement for the outgoing Exotic first, verify it, then equip the incoming Exotic. Group independent changes where safe. If the final set conflicts or a required replacement is missing, propose an owned alternative before moving anything.
2. For Renewal Grasps → Celestial Nighthawk, show the replacement gloves, verify the gloves are equipped, then send the helmet. For Nighthawk → Caliban’s Hand, replace the helmet first. Include any required source-character swaps and vault or inventory capacity checks. Never silently borrow an equipped item.
3. Persist the phase, attempt, character and exact item IDs before dispatch. In one durable update, map [Bungie's per-item status](https://bungie-net.github.io/multi/schema_Destiny-DestinyEquipItemResult.html) back to each ID and keep the code. Missing, duplicate or malformed results are unknown. [EquipItems can ignore missing items](https://bungie-net.github.io/multi/operation_post_Destiny2-EquipItems.html). Keep request acknowledgements separate from verified equipment.
4. On resume, read current state first. Skip already satisfied items, including manual completion. For a definite, recoverable refusal, revalidate dependencies and retry only the refused IDs once. Honor throttle delays separately. Stop on a permanent rejection with the item, reason or raw code and a concrete next step. An uncertain delivery or accepted item gets read-only reconciliation. Never resend it on a timer.
5. Keep retry counts across restarts and resumes. Treat old journals with only a character-level flag as uncertain. Preserve existing transfer, socket and snapshot protections. Apply the same ordering and result handling to direct equips, source swaps and queued builds.

**Pass condition** — Inject a mixed success and refusal, restart the worker, then resume. Only the refused item can be sent again. No snapshot occurs before the final set matches. A lost response causes zero duplicate writes.

## B · Reconcile observations and guard the save

- Give direct tools, the queue and status calls a shared comparison routine. Include character, observed item IDs by slot, [profile generation time](https://bungie-net.github.io/multi/schema_Destiny-Responses-DestinyProfileResponse.html), read time and missing data. Keep targeted item reads for changed sockets. Do not assign a profile timestamp to a separate item read.
- Within an operation, keep the newest comparable observation. Older results cannot undo verified progress. Conflicting reads with equal or unknown timestamps require a fresh check. A pre-write value following an acknowledged change is consistent with lag. An unexpected third item, changed destination or unapproved source change on a fresh read requires a new preview.
- Start with an immediate read, then check roughly every two seconds while changes are pending, respecting throttles. Count distinct newer observations separately from repeated cached responses. Start with a 90-second no-progress bound per phase, persisted across resumes. On expiry, pause with expected and observed values and a read-only recheck. Never infer a refusal from elapsed time.
- Use the existing shared save path as soon as gear and required active sockets match. Keep the final destination and equipment guard. A regression to old gear here returns to reconciliation. Require a fresh coherent match before sending the snapshot. Verify the saved slot immediately, then poll by operation ID if necessary. Keep ambiguous snapshots reserved across pause and resume. Report any plugs Bungie omitted from readback.
- Return structured reasons through batch status, MCP Tasks and older clients. Include slot, phase, affected items, last result, next check and whether a snapshot was sent. Examples include “Helmet refused. Checking replacement gloves before retrying” and “Gloves accepted. Last gear update predates the swap. No save sent.” A terminal receipt lists confirmed, pending and untouched slots.

**Pass condition** — Replay 20 seconds of mixed old and new reads, including a stale final guard. Save once after convergence. A real destination change stops the run before the write. An unresolved save never advances to the next slot.

## C · Make previews reproducible and overwrites intentional

- Freeze the starting profile and simulate each collection on its own copy. Resolve requested equipment slots before filling omissions. Retry a transient definition failure once outside the failed promise cache. Never infer an equipment slot from a vault storage bucket. On unresolved data, return the build, item, source and lookup failure.
- Label items and sockets as requested, retained from start, or restored after an earlier build. Test Aurora Dawn as both starting gear and an unrelated vault item. Trace its inclusion through those labels. Replay overlapping requests, a failed definition and two clients. Bind approval to a specific preview ID and contents. Return an explicit superseded result for replaced previews. Keep one active writer.
- Default a build overwrite to automatic name, color and icon from the planned subclass. Show old → new presets, honor explicit fields, offer preservation, and leave partial `customize_loadout` edits unchanged. Exclude the destination from used names and include earlier planned slots. Use deterministic available fallbacks for duplicate themes. Pin the previewed hashes and verify all three after saving.

**Pass condition** — Identical inputs and manifest produce the same preview. Switching Prismatic to Gunslinger shows Solar styling before approval. A color-only customization leaves name and icon intact.

## D · Explain armor tradeoffs before approval

Extend [armor planning](../src/application/planning/armor.ts), [optimization](../src/application/planning/optimizer.ts) and [socket validation](../src/application/execution/crafting.ts) with the same per-piece assessment. Return it in recommendations and previews, including blocked builds. Group repeated issues by armor instance across the collection.

1. Report current energy used, capacity, cost removed, cost added, final usage and shortfall. Keep untouched mods in the budget. Separate insufficient energy, missing compatible sockets, locked or disabled choices, conflicting mods and unknown data. Preserve the reasons discarded when filtering planner candidates. Apply energy-releasing changes first and recheck eligibility before dependent inserts.
2. Show the best feasible free option first. Compare cheaper mods, rearranging compatible mods and another owned piece. Show which stat target, set bonus or requested effect changes. Distinguish mandatory constraints from preferences. Never silently omit a requested mod.
3. Identify armor generation from validated instance and socket evidence. Test old and new rolls of the same Exotic, Artifice armor and class items. Report unknown when evidence is insufficient. Low Power, a missing tier or no set bonus alone cannot establish generation. Warn only when an alternative improves the requested build.
4. [Armor 3.0 drops with full mod energy](https://www.bungie.net/7/en/News/article/destiny_update_9_0_0_1). Masterworking it cannot solve a capacity shortfall. For [legacy armor](https://help.bungie.net/hc/en-us/articles/360049202371-Armor-2-0-Finishers-and-Armor-Mods), suggest an upgrade only when the specific next steps demonstrably unlock enough energy. Show verified material costs and balances when available. Flag unknown costs and count a shared upgrade once.
5. Screeb uses [Bungie's free, reversible socket action](https://bungie-net.github.io/multi/operation_post_Destiny2-InsertSocketPlugFree.html). Offer a choice between a free revision and an in-game upgrade. After a manual upgrade, reread the piece and preview the revised build. Approval to equip or save never authorizes spending.

**Example with illustrative numbers** — “These gloves need 9 energy and have 7. Swapping the +10 stat mod for +5 frees 2 energy. Your vault pair fits the original mods but breaks the two-piece bonus. Keep the bonus with the cheaper mod, or use the vault pair?”

**Pass condition** — Test an upgradeable legacy piece, a full-energy piece, a locked mod, an unknown cost and a shared piece across builds. No paid action is sent. The player can see which builds each decision affects before approving.

## E · Measure speed and prove the full grid

Start recording a baseline before A. Break down preview, transfer, equip, socket, readback, throttling and scheduler time. Compare median and p95 per slot for gear-only, shared armor and full-mod runs against the same simulated Bungie delays. Keep account IDs and inventory out of aggregate metrics.

- Reuse validated reads within a step, avoid refetching unchanged definitions, poll only unresolved items and continue independent work when safe. Remove redundant sleeps on immediate success. Keep final safety checks and serialize character mutations.
- Replay a 20-slot grid as two sequential collections under the current ten-build limit. Refresh before the second collection. Preserve the approved row order, skip verified work and require explicit approval for occupied destinations. Include a stop after slot 2 and an existing slot 16. Never infer permission to finish the grid from a prior run.
- Add deterministic tests with a fake clock to [builds](../tests/execution/builds.test.mjs) and [queue](../tests/queue/queue.test.mjs), plus client-facing status and receipt tests. Gate release on zero repeated uncertain writes, zero false confirmations, bounded waits and no scheduled backoff on immediately consistent responses. Compare timings before promising a completion time.
- Ship A and B together first, then C, D and the measured speed improvements. Run type checks, the full test suite and a simulated queue before rollout. Use a separately approved single-slot live trial before a full grid. Do not replay outstanding operations during rollout.
