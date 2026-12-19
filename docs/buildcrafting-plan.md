# Screeb inventory and loadout plan

Historical design notes. For current MCP names and request shapes see the [integration guide](mcp-client.md).

The goal is for a player to ask for a build, understand why it works, approve a specific set of changes and get a verified result. The hosted MCP should do the inventory search and track the operation for any client.

## 1. Make inventory answers trustworthy

Start in `src/application/execution/crafting.ts`, `src/domain/inventory/inventory.ts`, `src/infrastructure/bungie/bungie.ts` and `src/interfaces/mcp/tools.ts`. Today, `findBuildGear` slices groups before resolving some filters. Vault searches in `get_gear` also filter slots after paging. Every additional page fetches another profile. A client can see zero matches or a plausible shortlist long before the search is complete.

- Add a read-only account search backed by one inventory snapshot per query. Reuse the same search code for existing tools while preserving their current pagination contracts. Cover the vault and every character's carried and equipped items. Report Postmaster items separately. Check for missing character components before declaring coverage complete.
- Build a compact, versioned index from public Bungie definitions outside the request path. Look up many item hashes together. Keep player data separate. Use bounded live lookups for missing definitions and flag stale or unresolved data that could change the answer.
- Apply slot, rarity, element, ammo, type, name, location and optional Power filters before paging results. Keep individual copies, rolls and transfer restrictions distinct. Count unique definitions and instances separately. Never apply a default Power cutoff to ownership questions.
- Return the exact count when known, confirmed matches, locations checked, relevant unknowns, and separate flags for search completeness and whether more matching rows are available. A partial result gives a lower bound. Only a complete search can establish zero matches or an exhaustive list. Bind result cursors to the snapshot and filters.

**Acceptance test** — Use a synthetic account based on the conversation. Place three exotic heavies early and four after several irrelevant pages, with Black Talon at Power 10 in the vault. One MCP call for Void exotic heavies must find it. One for all exotic heavies must count seven distinct entries. Reorder inventory and duplicate one copy without changing those conclusions. Remove a relevant definition or character inventory and require an incomplete answer. These counts describe the fixture, not the player's current inventory.

## 2. Repair empty-slot saves independently

Ship this alongside inventory search. Both `save_loadout` and `apply_build` use `saveBuild` in `src/application/execution/crafting.ts`. The local replay forwarded the unrecognized name hash `2166136261` through both paths. This is the leading explanation for the rejection. A corrected live save remains unverified.

- Validate the name, icon and color against the current preset lists during preview and save. Preserve valid choices, replace invalid placeholders with valid defaults, and surface unavailable presets before changing gear. Use the character's returned slots. Resolve “first empty” to a specific slot and recheck occupancy immediately before saving.
- After a snapshot request, read back the selected slot and compare the expected saved items and any verifiable socket data. Report equipped and saved independently. On delayed visibility or timeout, reconcile the slot before considering another write. Never silently switch slots or overwrite.
- Return the failed stage, sanitized Bungie status and code, what succeeded, what remains unknown and a safe next step. Avoid guessing about outages.

**Acceptance test** — Give the Worker tests and reviewer sandbox realistic empty slots. Reject unknown presets in the mock. Test both save paths for slots 5 and 11, a slot filled after preview, an occupied slot with valid cosmetics, a delayed read and a timeout after a successful write. No duplicate snapshot or unapproved overwrite.

## 3. Recommend whole builds and explain them

- Add a read-only build comparison that takes the character, goal, activity if known, subclass and any gear to retain. Use the complete inventory search, narrow candidates on the server, then fetch instance perks and socket evidence in batches. Report which rolls were actually inspected. Qualify comparisons when information is incomplete.
- Check class, subclass prerequisites, unlocked abilities, exotic limits, available sockets and transfer constraints. Distinguish a blocked choice from one that becomes available after a prerequisite. Resolve missing effect descriptions through linked perk definitions where possible. Mark unsupported interactions unknown.
- Compare full sets using the player's goal, perk interactions, ability uptime, survivability, ammo coverage and activity requirements. Explain tradeoffs. Compare a ready-to-equip set with options requiring a transfer, a change on another character or an upgrade. A higher Power number alone cannot establish a better fit.
- Return a short play guide tied to the actual selected gear. Identify what starts the loop, what sustains it, how to recover and when to use the Super. After applying, base the guide on verified equipment. Distinguish current equipment from the last saved snapshot whenever the player makes follow-up changes.

**Acceptance test** — For a fun Voidwalker build, reject the Phoenix Protocol and Nova Warp pairing, explain the actual Nezarec's Sin trigger, and omit the unsupported Child of the Old Gods overshield claim. Compare distinct Positive Outlook copies and explain the impact of changing the exotic slot. A low-Power item stays visible even when another option is recommended.

## 4. Make approved changes resumable

- Preview exact item instances, source and destination characters, replacements, socket changes and save target. Bind a short-lived plan ID to the player, membership, character and exact changes. If “move it” could refer to two proposals, identify the intended change before writing. Replacing gear on another character must be included in the approved preview.
- Use the existing serialized player state in `src/infrastructure/cloudflare/player-state.ts` to record requested, acknowledged and verified steps. Recheck permissions and current state on resume. Invalidate changed plans, expire operation data and clear it on disconnect or deletion.
- Process ordered batches within the request budget. When Bungie reads lag, poll with bounded backoff and report progress. Resume using the operation ID. After repeated unchanged reads, stop with the exact pending step. Never blindly replay an acknowledged or uncertain write. A failed save can resume at verification without reapplying gear.

**Acceptance test** — Simulate four socket changes with stale reads after the first three. The first three must be sent once each. Verify recovery after an interruption, a duplicate request, a blocked socket, an expired plan and a change to the source character. No write may run under a different player or a revoked grant.

## Release checks

Keep existing MCP tools available. Update server instructions, tool descriptions, README, client skill and review cases together. Remove guidance to repeat an unchanged call indefinitely. Run the same fixtures through read-only and gear-enabled connections. Test cold and warm caches on a large synthetic vault. Track MCP calls, Bungie requests, latency, incomplete searches, repeated writes and confirmed saves without logging inventories or credentials.

Use the sandbox first. Then compare live read-only searches with an independently checked inventory. A live save test requires the player's approval for a specific empty slot. Read the slot back before declaring the fix verified.
