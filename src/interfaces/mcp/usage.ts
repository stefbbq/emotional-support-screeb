// Only registered names and coarse categories may reach analytics.
export const toolNames = [
  'build_design',
  'build_execute',
  'build_preview',
  'gear_configure',
  'gear_move',
  'guardian_inspect',
  'inventory_search',
  'loadout_equip',
  'loadout_save',
  'loadout_style',
  'loot_checkpoint',
  'operation_status',
  'operation_update',
  'preferences_update',
  'progress_guide',
  'screeb_discover',
] as const;
export const historicalTools = [
  'apply_build',
  'audit_loadouts',
  'compare_builds',
  'control_build_queue',
  'customize_loadout',
  'design_build',
  'design_collection',
  'equip_build',
  'equip_gear',
  'equip_loadout',
  'evaluate_build',
  'evaluate_loot',
  'fashion_loadout',
  'get_account',
  'get_build_inventory',
  'get_build_preferences',
  'get_build_queue',
  'get_characters',
  'get_collection_progress',
  'get_gear',
  'get_loadout_presets',
  'get_loadouts',
  'get_next_steps',
  'get_progress',
  'get_quest_path',
  'get_recent_loot',
  'get_rotation',
  'get_triumph_progress',
  'get_weekly_opportunities',
  'inspect_build_item',
  'optimize_armor',
  'preview_build_queue',
  'save_loadout',
  'search_inventory',
  'set_build_preferences',
  'set_build_sockets',
  'transfer_gear',
  'verify_build',
  'verify_loadout',
] as const;
export type Tool = typeof toolNames[number];

export function platform(...sources:unknown[]) {
  for (const v of sources) {
    if (typeof v!=='string') continue;
    const name=v.slice(0,200).toLowerCase();
    if (/claude[ _/-]?code/.test(name)) return 'Claude Code';
    if (/claude|anthropic/.test(name)) return 'Claude';
    if (/codex/.test(name)) return 'Codex';
    if (/chatgpt|openai/.test(name)) return 'ChatGPT';
    if (/gemini/.test(name)) return 'Gemini';
    if (/cursor/.test(name)) return 'Cursor';
    if (/copilot/.test(name)) return 'Copilot';
    if (/vscode|visual studio code/.test(name)) return 'VS Code';
    if (/inspector/.test(name)) return 'MCP Inspector';
  }
  return 'Unknown';
}

export function country(value:unknown) {
  return typeof value==='string' && /^[A-Z]{2}$/.test(value) && !['XX','ZZ'].includes(value) ? value : 'Unknown';
}

export type UsageCall = {tool:Tool; platform:string; country:string; ms:number; failed:boolean};

export function clientHint(meta:Record<string,unknown>|undefined) {
  const info=meta?.['io.modelcontextprotocol/clientInfo'] as {name?:unknown}|undefined;
  return platform(info?.name);
}

export function toolName(name:unknown) {
  return typeof name==='string' && toolNames.includes(name as Tool) ? name as Tool : undefined;
}

export async function toolFailed(response:Response) {
  if (!response.ok) return true;
  const data=await response.json() as {error?:unknown;result?:{isError?:boolean}};
  return !!data.error || !data.result || data.result.isError===true;
}
