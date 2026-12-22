# Screeb directory setup

Use the hosted Worker for every listing. Each connection starts from the assistant and asks the player for permission to access their own Bungie account. The website sign-in is optional.

| Field | Value |
| --- | --- |
| Claude connector | D2 MCP: Emotional Support Screeb |
| Claude plugin | D2 MCP: Emotional Support Screeb by stefbbq |
| OpenAI display name | Destiny 2 MCP: Support Screeb |
| Publisher | stefbbq |
| Directory icon | `dist/plugins/screeb-512.png` |
| Hosted SVG | https://emotional-support-screeb.stefbbq.workers.dev/assets/screeb.svg |
| Hosted PNG | https://emotional-support-screeb.stefbbq.workers.dev/favicon.png |
| Website | https://emotional-support-screeb.stefbbq.workers.dev/ |
| MCP server | https://emotional-support-screeb.stefbbq.workers.dev/mcp |
| Support | https://emotional-support-screeb.stefbbq.workers.dev/support |
| Privacy | https://emotional-support-screeb.stefbbq.workers.dev/privacy |
| Terms | https://emotional-support-screeb.stefbbq.workers.dev/terms |
| Transport | Streamable HTTP |
| Authentication | User-delegated OAuth authorization code with PKCE and dynamic client registration |
| Scope | `destiny.read`. Gear changes require the player to grant `destiny.write` on the consent screen. |

Run `npm run package:plugins` to build both plugin ZIPs and the Google icon in `dist/plugins/`. Both packages inherit the server version from the root `package.json` and use the transparent 512-pixel icon from `public/favicon.png`. In [plugins/](../plugins/), `chatgpt/` holds the manifest template and server configuration, `claude/` the README, and `shared/` the skill both packages ship. Use the generated bundles when submitting. Keep the plugin ID and MCP URL stable across releases.

## Claude

Use the [shared Claude and Claude Code portal](https://claude.ai/directory/manage) to check for existing submissions first. Under the same owner, select the existing Screeb connection for the MCP connector and use the plugin bundle path for the skill. Pair the two using the identical MCP URL. See [Anthropic’s submission guidance](https://claude.com/docs/directory/publish).

The standalone plugin source is [stefbbq/screeb-claude](https://github.com/stefbbq/screeb-claude). For each release, rebuild the ZIP, extract it into a clean folder and copy only its manifest, README, icon and skill to the plugin checkout. Review the diff and version before pushing. Validate the repository root on the tracked branch. The plugin repository can stay private for review and needs to be public before publication. Keep the Worker repository separate.

## ChatGPT

Upload `emotional-support-screeb-chatgpt.zip` in [Plugins](https://platform.openai.com/plugins). Set the portal's public challenge text with `npx wrangler secret put OPENAI_APPS_CHALLENGE`. Confirm the exact value is served at `/.well-known/openai-apps-challenge`. Connect, check the scanned tools and run the included review prompts. Add the walkthrough and dedicated reviewer access in the dashboard. [Submission guide](https://developers.openai.com/plugins/deploy/submission)

### Reviewer sandbox

Use the same MCP URL as production. The sandbox appears on the consent screen only when the Worker has a valid `REVIEW_PASSWORD_SHA256` secret. Use a random 32-byte password encoded as unpadded base64url (43 characters). Store the lowercase SHA-256 hex digest of the exact password as the Worker secret. Changing or removing it invalidates demo sessions. The password stays out of Git and plugin ZIPs.

Use the secure reviewer form for the dedicated credentials. The login guide is https://emotional-support-screeb.stefbbq.workers.dev/review and the username is `reviewer`. There is no tenant. For sign-in steps use the following text.

> Click Connect in the assistant. Expand Reviewer sandbox on Screeb’s approval page and enter the demo username and password. Check Allow simulated gear changes for all 16 tools, then click Connect demo Warlock. No Bungie login is needed. Each new authorization starts with a fresh fictional Warlock. Reconnect with Fill every loadout slot for the no-empty-slot test or leave Allow simulated gear changes unchecked for the read-only test. All activity rotations, progress, gear and changes are simulated.

The standard Warlock has Lightning Surge locked, Weaver’s Call unlocked, one Nightfall left and a completed rank objective to claim. Compare the three Hung Jury rolls including the Postmaster copy. Preview a Solar build using Phoenix Protocol from the vault, switch to Well of Radiance and save to slot 2 after approval. Restore slot 1 to check that gear and perks return to the original settings. Simulated gear persists across token refreshes for up to 30 days from consent. Loot history expires after seven days without refresh or when the sandbox expires, whichever comes first.

## Gemini

Before registration, eligible accounts can try the hosted MCP as a custom app in [Gemini Developer Mode](https://gemini.google.com/devmode). See the [testing guide](https://developers.google.com/connected-apps/mcp/dev-mode/usage). Developer testing and the preview interest form are separate from a public listing.

Start with [preview access](https://connected.google.com/console/help/?apply). In [Connected Console](https://connected.google.com/console), choose Gemini and MCP server. Use `screeb-512.png` for the icon. Set the single public verification token from Google's downloaded file with `npx wrangler secret put GOOGLE_CONNECTED_APPS_TOKEN`. Confirm it appears in `verification_tokens` at `/.well-known/google-connected-apps`. Choose client ID metadata or dynamic registration and confirm Google's app-specific callbacks during registration. Sync the intended tools, test with invited accounts and provide dedicated test access to the reviewer. [Connected Console guide](https://developers.google.com/connected-apps/gpc/perform-the-steps)

### Gemini review

After preview access is granted, confirm with Google which category and operations cover a Destiny 2 companion. Document the Bungie API permissions and original functionality, including how Screeb ranks objectives, matches missing abilities to adventures, groups duplicate items and verifies a complete build before saving it. Review [platform policies](https://developers.google.com/connected-apps/connected-apps-policy) and [category guidance](https://developers.google.com/connected-apps/mcp/vertical-journeys) before publishing.

1. Sync the fixed tool catalog using a dedicated review account with gear access so all 16 tools are visible. Only enable operations Google approves for the category. Resync whenever descriptions, parameters or annotations change.
2. Require confirmation for `loot_checkpoint`, `preferences_update`, `gear_move`, `gear_configure`, `loadout_save`, `loadout_equip`, `loadout_style`, `build_execute` and `operation_update`. The first two manage Screeb data. The remaining seven require gear access.
3. Test both consent levels. Verify that declining a confirmation leaves state unchanged. Check that a read-only connection cannot execute gear actions, even if the console has a snapshot of the full catalog.
4. With a disposable review account, test clearing history and disconnecting from the website. Verify that an old connection loses access and a new authorization starts with an empty history.

### Description

Plan your next Destiny 2 activity, check Guardian Rank progress, find missing Prismatic abilities and build loadouts with gear from your vault.

### Capabilities

- Identify remaining Guardian Rank requirements and objectives ready to claim.
- Match missing Prismatic abilities to Pale Heart adventures for your character.
- Compare gear rolls, preview a build and save an approved loadout with gear access.

### Example prompts

- @Emotional Support Screeb what should I do next on my Warlock?
- @Emotional Support Screeb what do I still need for my next Guardian Rank?
- Ask Emotional Support Screeb which Prismatic aspects my Hunter can unlock next.

### Review checks

Check that the response names the selected character and explains one action. Compare the remaining objective counts with Journey. Check each recommended adventure against the reward at its flag. With read-only access, verify that inventory-changing tools are absent. For gear access, preview a build and confirm a free slot before approving changes on the review account.

Once each directory listing is available, open its details page in a fresh signed-in browser tab and verify the destination before sharing the link.

Build preferences are optional. The preference tools store structured choices only on explicit request and share them across clients linked to the same Bungie account. Retention lasts until the player clears them or uses Delete data and disconnect. Editing those settings needs no gear permission. Update data handling disclosures to include this longer retention. The three design and review tools change no gear.
