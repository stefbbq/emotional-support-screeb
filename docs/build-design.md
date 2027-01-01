# Build design

## Choose how much to delegate

| Intent | Tool | What stays fixed |
|---|---|---|
| Submit the assistant’s own build | `build_preview` | The supplied instances and sockets. No designer call needed. |
| Check a build | `build_design` with `mode: "validate"` | Submitted choices, including socket indexes. Reports gaps. |
| Complete a partial build | `build_design` with `mode: "fill"` | Supplied items, sockets and requirements. |
| Improve a build | `build_design` with `mode: "optimize"` | Required items, perks and abilities. Other supplied choices are preferences. |
| Delegate a goal | `build_design` | Requirements and destination. |
| Coordinate a collection | `build_design` | Per-slot requirements and destinations. |

The design modes are read-only. They do not allocate a plan ID or replace an active queue. A fresh preview resolves current capacity, replacements, socket costs and overwrites. Pass the approved plan or batch ID to execution. Never run design again as a substitute for that approval.

### Saved gear and requirements

Use `excludeSaved: true` to protect weapon and armor copies saved on any character in the selected membership. Another copy of the same model is eligible. Pin an exact instance by requiring its ID or supplying it in fill mode. A name alone does not override protection. If saved slots are unavailable, refresh the account before trying strict exclusion again.

Use `preferences.variety: true` to prefer fresh choices while allowing reuse. Check `savedReuse` for the character and slot of each reused copy. Use `preferences.avoid` for weapon types such as `Sniper Rifle`. Explicitly required weapons and pinned copies take precedence.

With `armorMods: true`, the designer balances combat effects and stat gains within each piece’s available energy. Use `statGoals.minimum` for hard minimums and `statGoals.prioritize` for flexible priorities. Review warnings for sockets left empty and optional upgrades.

When a requirement blocks a proposal, inspect `gaps`. A separate `alternatives` entry lists omitted requirements, the evidence for each, and the proposed gear, abilities and selection. Review those differences with the player. Preview the chosen selection and obtain approval before executing it. An alternative never authorizes a write.

### Hand-built

Use exact instance IDs from the inventory. Example arguments for a direct preview with no automatic artifact changes follow. The numbers are fictional.

```json
{"characterId":"70001","itemIds":["1001","1002","1010"],"sockets":[{"itemId":"1010","socketIndex":0,"plugHash":302}],"artifact":"keep"}
```

For optional review, use `build_design` and specify `mode`. Leave the artifact out for automatic selection at preview, or include it and its free socket choices explicitly. Supply the activity. Trials and Glory leave the artifact alone, including when following a different artifact in a collection. A conflicting explicit artifact change requires a revised request.

### Delegated

```json
{"characterId":"123","subclass":"Solar","goal":"support","fireteam":"two teammates","required":["Phoenix Cradle","Sol Invictus"],"preferred":["Sunshot"],"preferences":{"explosivePve":true}}
```

Use `options` for explanation and `builds[0]` for a single preview. For a collection, pass `characterId`, `builds` and any `nextBuilds` together. Resolve `gaps` and `overwriteNeeded` with the player first. Explicitly set `overwrite` for approved destinations. The queue previews up to ten builds in each group and verifies saves in order.

```json
{"characterId":"123","grid":true,"requests":[{"slot":4,"activity":"Trials"},{"slot":10,"subclass":"Void","allowPrismatic":false}],"preferences":{"exoticWeapons":true,"variety":true,"explosivePve":true}}
```

Grid rows are Solar, Arc, Void, Stasis and Strand. The fourth column favors PvP. Other than the primary column, Prismatic alternatives are allowed. Use individual requests without grid mode for a custom layout. For player defaults use `guardian_inspect` with `view: "preferences"` and, only on explicit request, `preferences_update` with action `update` and structured `values`, or action `clear`. Lists replace the previous list. A per-request override does not change defaults. Saved preferences persist on the Bungie account until cleared or deleted with the account data.

## Evidence and limitations

The engine searches a bounded selection of owned rolls, ammo combinations, Exotic armor, abilities, free sockets and locally carried artifacts. The fit value ranks candidates for that request. It cannot predict damage or uptime. Recommendations can miss combinations. A missing or incomplete definition is a reason to inspect the item before ruling out ownership. The game may expose different socket options once equipped. Unconfirmed readback stays unverified. No reset or resource purchase is attempted.

The strategy library describes 72 combinations of a class, subclass and Exotic, checked against the English Bungie catalog. Each entry links to its item record. Trigger and ability checks are mechanical. They do not prove an interaction works in the current game. Voltron supplies community weapon roll evidence. No DIM key or external language model is needed.

### Power and variety

Screeb compares each item with the highest reachable Power in its slot. A gap of more than 100 points counts as a potential upgrade. When a compatible ready build exists, it takes priority over a recipe that needs infusion. Small differences leave room for a better roll. Armor 2.0 carries a separate penalty. Explicit requirements still win and the results warn about potential upgrades. These are ranking heuristics and do not determine activity eligibility.

Collection design compares different weapon models across all three weapon slots. Multiple copies of the same named weapon count as repeats. The exact instance ID stays in the selection. Strong rolls and essential interactions may still repeat.

The planner combines the inventory snapshot with matching catalog socket layouts. Only live choices establish availability. `coverage.detailReads` reports additional item and definition lookups and how many were omitted when the read budget ran out. Incomplete coverage calls for checking the affected build separately before ruling out gear. Saving still requires a fresh preview.

## Maintaining the library

Add opt-in JSON contributions under `strategies/` using the curated file format. Run `node scripts/strategies.mjs` to see the 18 coverage groups. A new interaction, altered trigger or changed game effect needs review. After inspecting source data and the interaction, run `node scripts/strategies.mjs --reviewed --publish` and inspect the resulting diff. A regular `--publish` accepts unchanged mechanics across manifest versions. Exact duplicates collapse. Conflicts and incomplete imports stop publication. The designer suppresses catalog strategies when it detects a mismatched live manifest.

The GitHub workflow checks submissions twice weekly and on changes to the input data on main. When the repository has a Bungie API key secret, it refreshes the public manifest first. Otherwise it checks against the committed catalog. Compatible data updates go to Git after release checks, then ship with the next Worker release. The workflow has no Cloudflare credential. There is no automated scraping of third-party build pages.
