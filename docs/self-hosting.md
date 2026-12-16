# Run your own Screeb server

If you want to connect a bot to the existing service, follow the [MCP client guide](mcp-client.md). These steps are for developers changing the Worker or hosting a separate deployment.

## Run the tests locally

Install Node.js 22 or later and npm. From the repository root, run the following commands.

```sh
npm ci
npm run check
npm test
```

The tests build the Worker locally and exercise authentication, inventory searches, gear changes and loadout verification with simulated accounts and a stubbed Bungie API. They require no live player account.

| Start here | What it does |
| --- | --- |
| [src/index.ts](../src/index.ts) | Routes HTTP requests and manages OAuth grants. |
| [src/tools.ts](../src/tools.ts) | Defines the MCP tools, input schemas and permission checks. |
| [src/bungie.ts](../src/bungie.ts) | Calls Bungie’s API. |
| [src/player-state.ts](../src/player-state.ts) | Keeps each player’s operations and loot history separate. |
| [tests/review.test.mjs](../tests/review.test.mjs) | Exercises the whole tool catalog against a simulated account. |

## Configure a separate deployment

1. Sign in with `npx wrangler login`. You need Cloudflare Workers, KV and SQLite-backed Durable Objects.
2. Create a KV namespace with `npx wrangler kv namespace create OAUTH_KV`. Copy its ID into the `OAUTH_KV` binding in [wrangler.jsonc](../wrangler.jsonc). The checked-in ID belongs to the hosted Screeb deployment.
3. Choose your own Worker name and edit `MCP_RESOURCE` to match your full HTTPS endpoint, including `/mcp`. Keep the Durable Object binding and migration. Replace `screeb.example.com` below with your Worker hostname.
4. Register a **Confidential** OAuth client in the [Bungie application portal](https://www.bungie.net/en/Application). Use the same Bungie app for all three credentials. Keep it private during setup and leave Origin blank.

| Bungie setting | Example |
| --- | --- |
| Website | `https://screeb.example.com/` |
| Redirect URL | `https://screeb.example.com/auth/bungie/callback` |
| Permissions | Read Destiny 2 information and move or equip Destiny gear |

Bungie redirects to the Worker. Your MCP client registers its own callback with Screeb. See [Bungie OAuth](https://github.com/Bungie-net/api/wiki/OAuth-Documentation) and [Cloudflare MCP authorization](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/).

## Set secrets and deploy

Generate a random 32-byte session key on your machine. Keep it private along with the Bungie credentials.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Wrangler prompts for each secret. Use the generated value for `ONBOARDING_SESSION_KEY`.

```sh
npx wrangler secret put BUNGIE_API_KEY
npx wrangler secret put BUNGIE_CLIENT_ID
npx wrangler secret put BUNGIE_CLIENT_SECRET
npx wrangler secret put ONBOARDING_SESSION_KEY
npm run deploy
```

For local development, copy [.dev.vars.example](../.dev.vars.example) to `.dev.vars`, populate the local values and run `npm run dev`. Keep credentials out of Git. Live sign-in needs a Bungie redirect URL matching the environment exactly.

Check the deployed endpoint with the [first call example](../README.md#make-a-first-call), replacing the URL with your own. Confirm the character list with gear permission off before testing changes.

## Maintenance

The Worker bundles English gear, armor cost, quest and progression indexes generated from Bungie's public game manifest. Refresh them with `npm run catalog` using `BUNGIE_API_KEY` or the ignored local key file when Bungie publishes a new manifest. Check in the regenerated files and redeploy. Searches flag a version mismatch as incomplete. No player data goes into the catalog.

Run `npm run wishlist` to rebuild the bundled community roll index from the pinned [Voltron revision](../scripts/indexes.mjs). Review the upstream license and update [LICENSE-VOLTRON](../LICENSE-VOLTRON) when changing revisions. Only numeric combinations and mode tags enter the index. No external wishlist service is called at runtime.

[Directory setup](../apps/listings.md) covers the optional reviewer simulation and plugin packages. The supplied package metadata points to the hosted Screeb service. Update the URLs, artwork and publisher information for a separate service before packaging it.
