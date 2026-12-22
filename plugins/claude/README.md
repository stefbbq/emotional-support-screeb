# D2 MCP: Emotional Support Screeb by stefbbq

Ask Claude what to play next in Destiny 2. Screeb checks your characters, quests, Guardian Rank and vault, then helps you pick an activity or put together a build with gear you own.

## Get started

Connect Screeb in Claude and sign in with Bungie. Leave gear changes unchecked for recommendations only. If you already have Screeb connected, use that connection. You can skip signing in on the Screeb website.

- “Which adventures unlock my Warlock’s remaining Prismatic aspects?”
- “What’s left for my next Guardian Rank?”
- “Which title am I closest to, and what’s left to claim?”
- “Compare my duplicates with community picks and flag anything used in a saved build.”
- “Compare two Void builds from my vault. Show me the mods, transfers and empty slots before changing anything.”

With optional gear access, Claude can move gear, equip items, change mods and abilities, and save loadouts. Review the character and destination before approving. An approved batch can continue after you close the chat. Ask Claude to pause or cancel it through the same connection. Completed changes remain in place.

## Data and permissions

The plugin includes a skill and one remote connection. It runs no local scripts. Claude sends tool inputs such as character IDs, gear selections and loadout slots to [Screeb](https://emotional-support-screeb.stefbbq.workers.dev/), hosted on Cloudflare. Screeb calls Bungie’s API and returns relevant game data and results to Claude. Screeb stores encrypted Bungie credentials, temporary build progress and, when you check recent loot, a private inventory history. You can clear history or disconnect from the website.

[Privacy](https://emotional-support-screeb.stefbbq.workers.dev/privacy) · [Terms](https://emotional-support-screeb.stefbbq.workers.dev/terms) · [Support](https://emotional-support-screeb.stefbbq.workers.dev/support)

An independent companion by stefbbq. Bungie does not sponsor or operate Screeb.
