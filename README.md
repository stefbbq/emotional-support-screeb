# Emotional Support Screeb

A remotely hosted Destiny 2 MCP server on Cloudflare Workers. It gives your assistant the account context to recommend what to play next and help with in-game builds.

## Connect

Start at [Emotional Support Screeb](https://emotional-support-screeb.stefbbq.workers.dev/). Sign in with Bungie to land on the setup page. Add its URL as a **Streamable HTTP** MCP server and select **OAuth** if your client asks. Your MCP client will ask you to approve its own connection.

For clients that launch a local stdio command, the setup page provides an [mcp-remote](https://github.com/punkpeye/mcp-remote) bridge configuration. It uses the same hosted URL and Bungie approval.

Use `https://emotional-support-screeb.stefbbq.workers.dev/mcp` as the server URL.

Approve the client, choose whether it can change gear, and sign in to Bungie. A read-only connection exposes quest progress, activity rotations, characters, inventory and in-game loadouts. A gear-enabled connection can transfer items through the vault, equip gear or an existing loadout, and snapshot equipped gear to a slot. Saving to an occupied slot requires an explicit overwrite. Bungie restricts some gear actions when a character is in an activity.

Try “What should I do next on my Hunter?” or “Recommend a build using gear I own, then show me a free loadout slot.” If your inventory query returns a `nextOffset`, use it to continue paging. A filtered vault page can be empty while later pages still contain matches.

## Picking a next step

Ask “What should I do next?”, “What’s left for my next Guardian Rank?” or “Which adventures unlock my Warlock’s missing Prismatic aspects?” The read-only `get_next_steps` tool accepts a class name or character ID and defaults to the most recently played character. Use `overview`, `rank`, `unlocks` or `aspects` as the focus.

The planner checks the seasonal rank and Bungie’s live rank objectives, including claims. It highlights active quests and matches [the six Pale Heart adventures](https://www.reddit.com/r/DestinyTheGame/comments/1ekf4b9/) to class-specific Prismatic rewards. It checks Bungie’s explicit unlock rules. The in-game flag shows current mission availability. Quest recommendations sample up to 12 steps and show up to six. Use `get_progress` for additional pages.

## Build crafting and loot review

Ask your client what to use for an activity. `get_build_inventory` lists owned candidates and copies across the account. A client can look up known item hashes directly or set a minimum Power to narrow the search. `inspect_build_item` shows actual weapon rolls, armor stats, and available mod or subclass sockets.

Use `apply_build` to preview the whole plan, including transfers, socket choices, and empty slots. After the player approves, call it with `preview: false` and the chosen slot. Repeat the same approved call while it returns `continue`. Screeb checks live gear each time and skips finished changes, so an interrupted call can be resumed. It saves only after it verifies the equipped gear and active sockets. A `blocked` result reports the step that needs attention.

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
