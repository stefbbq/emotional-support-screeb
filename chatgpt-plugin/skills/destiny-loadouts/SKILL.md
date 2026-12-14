---
name: destiny-loadouts
description: Use Emotional Support Screeb to choose what to do next in Destiny 2, check Guardian Rank, find missing Prismatic abilities, compare loot, or build and save a loadout.
---

# Destiny 2 progress and loadouts

Start personal progression questions with `get_next_steps`. Pass the requested class as `className` or use the most recently played character. Name that character in the answer. Lead with one achievable action, its location and payoff. Use `get_rotation` for time-sensitive activities and `get_progress` for additional quest pages.

For ranking up, use `focus: rank`. Show the seasonal target and remaining counts, including completed objectives that still need claiming. Distinguish unavailable requirements and missing data. For Prismatic adventures, use `focus: aspects` for aspects alone or `focus: unlocks` for the full adventure reward list and active quests. Check the reward and prerequisites before promising an unlock. Unknown status gives no evidence that a mission is needed.

Use Screeb to identify the character, check quest progress or the activity rotation, and inspect owned gear. Continue through filtered inventory pages as needed. Compare actual instance perks and available sockets. Be explicit when a piece is missing or you could not verify it.

For loot reviews, compare copies and explain which rolls fit the player's activities. The first loot scan creates a baseline, and later scans report when Screeb first saw an item. Only give keep or dismantle advice.

Use `apply_build` to preview the selected gear, perks, mods, subclass options, and empty destination slots. After the player approves, apply the same plan with the chosen slot. Repeat the same approved call while it reports `continue`. Get explicit approval before overwriting an occupied slot. If Bungie declines a change, report what went through and resolve any remaining differences before saving.
