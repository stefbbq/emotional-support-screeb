# Emotional Support Screeb

A remotely hosted Destiny 2 MCP server on Cloudflare Workers. It gives your assistant the account context to recommend what to play next and help with in-game builds.

## Connect

Start at [Emotional Support Screeb](https://emotional-support-screeb.stefbbq.workers.dev/). Sign in with Bungie to land on the setup page. Add its URL as a **Streamable HTTP** MCP server and select **OAuth** if your client asks. Your MCP client will ask you to approve its own connection.

For clients that launch a local stdio command, the setup page provides an [mcp-remote](https://github.com/punkpeye/mcp-remote) bridge configuration. It uses the same hosted URL and Bungie approval.

For example, with Codex CLI:

```sh
codex mcp add screeb --url https://emotional-support-screeb.stefbbq.workers.dev/mcp
codex mcp login screeb
```

Approve the client, choose whether it can change gear, and sign in to Bungie. A read-only connection exposes quest progress, activity rotations, characters, inventory and in-game loadouts. A gear-enabled connection can transfer items through the vault, equip gear or an existing loadout, and snapshot equipped gear to a slot. Saving to an occupied slot requires an explicit overwrite. Bungie restricts some gear actions when a character is in an activity.

Try “What should I do next on my Hunter?” or “Recommend a build using gear I own, then show me a free loadout slot.” If your inventory query returns a `nextOffset`, use it to continue paging. A filtered vault page can be empty while later pages still contain matches.

## Bungie app

Register a **Confidential** OAuth client in the [Bungie application portal](https://www.bungie.net/en/Application). Keep its status **Private** during setup and leave Origin blank.

| Field | Value |
| --- | --- |
| Website | `https://emotional-support-screeb.stefbbq.workers.dev` |
| Redirect URL | `https://emotional-support-screeb.stefbbq.workers.dev/auth/bungie/callback` |
| Scopes | Read Destiny 2 information and move or equip Destiny gear |

Keep the Bungie key, OAuth client ID and OAuth client secret together from the same Bungie app. The Confidential client provides refresh tokens for durable sign-in. [Bungie OAuth documentation](https://github.com/Bungie-net/api/wiki/OAuth-Documentation)

## Deploy

Requires Node 22 or later, a Cloudflare account with Workers and KV, and the Bungie app above. The checked-in `wrangler.jsonc` targets Stefan’s Worker and its OAuth KV namespace. For another account, change the Worker name or hostname as appropriate, set `MCP_RESOURCE` to the new `/mcp` URL, bind a separate KV namespace as `OAUTH_KV`, and update Bungie’s redirect URL. See [Cloudflare’s Workers authorization docs](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/).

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

Each MCP client gets its own grant and optional gear permissions. The Worker keeps Bungie refresh tokens in encrypted grant properties and sends only the upstream access token to its MCP tool handler. To disconnect, remove the server in the MCP client and revoke the Bungie app under your linked account’s authorized applications.

Emotional Support Screeb is an independent project and is unaffiliated with Bungie.
