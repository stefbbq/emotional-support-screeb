# Integrate Screeb into an MCP client

[Back to the README](../README.md) · [Tool schemas](../src/interfaces/mcp/tools.ts) · [Test cases](../tests/review.test.mjs)

## Connect to the hosted server

If your client uses an `mcpServers` map with HTTP entries, add a single entry like this one. Field names vary by client.

```json
{
  "mcpServers": {
    "screeb": {
      "type": "http",
      "url": "https://emotional-support-screeb.stefbbq.workers.dev/mcp"
    }
  }
}
```

For a client that only launches local commands, use the [mcp-remote bridge](https://github.com/punkpeye/mcp-remote) with Node.js instead. Choose one configuration per client to avoid duplicate tools and sign-ins.

```json
{
  "mcpServers": {
    "screeb": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://emotional-support-screeb.stefbbq.workers.dev/mcp", "--transport", "http-only"]
    }
  }
}
```

## Authentication and discovery

1. Connect using an MCP SDK with Streamable HTTP and OAuth support. A first unauthenticated request should return HTTP 401 with a `WWW-Authenticate` challenge. Follow discovery to [authorization server metadata](https://emotional-support-screeb.stefbbq.workers.dev/.well-known/oauth-authorization-server).
2. Register the client or use a client ID metadata document. Use the full MCP endpoint as the OAuth resource. Start the authorization code flow with PKCE and a callback your client can receive. The player signs in with Bungie through Screeb.
3. Keep each player’s authorization separate. Store tokens securely for that player and connection. A site login cookie is only for the website. The MCP client receives Screeb tokens and never needs the Worker’s Bungie credentials.
4. Use `server/discover` and per-request metadata with MCP `2026-07-28`. Clients on `2025-03-26`, `2025-06-18` or `2025-11-25` use `initialize`. Then call `tools/list`. The current catalog exposes 28 tools without gear access and 39 with it. Private loot history and explicit build preference updates are available independently of gear access. Recheck tools after a permission change.

Screeb accepts MCP POST requests. A browser connecting directly from another origin will receive a 403. For a web app, run the MCP client on your backend. Treat transport errors, JSON-RPC errors and tool results with `isError: true` separately. On success, the first text content block contains JSON. A simulated account also returns a second block identifying the simulation.

## Picking a next step

Ask “What should I do next?”, “What’s left for my next Guardian Rank?” or “Which adventures unlock my Warlock’s missing Prismatic aspects?” The read-only `get_next_steps` tool accepts a class name or character ID and defaults to the most recently played character. Use `overview`, `rank`, `unlocks` or `aspects` as the focus.

The planner checks the seasonal rank and Bungie’s live rank objectives, including claims. It highlights active quests and matches [the six Pale Heart adventures](https://www.reddit.com/r/DestinyTheGame/comments/1ekf4b9/) to class-specific Prismatic rewards. It checks Bungie’s explicit unlock rules. The in-game flag shows current mission availability. Quest recommendations sample up to 12 steps and show up to six. Use `get_progress` for additional pages.

Use `get_weekly_opportunities` to check personal milestones alongside the public rotation. A possible overlap comes from a text match with sampled quests or rank tasks. Confirm requirements before promising shared credit. Dates are individual deadlines. Pass a quest name as `query` to `get_quest_path` or supply its numeric step `hash` to disambiguate.

`get_triumph_progress` starts with the closest titles. Pass the title as `query` for more detail. Choose `kind` of `triumph` or `seasonal` for those records. `get_collection_progress` accepts `collection`, `catalyst` and `pattern`. Completed entries are omitted by default. Read `unknown`, `hidden`, `catalogStale` and `unavailable` before interpreting an empty result. Follow `nextOffset` with unchanged filters. Collections reflects unlocks. Use inventory for current ownership.

## Inventory queries

For example, send the following `tools/call` parameters to count Void exotic heavy weapons across the account.

```json
{
  "name": "search_inventory",
  "arguments": { "slot": "power", "element": "Void", "rarity": "Exotic" }
}
```

`definitions` counts different items, `copies` counts instances, and `postmaster` is a subtotal. The first page can contain fewer rows than the counts. Pass the returned `nextCursor` as `cursor` on the next request, keeping filters unchanged. Restart without a cursor if the inventory changed. Leave `minPower` unset for ownership questions. Partial coverage cannot establish absence.

Use `get_build_inventory` for class-compatible equipment, which excludes Postmaster items. Use `inspect_build_item` on a specific instance for alternate perks, mods and subclass sockets. A loot checkpoint records when Screeb first observed an item. Bungie does not supply an exact drop time.

Combine `perk`, `locked`, `inLoadout`, `duplicatesOnly`, `wishlistOnly` and `minStats` with inventory filters. For a specific drop, use `evaluate_loot` with `itemId` and optional `mode` of `pve` or `pvp`. The requested copy comes first. Community matches require perks in distinct sockets. The list is incomplete and a missing match says little about an item's value.

## Armor and saved slots

```json
{
  "name": "optimize_armor",
  "arguments": {
    "characterId": "123456789",
    "minimum": { "Health": 100, "Grenade": 100 },
    "prioritize": ["Grenade", "Health"],
    "exotic": "Nezarec's Sin"
  }
}
```

Replace the example ID with a character ID from the same account. The solver uses displayed armor stats, current energy and unconditional fragment adjustments. `retain` pins instances and `exclude` removes them. Use `setName` with `minPieces` for set bonuses. Check `metTargets`, gaps and `truncated`. A bounded search can miss a better combination. No material spending or upgrades are assumed. Pass the stat, set and exclusion goals in `compare_builds.statGoals` for a complete kit. That mode preserves non-stat mods. Use `audit_loadouts` to find missing gear and possible issues in saved slots without equipping anything.

## Preview, approve and save one build

Use `compare_builds` with a character, goal, optional activity, subclass name or element and any instance IDs to retain. Screeb compares owned kits using installed traits, ability effects, ammo coverage, Power and availability. Ranking is heuristic. It includes a Voidwalker ability preference and checks several exotic prerequisites. Other subclasses generally keep their existing abilities. Review alternate rolls, mods, activity restrictions and unverified effects before committing. Use `equippedOnly: true` to explain the current kit after changes.

For Crucible, include PvP in the goal or activity. The planner uses competitive scoring and mod preferences. Use `type` and `traitEffects` for the selected copies. General effect text may omit mode-specific differences. Candidates are a shortlist. Use inventory search for absolute ownership claims.

For an optional four-column grid, pass `layout: "elementRows"` to `get_loadouts`. Slots 1–4 are Solar, 5–8 Arc, 9–12 Void, 13–16 Stasis and 17–20 Strand. Columns represent primary, secondary, tertiary and PvP builds, with alternate builds allowed in the last three columns. This labels existing positions only. Verify availability and use the numeric slot in the preview.

Prefer the background queue below when saving even one build with multiple mods. For foreground changes or explicit source replacements, preview a selection with `apply_build`, passing a specific slot or `firstEmpty: true` if saving. Screeb finds a compatible Legendary to release equipped gear on another character. It prefers that character’s inventory and can use a vault spare when there’s room. The preview pins the exact instances. Pass explicit replacement IDs only to override this choice. Review the exact preview with the player. Once approved send just `characterId`, the same membership, `planId` and `preview: false`. Resume a `continue` with the same ID and respect `retryAfterMs`. When `waitingForReadback` is set, `pendingSockets` counts earlier requests awaiting confirmation. Leave those writes alone. Stop on `blocked` and check the reason. Plans and write progress expire after 15 minutes. A changed plan needs a fresh preview. An uncertain save must be reconciled against the same slot before attempting another. A later equip does not update a saved slot automatically.

For variety, try “Give me three unusual Void builds with different exotics. Skip ones in my saved loadouts, plan my armor mods and show me how each plays.” Use `excludeSaved: true` to skip identified saved exotic armor and `avoidExotics` to omit previous suggestions. Request up to five options per comparison. The planner budgets standard armor mods using reported energy, unlocked sockets and the build goal. It leaves unverified and special sockets alone. Set `armorMods: false` to keep current mods. The preview shows removals, replacements and energy changes. Each build needs a current preview before approval.

New saves choose an available name, matching color and icon where possible. Supply `appearance` to choose specific presets. Use `get_loadout_presets` for valid labels and `customize_loadout` to change an existing slot without replacing its items. For a direct snapshot of a named build, include `expectedSubclass` and the expected items and sockets. Without those expectations the snapshot only checks that the current equipment is stable.

The save outcome is `confirmed` after matching readback, `accepted` when Bungie acknowledged the write but the profile has not confirmed it, `pending` when the write response is uncertain, or `failed` on rejection or failed checks. For accepted or pending changes use `verify_loadout` with the returned operation ID and the same connection. This sends no write. Recent saves reserve slots for the 15-minute operation window if Bungie still reports them empty.

The individual `equip_build`, `set_build_sockets`, `verify_build`, and `save_loadout` tools are also available. Use them if an aspect must be equipped before Bungie exposes a fragment socket. Gear actions require gear permission, and Bungie generally requires the character to be in orbit, in a social space, or offline.

## Background collections

For armor, show the energy used, capacity and shortfall on each affected piece. Review free alternatives first. When a verified Armor 2.0 upgrade path exists, the player can upgrade in game and request another preview. Costs marked unknown cannot be quoted reliably. Armor 3.0 masterworking does not increase mod capacity. Screeb has no paid action. A blocked preview identifies affected builds and cannot be started.

An overwrite replaces all three presets using the planned subclass, even if an older client sends `appearance.preserve`. Use the separate customization tool for partial appearance edits. Explicit choices win. `releaseFirst` lists replacements that must be equipped before moving an Exotic to a different slot. Gear and socket origins explain what the queue retained or restored from the starting build.

Try “Prepare ten different Warlock builds with full armor mods. Preview them as one queue, show me the empty slots and wait for my approval.”

1. Use `preview_build_queue` with one character and one to ten selections in `builds`. Add up to ten more in `nextBuilds` for a single review. The returned `batches` lists the destinations in order. The planner reserves gear and slots across both groups, reuses installed mods and verifies each save before starting the next build. Include each selection's item IDs, ordered sockets and optional label, appearance or destination. Unspecified slots use distinct empty destinations. Occupied destinations require explicit per-slot overwrite permission. The preview includes automatic swaps on other characters in `sourceChanges`. Omit a conflicting worn Exotic to let Screeb choose a Legendary in `substitutions`. Two explicitly selected conflicting Exotics require a revised build. Omitted gear slots keep the original equipment. The preview accounts for mods that need restoring when sharing gear.
2. Review the builds and destinations with the player. Protect specific instances with `keepOnCharacter`. Equipping includes making room in full buckets. Report confirmed deposits afterward without a separate vault question. On approval call `control_build_queue` with the returned `batchId` and action `start`. Leave the character in a state where Bungie permits changes and avoid other gear edits. A per-player Durable Object runs the builds serially on alarms. Each save must be confirmed before the next build. The last kit stays equipped.
3. The first check for delayed changes is after two seconds. Repeated unchanged checks back off to eight seconds. Bungie throttles can extend the delay. The usual pause threshold is 90 seconds without progress. A demonstrably older replica or a recognized previous socket can extend this to 330 seconds. An accepted or uncertain write is checked by reading the game. A recoverable item refusal gets one targeted retry after checking the prerequisites. Changes to independent armor pieces can progress while earlier updates are pending. Use `get_build_queue` for status. While a collection runs, the default reply gives a short progress update. Set `full: true` to inspect each operation, timing, and attempted change. A shell timer is unnecessary. Each entry shows its destination, confirmed changes, wait reason and cumulative milliseconds by operation. Request timings may overlap. Execution time includes network calls and pacing. Backoff reports scheduled waits. The duration summary gives median and p95 milliseconds for finished slots. Use these measurements before estimating completion time.
4. Use the same batch ID with `pause`, `resume` or `cancel`. Stopping the chat does not cancel a queue. In-flight changes may finish. Cancellation does not revert changes. Check any blocked or uncertain step before resuming. A modified collection requires a new preview.

### Handling a decision

When the result includes `decision`, lead with `outcome.message` and ask `decision.question`. For example, “Saved slots 4 through 6. I paused at slot 7 because Bungie is showing older gear. I haven’t sent the save. Should I try again or leave it paused for now?” Keep technical details for follow-up. A dismissal, question or expression of frustration leaves the collection paused. Only cancel if the player clearly asks to abandon the remaining work. Pass the current `batchId` and `decision.revision` as `revision` on the control call.

- `resume` checks the approved work again and starts a new attempt.
- `skip` leaves the current slot alone and previews the remaining builds.
- `revise` recalculates moves. Supply a complete `replacement` selection to change the current build. The slot stays fixed.
- `cancel` stops the collection. Confirmed changes remain.

Collections previewed before 0.11.0 retain their earlier approval rules. If `decision.vaultApproval` is present, show the proposed items and what each makes room for. Ask whether to move them and continue. On explicit approval, pass `decision.vaultApproval` directly to `control_build_queue`. It resumes the same batch using that revision and those exact moves. An ordinary retry cannot approve additional moves. If the proposal is unavailable, use `revise` to check the remaining plan.

A new preview gets a different batch ID. Show every change and get approval again before starting it. A preview that reports `waiting` has no new approved batch. Respect `retryAfterMs` and repeat the preview. A pending snapshot needs verification before changing that build.

Inventory browsing and recommendations can share complete profile reads for five seconds. Approval previews, equipment checks, save verification and loot checkpoints always bypass this cache. Bungie timestamps can differ by component. Reading gear never advances a write deadline. A submitted or uncertain change protects the affected components across connections. Approval checks compare inventory with equipped items and wait on conflicting evidence. During execution, each collection keeps its latest profile timestamp across slots, retries and restarts. Older responses cannot authorize moves or a save. If inventory lags, alternate checks include item instance details to try a different Bungie response with the same freshness requirements. For a rejected response, `freshness.observed` shows its timestamp and `freshness.latest` gives the newer timestamp. The most recent non-regressing response is in `lastProfile`, while `check.observed` records the equipment accepted for verification. A stale response increments `staleReads`. Three consecutive profile request failures for the same components block the queue and report the cause. A duplicate subclass preset name is intentional when multiple builds share an element.

### Inventory space

An equip request includes making room automatically. Screeb uses free spaces first, then vaults at most one eligible item for each incoming item in a full bucket. It prefers unlocked gear outside saved builds. It can move locked or saved items when necessary, preserving locks and saved slots. It excludes equipped, explicitly protected, selected and upcoming gear. Full vaults or a lack of eligible items can still block a move.

The queue checks the group of moves against live inventory and available space. Each transfer uses the exact approved item instance, including when the player owns duplicate copies. Transfers run in order and wait for individual acknowledgements. One inventory check verifies the group before equipping. An uncertain transfer or rejection interrupts the group for reconciliation. A changed or unavailable candidate can require a new preview. The receipt’s `vaulted` array records confirmed deposits, including items later pulled back. Stopping the queue leaves those changes in place. Use `equip_gear` directly for items in the vault. The foreground build and saved loadout tools also handle space automatically. A standalone withdrawal via `transfer_gear` takes `makeRoom: true` when part of an equip request.

### Editing artifact perks

`compare_builds` includes matching free perks in `selection` for enabled sockets on the equipped artifact. Inspect `artifactMods` for the proposed perks and their effects, and `artifactStatus` for coverage. The planner fills empty sockets first and proposes changes to installed perks only for a clear weapon or element mismatch. Each swap lists the old perk in `replaces`. Pass `artifactMods: false` to opt out. The planner never resets the artifact or spends materials.

Look up the equipped artifact with `get_gear`, using the character ID, `location: "equipped"` and `slot: "artifact"`. Use `inspect_build_item` with that instance and the character ID. Supply a socket index to list available perks and descriptions. Choose enabled sockets and live insertable `artifact_perks` options only.

Use `set_build_sockets` to preview the item ID, socket index and perk hash. Apply approved changes with `preview: false`. To save perks as part of a build, include the artifact as the tenth item and add its changes to `sockets`. The queue checks the equipped artifact before saving. Later builds can restore earlier selections. An empty perk is usable only when offered by Bungie. Resetting the entire artifact, spending resources and unlocking unavailable perks are outside this workflow.

### Receiving the final result

Screeb implements the [MCP Tasks extension](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks) on the 2026-07-28 transport. Advertise `io.modelcontextprotocol/tasks` in the request's client capabilities. A successful start or resume of a running queue returns `resultType: "task"`. Keep the same grant and call `tasks/get` with that task ID at the returned interval. Mirror the ID in the `Mcp-Name` header. The final response reports saved slots, outstanding slots and counts of verified or unreported plugs. Surface it in chat. Clients advertising `elicitation.form` can receive `input_required` on a pause or block. Display the supplied form, send the response via `tasks/update`, and retrieve the receipt with `tasks/get`. The form offers “Leave paused” and either “Try again” or “Move and continue” for an exact vault proposal. When the receipt returns `requestedAction` of `approveVaultMoves`, use `decision.vaultApproval` to continue. A response records the player's preference only. Closing the form leaves the queue paused. Use `control_build_queue` with the current revision to act on it. A deferred answer leaves the collection stopped. Changed moves still require fresh approval.

For clients without form support, a stopped attempt can have transport status `completed` and a result whose queue status is `paused` or `blocked`. Read the result before claiming a save. A cancelled task has transport status `cancelled`. Resuming creates a new task ID. Cancelling an earlier attempt cannot cancel the new one. Use `tasks/cancel` to stop an active attempt.

For clients without tasks, start, resume and status calls wait up to 18 seconds for completion. Set `waitSeconds` from 0 to 20 to customize this. Zero returns immediately. While status is `running`, pass the returned `monitoring` arguments to `get_build_queue` until the job completes or stops. Report the final outcome. Asking for status cannot repeat a write. Clients that end the conversation before completion may need a manual status check.

One collection runs per account. Use the same connection for monitoring and control. Start within 15 minutes of previewing. Active jobs are limited to an hour from start. Paused or blocked collections can be resumed for up to 15 minutes within that hour. The worker encrypts the current MCP access token with the configured session key and validates it again on each alarm. A status or task check can replace the encrypted credential with a later-expiring one from the same verified write grant while the queue runs. Without a refreshed credential, expired access pauses execution. Resume with refreshed access from the same connection. No refresh token goes into the queue. A compact task result remains available for up to an hour from the original start, even when a new preview replaces the previous queue.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Website says signed in, but tools return 401 | Start OAuth from the assistant. Refresh the client token or reconnect if the grant expired. |
| Gear tools are missing | Reconnect with gear changes enabled and refresh the tool catalog. |
| The wrong character is selected | Specify a character ID from `get_characters`. For Cross Save, check the primary membership with `get_account`. |
| A save is still missing | Keep the same connection and operation ID. Check after the suggested delay. A stale profile alone cannot establish that a save failed. |
| Gear edits stop during an activity | Return to orbit and check what changed before continuing the approved plan. |

## Account access

Each MCP client gets its own grant and optional gear permissions. The Worker keeps Bungie refresh tokens in encrypted grant properties and sends only the upstream access token to its MCP tool handler. Loot refreshes update a private checkpoint even on connections without gear permissions. Clients can request `refresh: false` to leave it unchanged.

Sign in on the website and open [Manage Screeb data](https://emotional-support-screeb.stefbbq.workers.dev/account) to clear loot history or delete data and disconnect all assistants. The latter revokes Screeb grants and clears the current browser session. A per-account cutoff timestamp blocks older credentials for 31 days, covering the 30-day grant lifetime. Remove Screeb in your MCP clients and revoke the app under Authorized Applications on Bungie.net. Chats and Destiny loadouts remain with those services.

Use `get_loadouts` with `inspectSlot` to check the plugs Bungie reports for that one saved slot. Match them by item ID and hash. Missing plug data is unverified. Check the live equipped gear separately. A shared unlock does not enable a disabled fragment socket.

## Armor fashion

Use `fashion_loadout` with a character ID. Omit action to preview the equipped outfit. Add a goal such as "space cowboy" or subclass "Void" to suggest a look. Suggestions use curated pairings and English manifest names. Shaders can render differently by material.

- Search with `{"action":"options","characterId":"123","kind":"ornament","slot":"helmet","query":"Earp"}`. Follow nextOffset to browse further. Choices come from the live sockets and unlocks for the selected pieces.
- Use a shader hash across the outfit or specify individual overrides, for example `{"characterId":"123","shader":1335424935,"pieces":{"helmet":{"ornament":2014814167}}}`. These example hashes require compatible, unlocked cosmetics.
- To style a planned build pass its armorIds. Merge the ready preview's sockets into the build, including currently matching choices before the normal build preview. Keep other mods. Resolve any conflicts first.
- On request, save the current or proposed outfit with action save and a name. Saving stores all resolved cosmetic hashes by armor slot. No items move. Up to 50 names per account persist across connections until deleted. Overwrites require overwrite=true. List names with action list or remove one with action delete and name.
- To recall, preview with preset and characterId. To apply, repeat the same inputs with action apply and the returned approval value only after player approval. Requires gear access and currently equipped armor. Re-preview on changed gear or missing cosmetics. Inspect partial results before retrying. A saved outfit is independent of in-game loadout slots.
