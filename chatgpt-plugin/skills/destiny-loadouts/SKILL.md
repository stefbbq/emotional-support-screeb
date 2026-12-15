---
name: destiny-loadouts
description: Use Emotional Support Screeb to choose what to do next in Destiny 2, check Guardian Rank, find missing Prismatic abilities, compare loot, or build and save a loadout.
---

# Destiny 2 progress and loadouts

Start personal progression questions with `get_next_steps`. Pass the requested class as `className` or use the most recently played character. Name that character in the answer. Lead with one achievable action, its location and payoff. Use `get_rotation` for time-sensitive activities and `get_progress` for additional quest pages.

For ranking up, use `focus: rank`. Show the seasonal target and remaining counts, including completed objectives that still need claiming. Distinguish unavailable requirements and missing data. For Prismatic adventures, use `focus: aspects` for aspects alone or `focus: unlocks` for the full adventure reward list and active quests. Check the reward and prerequisites before promising an unlock. Unknown status gives no evidence that a mission is needed.

Use `search_inventory` for ownership, including the vault, all characters and Postmaster. For Void exotic heavies use slot power, rarity Exotic and element Void. Omit minimum Power unless requested. Counts cover all filtered results. More matching rows can be fetched with the same filters and nextCursor. If complete is false, state the lower bound and uncertainty. Never infer absence from a partial scan.

Use `compare_builds` for options with the requested class, activity, goal and retained items. For variety, use excludeSaved and avoidExotics to skip previous exotic armor. Include proposed armor changes and energy costs in the preview. Keep the returned socket selection intact. Use armorMods=false if the player wants unchanged mods. Check alternate rolls and unresolved options with `inspect_build_item`. Explain tradeoffs and upgrades. Ground the gameplay loop in the returned effects and identify missing evidence. Use equippedOnly for an explanation of live gear.

For multiple loadouts, pass up to ten complete selections including mods to `preview_build_queue` for one character. Use multiple comparisons if needed. Omit slots for distinct empty destinations. Show all builds, transfers, mod swaps, slots and any overwrites. Explain that execution continues after leaving chat and that the last build stays equipped. Wait for approval of the collection and explicit approval of any overwrites. Start once with `control_build_queue` and the batch ID. Never send individual writes while it runs. Use `get_build_queue` for progress and actual timings. Do not extrapolate hours from the time between chat messages. Pause, resume or cancel through the same connection. Explain any interrupted step before resuming. Cancellation preserves previous changes.

For loot reviews, compare copies and explain which rolls fit the player's activities. The first loot scan creates a baseline, and later scans report when Screeb first saw an item. Only give keep or dismantle advice.

Use `apply_build` to preview the selection and chosen slot, or firstEmpty for the first available slot. Name the exact copies, replacements and characters. Clarify ambiguous swaps. Get explicit approval for overwrites and changes on another character. After approval send only the same character and membership, planId and preview=false. Resume continue with the same ID. Stop on blocked or stalled progress. Confirm equipped and saved separately from verification and slot readback. Recheck uncertain writes before taking any further action. Later gear swaps leave the saved snapshot unchanged.

For a direct save of a named build pass expectedSubclass and expected gear and sockets. Accepted means Bungie acknowledged the request. Pending means the write response is uncertain. Use `verify_loadout` with the operation ID after the suggested delay. Never repeat the write or infer login state from stale reads. Skip reserved slots. Preview each subsequent build against the updated character. Use `get_loadout_presets` and `customize_loadout` to change labels, colors and icons independently of gear.
