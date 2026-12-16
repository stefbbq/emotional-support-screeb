---
name: destiny-loadouts
description: Use Emotional Support Screeb to choose what to do next in Destiny 2, check Guardian Rank, find missing Prismatic abilities, compare loot, or build and save a loadout.
---

# Destiny 2 progress and loadouts

Start personal progression questions with `get_next_steps`. Pass the requested class as `className` or use the most recently played character. Name that character in the answer. Lead with one achievable action, its location and payoff. Use `get_rotation` for time-sensitive activities and `get_progress` for additional quest pages.

For ranking up, use `focus: rank`. Show the seasonal target and remaining counts, including completed objectives that still need claiming. Distinguish unavailable requirements and missing data. For Prismatic adventures, use `focus: aspects` for aspects alone or `focus: unlocks` for the full adventure reward list and active quests. Check the reward and prerequisites before promising an unlock. Unknown status gives no evidence that a mission is needed.

Use `get_weekly_opportunities` before reset and `get_quest_path` for ordered steps. Separate possible activity overlaps from guaranteed credit. Use `get_triumph_progress` for titles, triumphs and seasonal challenges. Query the closest title by name for its requirements. Use `get_collection_progress` for unlocks, catalysts and patterns. Report hidden, unavailable and unknown data separately. Never conclude a player has finished a category when the index is empty.

Use `evaluate_loot` for a specific drop or duplicate comparison. Check locked and saved copies, selectable perks and community recommendations for the requested mode. Missing wishlist coverage says nothing about a roll’s quality. Use `audit_loadouts` for saved gear problems. Shared items alone do not mean two builds are identical.

Use `optimize_armor` for armor targets or pass `statGoals` to `compare_builds` for a complete build with those targets. Explain the returned gaps, retained gear, energy and set bonuses. Stat optimization preserves non-stat mods. A truncated search may miss a better set.

Use `search_inventory` for ownership, including the vault, all characters and Postmaster. For Void exotic heavies use slot power, rarity Exotic and element Void. Omit minimum Power unless requested. Counts cover all filtered results. More matching rows can be fetched with the same filters and nextCursor. If complete is false, state the lower bound and uncertainty. Never infer absence from a partial scan.

Use `compare_builds` for options with the requested class, activity, goal and retained items. For variety, use excludeSaved and avoidExotics to skip previous exotic armor. Include proposed armor changes and energy costs in the preview. Keep the returned socket selection intact. Use armorMods=false if the player wants unchanged mods. Check alternate rolls and unresolved options with `inspect_build_item`. Explain tradeoffs and upgrades. Ground the gameplay loop in the returned effects and identify missing evidence. Use equippedOnly for an explanation of live gear.

For Crucible, pass PvP in the goal or activity. Report the exact returned gear types and trait activation conditions. Check the selected subclass, required ability and mod changes. Rankings apply to the tested subclass and goal. Never infer that the shortlist contains all owned gear or label general effects as verified PvP values.

If the player uses four columns with Solar, Arc, Void, Stasis and Strand rows, use `get_loadouts` with `layout: "elementRows"`. Check the actual slot and reservations. Column four is the PvP or alternate position. The position and name alone cannot establish the saved subclass. Do not silently substitute another slot.

For a save with multiple mods, prefer the background queue even for one build. Pass one to ten complete selections including mods to `preview_build_queue` for one character. Use multiple comparisons if needed. Omit slots for distinct empty destinations. Show all builds, transfers, mod swaps, slots and any overwrites. Explain that execution continues after leaving chat and that the last build stays equipped. Wait for approval of the collection and explicit approval of any overwrites. Start once with `control_build_queue` and the batch ID. Never send individual writes while it runs. Use `get_build_queue` for progress and actual timings. The server checks delayed updates automatically. Never run shell sleeps or send repeated writes to advance the job. Do not extrapolate hours from the time between chat messages. Pause, resume or cancel through the same connection. Explain any interrupted step before resuming. Cancellation preserves previous changes.

For loot reviews, compare copies and explain which rolls fit the player's activities. The first loot scan creates a baseline, and later scans report when Screeb first saw an item. Only give keep or dismantle advice.

For foreground changes or explicit source replacements, use `apply_build` to preview the selection and chosen slot, or firstEmpty for the first available slot. Name the exact copies, replacements and characters. Clarify ambiguous swaps. Get explicit approval for overwrites and changes on another character. After approval send only the same character and membership, planId and preview=false. Resume continue with the same ID, respecting retryAfterMs. A waitingForReadback response means the server is waiting for prior changes. Stop on blocked and check the reason. Confirm equipped and saved separately from verification and slot readback. Recheck uncertain writes before taking any further action. Later gear swaps leave the saved snapshot unchanged.

For a direct save of a named build pass expectedSubclass and expected gear and sockets. Accepted means Bungie acknowledged the request. Pending means the write response is uncertain. Use `verify_loadout` with the operation ID after the suggested delay. Never repeat the write or infer login state from stale reads. Skip reserved slots. Preview each subsequent build against the updated character. Use `get_loadout_presets` and `customize_loadout` to change labels, colors and icons independently of gear.
