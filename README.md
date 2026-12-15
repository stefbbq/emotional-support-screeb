# Emotional Support Screeb

A remotely hosted Destiny 2 MCP server on Cloudflare Workers. It gives your assistant the account context to recommend what to play next and help with in-game builds.

## Connect

Start at [Emotional Support Screeb](https://emotional-support-screeb.stefbbq.workers.dev/). Sign in with Bungie to land on the setup page. Add its URL as a **Streamable HTTP** MCP server and select **OAuth** if your client asks. Your MCP client will ask you to approve its own connection.

For clients that launch a local stdio command, the setup page provides an [mcp-remote](https://github.com/punkpeye/mcp-remote) bridge configuration. It uses the same hosted URL and Bungie approval.

Use `https://emotional-support-screeb.stefbbq.workers.dev/mcp` as the server URL.

Approve the client, choose whether it can change gear, and sign in to Bungie. A read-only connection exposes quest progress, activity rotations, characters, inventory and in-game loadouts. A gear-enabled connection can transfer items through the vault, equip gear or an existing loadout, and snapshot equipped gear to a slot. Saving to an occupied slot requires an explicit overwrite. Bungie restricts some gear actions when a character is in an activity.

Try “What should I do next on my Hunter?”, “Do I have any Void exotic heavies?” or “Recommend three builds using gear I own and show me a free loadout slot.”

## Picking a next step

Ask “What should I do next?”, “What’s left for my next Guardian Rank?” or “Which adventures unlock my Warlock’s missing Prismatic aspects?” The read-only `get_next_steps` tool accepts a class name or character ID and defaults to the most recently played character. Use `overview`, `rank`, `unlocks` or `aspects` as the focus.

The planner checks the seasonal rank and Bungie’s live rank objectives, including claims. It highlights active quests and matches [the six Pale Heart adventures](https://www.reddit.com/r/DestinyTheGame/comments/1ekf4b9/) to class-specific Prismatic rewards. It checks Bungie’s explicit unlock rules. The in-game flag shows current mission availability. Quest recommendations sample up to 12 steps and show up to six. Use `get_progress` for additional pages.

## Build crafting and loot review

Use `search_inventory` for account-wide counts and ownership. It filters before paging, includes the Postmaster with a separate subtotal, and counts distinct definitions and copies. Leave minimum Power unset to include low-Power gear. If `complete` is false the counts are lower bounds. Use `nextCursor` with unchanged filters to see more matching copies. A changed result set requires restarting the query. Use `get_build_inventory` for compatible duplicates and stats and `inspect_build_item` for alternate perks, mods and subclass sockets.

Use `compare_builds` with a character, goal, optional activity, subclass name or element and any instance IDs to retain. Screeb compares owned kits using installed traits, ability effects, ammo coverage, Power and availability. Ranking is heuristic. It includes a Voidwalker ability preference and checks several exotic prerequisites. Other subclasses generally keep their existing abilities. Review alternate rolls, mods, activity restrictions and unverified effects before committing. Use `equippedOnly: true` to explain the current kit after changes.

Preview a selection with `apply_build`, passing a specific slot or `firstEmpty: true` if saving. Identify any required replacements on another character explicitly. A replacement must already be carried on that character. Review the exact preview with the player. Once approved send just `characterId`, the same membership, `planId` and `preview: false`. Resume a `continue` with the same ID. Stop on `blocked` and check the reason. Plans and write progress expire after 15 minutes. A changed plan needs a fresh preview. An uncertain save must be reconciled against the same slot before attempting another. A later equip does not update a saved slot automatically.

For variety, try “Give me three unusual Void builds with different exotics. Skip ones in my saved loadouts, plan my armor mods and show me how each plays.” Use `excludeSaved: true` to skip identified saved exotic armor and `avoidExotics` to omit previous suggestions. Request up to five options per comparison. The planner budgets standard armor mods using reported energy, unlocked sockets and the build goal. It leaves unverified and special sockets alone. Set `armorMods: false` to keep current mods. The preview shows removals, replacements and energy changes. Each build needs a current preview before approval.

New saves choose an available name, matching color and icon where possible. Supply `appearance` to choose specific presets. Use `get_loadout_presets` for valid labels and `customize_loadout` to change an existing slot without replacing its items. For a direct snapshot of a named build, include `expectedSubclass` and the expected items and sockets. Without those expectations the snapshot only checks that the current equipment is stable.

The save outcome is `confirmed` after matching readback, `accepted` when Bungie acknowledged the write but the profile has not confirmed it, `pending` when the write response is uncertain, or `failed` on rejection or failed checks. For accepted or pending changes use `verify_loadout` with the returned operation ID and the same connection. This sends no write. Recent saves reserve slots for the 15-minute operation window if Bungie still reports them empty.

## Background collections

Try “Prepare ten different Warlock builds with full armor mods. Preview them as one queue, show me the empty slots and wait for my approval.”

1. Collect one to ten selections for one character. Use `preview_build_queue` with the character and `builds` array. Include each selection's item IDs, ordered sockets and optional label, appearance or destination. Unspecified slots use distinct empty destinations. Occupied destinations require explicit per-slot overwrite permission. Items equipped on other characters need a separate approved swap before queueing. Omitted gear slots keep the original equipment. The preview accounts for mods that need restoring when sharing gear.
2. Show the full preview. On approval call `control_build_queue` with the returned `batchId` and action `start`. Leave the character in a state where Bungie permits changes and avoid other gear edits. A per-player Durable Object runs the builds serially on alarms. Each save must be confirmed before the next build. The last kit stays equipped.
3. Use `get_build_queue` for status. Each entry shows its destination, confirmed changes, wait reason and cumulative milliseconds by operation. Request timings may overlap. Execution time includes network calls and pacing. Backoff reports scheduled waits. Use these measurements before estimating completion time.
4. Use the same batch ID with `pause`, `resume` or `cancel`. Stopping the chat does not cancel a queue. In-flight changes may finish. Cancellation does not revert changes. Check any blocked or uncertain step before resuming. A modified collection requires a new preview.

One collection runs per account. Use the same connection for monitoring and control. Start within 15 minutes of previewing. Active jobs are limited to an hour from start. Paused or blocked collections can be resumed for up to 15 minutes within that hour. The worker encrypts the current MCP access token with the configured session key and validates it again on each alarm. Expired access pauses execution. Resume with refreshed access from the same connection. No refresh token goes into the queue.

The Worker bundles a compact English index and armor energy costs generated from Bungie's public game manifest. Refresh both with `npm run catalog` using `BUNGIE_API_KEY` or the ignored local key file when Bungie publishes a new manifest. Check in the regenerated files and redeploy. Searches flag a version mismatch as incomplete. No player data goes into the catalog.

The individual `equip_build`, `set_build_sockets`, `verify_build`, and `save_loadout` tools are also available. Use them if an aspect must be equipped before Bungie exposes a fragment socket. Gear actions require gear permission, and Bungie generally requires the character to be in orbit, in a social space, or offline.

To review a drop, ask about a specific item instance or ask `get_recent_loot` for current Postmaster gear and instances first seen since your last inventory check. The first refresh sets a baseline for future comparisons. Loot checkpoints store instance IDs for up to seven days. Bungie does not provide a drop timestamp for these items.

The socket resolver adapts the approach used by [Destiny Zen](https://github.com/better-devils/destiny-zen). [Upstream license](LICENSE-DESTINY-ZEN)

## ChatGPT plugin

The draft in `chatgpt-plugin/` packages the existing hosted MCP for ChatGPT. To try the connection directly, open [ChatGPT Plugins](https://chatgpt.com/plugins), choose **Add custom MCP server**, and enter the Screeb server URL from above. Connect with Bungie, then select the plugin in a new chat. Access to custom connectors depends on your ChatGPT workspace permissions. [OpenAI’s connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt)

To package the directory draft on Windows, macOS, or Linux, archive the contents with `plugin.json` and `mcp.json` at the ZIP root. On Windows PowerShell:

```powershell
New-Item -ItemType Directory -Path dist -Force | Out-Null
Compress-Archive -Path ./chatgpt-plugin/* -DestinationPath ./dist/emotional-support-screeb-chatgpt.zip -Force
```

Upload the ZIP in the [OpenAI Plugins dashboard](https://platform.openai.com/plugins). Complete the domain challenge and test the included cases using a dedicated Bungie review account. Enter reviewer sign-in details in the dashboard and add a link to the walkthrough recording there. [OpenAI’s submission guide](https://developers.openai.com/plugins/deploy/submission)

See [directory setup](apps/listings.md) for Claude and Gemini, verification settings, and shared listing details.

## Bungie app

Register a **Confidential** OAuth client in the [Bungie application portal](https://www.bungie.net/en/Application). Keep its status **Private** during setup and leave Origin blank.

| Field | Value |
| --- | --- |
| Website | `https://emotional-support-screeb.stefbbq.workers.dev` |
| Redirect URL | `https://emotional-support-screeb.stefbbq.workers.dev/auth/bungie/callback` |
| Scopes | Read Destiny 2 information and move or equip Destiny gear |

Keep the Bungie key, OAuth client ID and OAuth client secret together from the same Bungie app. The Confidential client provides refresh tokens for durable sign-in. [Bungie OAuth documentation](https://github.com/Bungie-net/api/wiki/OAuth-Documentation)

## Deploy

Requires Node 22 or later, a Cloudflare account with Workers, KV and SQLite-backed Durable Objects, and the Bungie app above. The checked-in `wrangler.jsonc` targets Stefan’s Worker and its OAuth KV namespace. For another account, change the Worker name or hostname as appropriate, set `MCP_RESOURCE` to the new `/mcp` URL, bind a separate KV namespace as `OAUTH_KV`, and update Bungie’s redirect URL. Wrangler applies the per-player Durable Object migration. [Cloudflare’s Workers authorization docs](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/)

```sh
npm ci
npm run check
npm test
npx wrangler login
npx wrangler secret put BUNGIE_API_KEY
npx wrangler secret put BUNGIE_CLIENT_ID
npx wrangler secret put BUNGIE_CLIENT_SECRET
npx wrangler secret put ONBOARDING_SESSION_KEY
npm run deploy
```

Cloudflare prompts for each secret. Generate `ONBOARDING_SESSION_KEY` with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` and keep it with Worker Secrets. For local development, copy `.dev.vars.example` to `.dev.vars` and run `npm run dev`. Live Bungie OAuth needs an app with a redirect URL matching the environment exactly. The test suite exercises website sign-in, OAuth and MCP against a stubbed Bungie API in the local Workers runtime.

## Account access

Each MCP client gets its own grant and optional gear permissions. The Worker keeps Bungie refresh tokens in encrypted grant properties and sends only the upstream access token to its MCP tool handler. Loot refreshes update a private checkpoint even on connections without gear permissions. Clients can request `refresh: false` to leave it unchanged.

Sign in on the website and open [Manage Screeb data](https://emotional-support-screeb.stefbbq.workers.dev/account) to clear loot history or delete data and disconnect all assistants. The latter revokes Screeb grants and clears the current browser session. A per-account cutoff timestamp blocks older credentials for 31 days, covering the 30-day grant lifetime. Remove Screeb in your MCP clients and revoke the app under Authorized Applications on Bungie.net. Chats and Destiny loadouts remain with those services.

Emotional Support Screeb is an independent project and is unaffiliated with Bungie.
