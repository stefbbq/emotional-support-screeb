# Screeb MCP migration to 0.15

This is a breaking replacement of the public catalog. Keep the HTTP endpoint and OAuth grant. Refresh the tool list after the switch. The old names are retained in reports and frozen test data only.

| Old entry points | Start here |
| --- | --- |
| `get_account`, `get_characters`, `get_loadouts`, `get_loadout_presets`, `audit_loadouts`, `verify_build`, `get_build_preferences` | `guardian_inspect` |
| `get_gear`, `search_inventory`, `get_build_inventory`, `inspect_build_item`, `evaluate_loot`, `get_recent_loot` | `inventory_search` |
| `get_next_steps`, `get_progress`, `get_rotation`, `get_collection_progress`, `get_triumph_progress`, `get_quest_path`, `get_weekly_opportunities` | `progress_guide` |
| `design_build`, `design_collection`, `compare_builds`, `evaluate_build`, `optimize_armor`, `fashion_loadout` | `build_design` |
| `preview_build_queue`, `apply_build` | `build_preview` |
| `transfer_gear`, `equip_gear`, `equip_build` | `gear_move` |
| `set_build_sockets` | `gear_configure` |
| `save_loadout` | `loadout_save` |
| `equip_loadout` | `loadout_equip` |
| `customize_loadout` | `loadout_style` |
| `control_build_queue` | `build_execute` |
| `get_build_queue`, `verify_loadout` | `operation_status` |
| `set_build_preferences` | `preferences_update` |

- Use `screeb_discover` for optional help. Every destination is already published to the connection.
- Read recent gear with `inventory_search` and `detail: "recent"`. Only `loot_checkpoint` records the baseline.
- Use `build_design` to plan an outfit or query cosmetics. List saved looks with `guardian_inspect`, manage them with `preferences_update`, and apply a previewed look with `gear_configure`.
- Use `build_preview` for both foreground and queued work. Only `build_execute` starts approved plans. Use `operation_update` to change an existing queue. Skip and revise lead to a new preview.
- Success returns the same envelope in structured content and the first JSON text block. Array results live under `data.items`. Read `data.outcome.status` for queue calls. For a completed native task, parse `result.content[0].text` and read its `status` and `detailStatus`. A completed task can report a paused queue.

## Release and rollback

1. Compare the two catalogs on isolated reviewer connections. Use the [test plan](testing.md) and capture the Worker version serving each connection. Keep the current production Worker ID for rollback.
2. Check for running writes, let them settle, then update the Worker, directory schemas, plugin bundles, examples and analytics together. A directory can take time to refresh.
3. Exercise both permission levels with a new simulated account. Check discovery, one direct read, a verified save and task cancellation. Leave paused collections untouched. Old stored records remain readable. A lost preview must be regenerated and approved again.
4. For rollback, let writes settle first. Restore the previous Worker version and refresh tool lists. Reconcile any submitted snapshots before further work. Never replay a save because the catalog changed.
