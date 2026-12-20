<img src="public/assets/screeb.svg" width="88" alt="Screeb" align="right">

# Emotional Support Screeb

**Ask your AI assistant what to play next in Destiny 2, what loot to keep, or how to build a loadout with gear you already own.** Screeb connects your assistant to your Bungie account through the Model Context Protocol (MCP).

[Connect as a player](#connect-as-a-player) · [Build with the MCP](#build-with-the-mcp) · [Host your own server](docs/self-hosting.md) · [Get help](https://emotional-support-screeb.stefbbq.workers.dev/support)

## Connect as a player

You need a Bungie.net account with a Destiny 2 character and an assistant that supports remote MCP servers with OAuth. Screeb is already hosted. You can skip the website sign-in, developer setup and API keys.

1. In your assistant, add a **custom MCP server** or **connector** named **Screeb**. If you already have Screeb installed, open that connection instead.
2. Paste this server URL. Choose **Streamable HTTP** and **OAuth** if prompted.

   ```text
   https://emotional-support-screeb.stefbbq.workers.dev/mcp
   ```

3. Choose **Connect**. On Screeb’s approval screen, leave **Allow gear and loadout changes** unchecked to start with recommendations. Enable it if you want your assistant to equip or save builds.
4. Choose **Continue to Bungie**, sign in and return to your assistant. Ask **“Which Destiny 2 characters can you see?”** to check the connection.

### Try these in chat

- “Give my Hunter a space cowboy outfit using unlocked shaders and ornaments. Show me the changes first.”
- “Save what I’m wearing as Midnight. Preview it again after I switch armor.”


| What you want | What to ask |
| --- | --- |
| A short session | “I have 30 minutes on my Hunter. What’s one quest step I can finish, and where do I start?” |
| Your next rank | “What’s left for my next Guardian Rank? Separate things I need to do from rewards I can already claim.” |
| A title to chase | “Which title am I closest to? Show me what I can claim and what I still have to do.” |
| Before reset | “Which of this week’s activities might also advance one of my current quests?” |
| A better armor set | “Can my Warlock reach 100 Health and 100 Grenade with gear I already own? Show the tradeoffs.” |
| A loadout check | “Check my saved builds for missing gear and tell me which slots share armor.” |
| Missing abilities | “Which Pale Heart adventures unlock my Warlock’s remaining Prismatic aspects?” |
| A vault cleanup | “Compare my copies of Hung Jury across all characters, the vault and Postmaster. Which rolls should I keep for PvE?” |
| A new build | “Give me two fun Void Warlock builds from my gear. Include armor mods, what I’m missing and how to play each one.” |

### Who designs the loadout?

You can ask your assistant to pick the gear itself or have Screeb design the build. Either way, you see a preview before anything moves.

| What you want | What to ask |
|---|---|
| Your assistant’s build | “Use your own build. Preview these exact weapons and sockets and leave my artifact alone.” |
| Just a check | “Check this build against my gear and unlocks. Keep my choices.” |
| Help finishing a build | “Keep my Phoenix Cradle and Sol Invictus. Fill the empty slots.” |
| A recommendation | “Design a Solar Titan support build. I need Phoenix Cradle and would like Sunshot.” |
| A collection | “Plan my full 20-slot grid. Prefer explosive weapons in PvE and a different Exotic weapon when practical.” |

Ask Screeb to remember a build preference to use it across connected assistants. You can view or clear these defaults anytime. A one-off request leaves the saved settings alone.

[Build design tools, request examples and limits](docs/build-design.md)

### From a recommendation to a saved build

> Preview the second build in my first empty slot. Show me the gear you’ll move, the mods you’ll change and whether another character is affected. Wait for my approval.

Check the character and slot before approving. Equipping a build changes your current gear. Saving it takes a snapshot in the game. Later gear changes leave the saved snapshot alone. If Bungie is slow to show a save, ask your assistant to **verify the slot before trying again**.

Screeb can plan a full 20-slot grid for one character. Review both groups of up to ten together. Equip requests automatically make room in full inventory slots. If your Hunter is using the gun your Titan needs, Screeb equips a compatible Legendary on the Hunter first. It also resolves conflicts with a worn Exotic when you leave that slot open. Overwriting a loadout updates its name, color and icon to match the new subclass. Build suggestions include matching artifact perks for empty sockets and replacements for perks that don’t fit the proposed weapons. Screeb reports what moved and asks before overwriting a saved build. You can also inspect and change available artifact perks, including different perks for each loadout. An approved batch continues after you close the chat. In [supported Claude chats](https://claude.com/changelog/background-mcp-tasks-come-to-claude-code-on-the-web), the final result comes back as a background task. Other assistants can check until Screeb confirms the save. If a chat stops monitoring, ask the same assistant to check progress, pause or cancel it. Completed changes stay in place, and the last build remains equipped.

### Permissions and privacy

- **Without gear access**, Screeb can read progress, inventory and loadouts and compare builds. Checking recent loot saves a private history of item IDs and first-seen times. The first check establishes a baseline. History expires seven days after the last refresh.
- **With gear access**, your assistant can also move items, change perks, mods and subclass settings, equip gear, and save or replace loadouts. Screeb cannot dismantle items or infuse gear.
- **To change permissions**, reconnect through your assistant. To clear loot history or disconnect every assistant, [sign in on the site](https://emotional-support-screeb.stefbbq.workers.dev/) and choose **Manage Screeb data**.

[Privacy](https://emotional-support-screeb.stefbbq.workers.dev/privacy) · [Terms](https://emotional-support-screeb.stefbbq.workers.dev/terms) · [Watch the demo with simulated gear](https://emotional-support-screeb.stefbbq.workers.dev/assets/screeb-review-024.mp4)

## Build with the MCP

Use the hosted server from an MCP client, a bot or your own app. Each player authorizes their own account. Your client talks to Screeb, which handles Bungie authentication and API requests.

| Connection setting | Value |
| --- | --- |
| Endpoint | `https://emotional-support-screeb.stefbbq.workers.dev/mcp` |
| Transport | Streamable HTTP |
| Authentication | OAuth authorization code with PKCE. Supports dynamic client registration and client ID metadata documents. |
| Permissions | `destiny.read` by default. The player can grant `destiny.write` at consent. |
| Discovery | Call `tools/list` after connecting. Use the returned schemas for that player. |

### Make a first call

Launch the [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector) with Node.js and npm installed.

```sh
npx @modelcontextprotocol/inspector --server-url https://emotional-support-screeb.stefbbq.workers.dev/mcp --transport http
```

Connect through OAuth, list the tools and run `guardian_inspect` with `{}`. Then try `progress_guide` with the following arguments. Substitute one of your classes or omit `className` to use your most recently played character.

```json
{ "className": "Warlock", "focus": "rank" }
```

With a connected JavaScript MCP SDK client, the same call looks like this.

```js
const result = await client.callTool({
  name: "progress_guide",
  arguments: { className: "Warlock", focus: "rank" }
});
const body = result.content[0];
if (body?.type !== "text") throw new Error("Expected a text result from Screeb");
if (result.isError) throw new Error(body.text);

const { character, recommendations, guardianRank } = JSON.parse(body.text).data;
console.log(character.className, recommendations, guardianRank);
```

### Choose a tool

| Task | Start with | Important detail |
| --- | --- | --- |
| Find a character or saved slot | `guardian_inspect` | Character, membership and item instance IDs are decimal strings. |
| Find a less familiar task | `screeb_discover` | Optional. Known requests go straight to their tool. |
| Decide what to do next | `progress_guide` | Choose rank, aspects, weekly, quests or catalyst progress. |
| Find or compare gear | `inventory_search` | Search all locations before paging. Ask for sockets or rolls by instance ID. |
| Track new drops | `loot_checkpoint` | Record a private baseline only when asked. Recent searches leave it unchanged. |
| Suggest builds | `build_design` | Request a goal, armor, outfit or coordinated grid. |
| Use a hand-built kit | `build_preview` | Supply the exact items and sockets directly. A generated kit can pass its proposal ID. |
| Execute a plan | `build_execute` | Approve the preview and destinations first. Follow progress with `operation_status` and control the run with `operation_update`. |
| Change one piece | `gear_move`, `gear_configure` | Specify the destination or exact sockets. |
| Manage a saved slot | `loadout_save`, `loadout_equip`, `loadout_style` | Overwriting requires explicit permission. Styling keeps the slot's gear. |
| Remember defaults | `preferences_update` | Only on explicit request. |

Upgrading from 0.14? See the [migration guide](docs/mcp-migration.md). Refresh cached tools when switching versions.

**Building a client?** See the [integration guide](docs/mcp-client.md) for configuration examples, pagination, approvals, retries and background jobs. The [tool definitions](src/interfaces/mcp/catalog.ts) and [end-to-end tests](tests/worker/review.test.mjs) show the full request and response flows.

**Working on the server?** See [local development and deployment](docs/self-hosting.md), [tests and queue monitoring](docs/testing.md), [directory packaging](docs/directory-listings.md) and the [Claude plugin repository](https://github.com/stefbbq/screeb-claude).

---

Emotional Support Screeb is an independent project by stefbbq. Bungie does not sponsor or operate it. The socket resolver adapts work from [Destiny Zen](https://github.com/better-devils/destiny-zen). See the [upstream license](LICENSE-DESTINY-ZEN).

Community roll suggestions use a bundled snapshot of [Voltron](https://github.com/48klocs/dim-wish-list-sources) under its [MIT license](LICENSE-VOLTRON). Screeb compares perks on the server. It sends no player inventory to wishlist authors.
