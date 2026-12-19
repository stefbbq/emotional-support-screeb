---
name: destiny-loadouts
description: Use Emotional Support Screeb to choose what to do next in Destiny 2, check Guardian Rank, find missing Prismatic abilities, compare loot, or build and save a loadout.
---

# Destiny 2 progress and loadouts

Use the available tools directly. For an unfamiliar task, search by intent with `screeb_discover`. Its examples are fictional. Never use an example as a real item ID or approval.

## Progress and gear

Ask `progress_guide` for the requested class or most recently played character. Start with one achievable step, where to go and why. Check the character's remaining counts, weekly opportunities, quests, titles and catalysts as needed. A Collection unlock is distinct from an owned copy.

Use `guardian_inspect` for character IDs, saved slots or equipped gear. Use `inventory_search` across locations before drawing conclusions about ownership. Check all matching copies and incomplete coverage. Use detail `rolls` or `sockets` to check effects. The Postmaster can hold items that are unavailable for equipping. Record a new comparison point only on request with `loot_checkpoint`.

## Build and save

- For a finished kit, pass exact instance IDs and socket choices straight to `build_preview`. For advice, use `build_design`. Validate keeps the submitted kit, fill completes it and optimize protects explicit requirements. Show gaps and explain the gameplay loop.
- Use the proposal ID for a fresh queued preview or supply the full builds. Include every requested fragment, artifact choice, perk, mod and cosmetic. If a required option fails, pause before saving. Present in-game upgrades without spending resources.
- For a four-column grid the rows are Solar, Arc, Void, Stasis and Strand. Column four favors PvP. Slot 20 is Strand PvP. Send two groups of up to ten in one preview. Show the destinations, substitutions and any overwrites.
- Get approval before changes, including explicit overwrite approval. Equipping includes routine vault moves and compatible replacements on other characters. Report the moves afterward.
- Start `build_execute` with the exact ID and approval. Monitor `operation_status` or native tasks. Never submit another save because readback is slow. Report confirmed slots and unverified details separately. Describe a pause in plain language. Offer retry or leaving the run paused. Use `operation_update` with the current revision only after the player chooses. Dismissal never cancels. Review changed work again.
- Use `loadout_save` only to snapshot the current kit, `loadout_equip` to recall it, and `loadout_style` to rename or recolor. Use `gear_move` for individual items and `gear_configure` for specific sockets or a previewed outfit. Use `preferences_update` only when asked to remember or remove preferences or named outfits.
