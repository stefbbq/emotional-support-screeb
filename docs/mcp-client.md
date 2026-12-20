# Integrate Screeb into an MCP client

[Back to the README](../README.md) · [Tool schemas](../src/interfaces/mcp/catalog.ts) · [Test cases](../tests/worker/review.test.mjs)

## Connect to the hosted server

If your client uses an `mcpServers` map with HTTP entries, add a single entry like this one. Field names vary by client.

```json
{
  "mcpServers": {
    "screeb": {
      "type": "http",
      "url": "https://emotional-support-screeb.stefbbq.workers.dev/mcp"
    }
  }
}
```

For a client that only launches local commands, use the [mcp-remote bridge](https://github.com/punkpeye/mcp-remote) with Node.js instead. Choose one configuration per client to avoid duplicate tools and sign-ins.

```json
{
  "mcpServers": {
    "screeb": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://emotional-support-screeb.stefbbq.workers.dev/mcp", "--transport", "http-only"]
    }
  }
}
```

## Authentication and discovery

1. Connect using an MCP SDK with Streamable HTTP and OAuth support. A first unauthenticated request should return HTTP 401 with a `WWW-Authenticate` challenge. Follow discovery to [authorization server metadata](https://emotional-support-screeb.stefbbq.workers.dev/.well-known/oauth-authorization-server).
2. Register the client or use a client ID metadata document. Use the full MCP endpoint as the OAuth resource. Start the authorization code flow with PKCE and a callback your client can receive. The player signs in with Bungie through Screeb.
3. Keep each player’s authorization separate. Store tokens securely for that player and connection. A site login cookie is only for the website. The MCP client receives Screeb tokens and never needs the Worker’s Bungie credentials.
4. Use `server/discover` and per-request metadata with MCP `2026-07-28`. Clients on `2025-03-26`, `2025-06-18` or `2025-11-25` use `initialize`. Then call `tools/list`. The current catalog exposes 9 tools without gear access and 16 with it. Private loot history and explicit build preference updates are available independently of gear access. Recheck tools after a permission change.

Screeb accepts MCP POST requests. A browser connecting directly from another origin will receive a 403. For a web app, run the MCP client on your backend. Treat transport errors, JSON-RPC errors and tool results with `isError: true` separately. On success, the first text content block contains JSON. A simulated account also returns a second block identifying the simulation.

## Read the result

Use `structuredContent` or parse the first text block as JSON. Both contain `status`, `summary`, `data` and sometimes `next`. Results can include a simulation flag. Lists are in `data.items`. A hint includes a public tool name, known arguments, missing input names and the effect. It never approves a change. Check `isError` first. Correct invalid inputs and check uncertain writes before retrying.

## Find the right tool

Use `screeb_discover` with an intent such as `{"intent":"find catalyst progress"}` or an exact `tool` for an example. IDs in examples are fictional. A known request can skip discovery.

| Question | Tool | Arguments |
| --- | --- | --- |
| Who can I play? | `guardian_inspect` | `{}` |
| Which slots are free? | `guardian_inspect` | `{"characterId":"123","view":"loadouts","layout":"elementRows"}` |
| How do I rank up? | `progress_guide` | `{"focus":"rank","className":"Warlock"}` |
| Which catalysts remain? | `progress_guide` | `{"focus":"catalyst"}` |
| Which guns do I own? | `inventory_search` | `{"type":"Pulse Rifle","perk":"Incandescent"}` |
| Is this roll good? | `inventory_search` | `{"detail":"rolls","itemId":"1011","mode":"pve"}` |
| Which mods fit? | `inventory_search` | `{"detail":"sockets","itemId":"1011","socketIndex":1}` |

Use the returned cursor with the same filters. Offset-based detail views use `nextOffset`. Incomplete coverage means counts are lower bounds. Ownership includes the Postmaster. For playable gear use `detail: "ready"` with the intended character. Keep IDs as strings. Use `detail: "recent"` to read new drops and explicitly call `loot_checkpoint` to set the comparison point.

## Two ways to build

A generated build starts with `build_design`. Example input for a themed kit follows.

```json
{"characterId":"123","goal":"Grandmaster support","subclass":"Solar","outfit":{"goal":"space cowboy"}}
```

Review gaps and requirements. Pass `{"proposalId":"…"}` to `build_preview` for a queued save. You can also pass the full characterId, builds and nextBuilds if the proposal has expired. A proposal cannot authorize execution.

A hand-built kit goes straight to `build_preview`. This example requests a background save with exact IDs.

```json
{"characterId":"123","builds":[{"slot":7,"itemIds":["1011","1012"],"sockets":[{"itemId":"1012","socketIndex":1,"plugHash":208}]}]}
```

Include desired fragments, perks, mods, artifact and cosmetics together. Resolve unavailable requirements first. Use `artifact: "keep"` to preserve an artifact. To plan up to 20 slots send the first ten in `builds` and the rest in `nextBuilds`. Review both groups together. For a single foreground preview use top-level `itemIds` and `sockets` with a slot, `firstEmpty`, or neither to equip only.

For the last build in a queue, a shader socket can include a distinct `fallbackShader` hash. Show both choices for approval. Screeb can try the alternative if Bungie rejects the original shader. Gameplay choices remain fixed.

## Approval and verification

1. Show moves, substitutions, upgrade requirements, styling and destinations. Equipping includes routine space management. Require explicit approval for overwrites. Previews expire after at most 15 minutes and can be evicted earlier. An expired preview needs a new review.
2. After approval call `build_execute` with `{"batchId":"…","approved":true}` or `{"characterId":"123","planId":"…","approved":true}` for foreground work. Foreground continuation uses the same ID. Keep the original membership where applicable.
3. For a running queue use `operation_status` with the batch ID and an optional `waitSeconds` from zero through 20. Request `full:true` for diagnostics. Native clients can follow the task ID. A native task can finish with the queue paused. Show the actual queue state and player-facing message. A form response alone does not execute a revised build.
4. Use `operation_update` with the current batch ID, revision and action. Pause, resume or cancel only as requested. Skip and revise return work for review. Never interpret a dismissed prompt as cancellation.
5. Check `confirmedSlots`, `outstandingSlots`, `unverifiedSlots` and `detailStatus`. An acknowledged write may still be pending. Never send a duplicate save. Use a direct save's `operationId` for verification. For a specific saved slot request `guardian_inspect` with `view: "loadouts"` and `inspectSlot`.

## Shortcuts and fashion

Use `gear_move` with exact itemIds and destination `vault`, `inventory` or `equipped`. Use `gear_configure` for specific socket changes. Preview first, then repeat approved changes with `preview:false`. Use `loadout_save` for current gear, `loadout_equip` to recall and `loadout_style` to change a slot's identifiers.

Use `build_design` with mode `cosmetics` or `fashion` for standalone outfits. Place the theme, preset, pieces or shader inside `outfit`. To apply, send the same outfit with its approval token and `preview:false` to `gear_configure`. To remember a named outfit, use `preferences_update` with `action:"save_outfit"` and `outfit.name`. List outfits with `guardian_inspect`. Only delete a preset on request.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Website says signed in, but tools return 401 | Start OAuth from the assistant. Refresh the client token or reconnect if the grant expired. |
| Gear tools are missing | Reconnect with gear changes enabled and refresh the tool catalog. |
| The wrong character is selected | Specify a character ID from `guardian_inspect`. For Cross Save, check the primary membership with `view: "account"`. |
| A save is still missing | Keep the same connection and operation ID. Check after the suggested delay. A stale profile alone cannot establish that a save failed. |
| Gear edits stop during an activity | Return to orbit and check what changed before continuing the approved plan. |

## Account access

Each MCP client gets its own grant and optional gear permissions. The Worker keeps Bungie refresh tokens in encrypted grant properties and sends only the upstream access token to its MCP tool handler. Explicit loot checkpoints and preference changes are available without gear permissions.

Sign in on the website and open [Manage Screeb data](https://emotional-support-screeb.stefbbq.workers.dev/account) to clear loot history or delete data and disconnect all assistants. The latter revokes Screeb grants and clears the current browser session. A per-account cutoff timestamp blocks older credentials for 31 days, covering the 30-day grant lifetime. Remove Screeb in your MCP clients and revoke the app under Authorized Applications on Bungie.net. Chats and Destiny loadouts remain with those services.
