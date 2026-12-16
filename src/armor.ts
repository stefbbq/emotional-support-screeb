import { energyReport } from './energy.ts';
import costs from './mod-costs.json' with { type: 'json' };
import type { BungieClient, Membership } from './bungie.ts';
import { itemDefinition, type GearProfile, type ItemDetails } from './inventory.ts';
import { socketChoices } from './sockets.ts';
import type { Candidate } from './search.ts';

const rows: Record<number, (string | number)[]> = costs;
export function armorMod(hash?: number | null) {
  const row = hash && rows[hash];
  if (row) return { hash: hash!, name: String(row[0]), cost: Number(row[1]), group: String(row[2]) };
}
type Mod = NonNullable<ReturnType<typeof armorMod>>;
interface Slot { index: number; current: Mod; choices: Mod[] }
interface Change { itemId: string; socketIndex: number; plugHash: number; from: string; to: string; delta: number }
type Energy = { energyCapacity: number; energyUsed: number };
export function isCrucible(goal:string) {
  return /\b(?:p[ -]?v[ -]?p|crucible|trials|iron banner|competitive|quickplay|clash|rumble)\b/i.test(goal);
}
export function preferences(goal: string, damage?: string, heavy?: string, special?:string, pvp=isCrucible(goal)) {
  if (pvp) {
    const elements = [...new Set([damage,special])].filter((e):e is string=>!!e && e!=='None');
    const stat = /grenade|duskfield/i.test(goal) ? 'Grenade' : /dodge|class ability/i.test(goal) ? 'Class' : 'Health';
    return [...new Set([
      stat+' Mod','Minor '+stat+' Mod','Health Mod','Minor Health Mod',
      ...elements.flatMap(e=>[e+' Targeting',e+' Dexterity','Unflinching '+e+' Aim',e+' Loader']),
      'Recuperation','Better Already','Innervation','Reaper','Bomber','Powerful Attraction',
    ])];
  }
  const melee = /melee|punch|brawler/i.test(goal);
  const defense = /heal|surviv|safe|solo|support|nightfall|grandmaster/i.test(goal);
  const damageGoal = /boss|dps|damage|raid/i.test(goal);
  const stat = defense ? 'Health' : melee ? 'Melee' : damageGoal ? 'Weapons' : /super/i.test(goal) ? 'Super' : 'Grenade';
  const surge = damageGoal && heavy ? heavy : damage;
  return [
    stat + ' Mod', 'Minor ' + stat + ' Mod', 'Health Mod', 'Minor Health Mod',
    damage && damage + ' Siphon', 'Heavy Ammo Finder', melee ? 'Hands-On' : 'Ashes to Assets', 'Special Ammo Finder',
    melee ? 'Heavy Handed' : 'Firepower', melee ? 'Focusing Strike' : 'Bolstering Detonation',
    melee ? 'Impact Induction' : 'Momentum Transfer',
    'Concussive Dampener', 'Sniper Damage Resistance', 'Melee Damage Resistance',
    defense && 'Recuperation', surge && surge + ' Weapon Surge', 'Recuperation', melee ? 'Invigoration' : 'Innervation',
    'Absolution', 'Better Already', 'Reaper', 'Powerful Attraction', damageGoal ? 'Time Dilation' : melee ? 'Outreach' : 'Bomber',
    'Distribution',
  ].filter((s): s is string => !!s);
}

// Search a piece's standard sockets jointly. The reported energy already includes
// every untouched plug, including seasonal and artifice sockets we never modify.
export function optimizeMods(itemId: string, slots: Slot[], energy: Energy, priority: string[]) {
  const picked = new Set<string>();
  let best: Change[] = [], score = -Infinity;
  const changes: Change[] = [];
  const choices = slots.map(s => {
    const byName = new Map<string, Mod>();
    for (const m of s.choices) {
      if (m.group !== s.current.group || !priority.includes(m.name) || m.name === s.current.name) continue;
      if (m.cost < (byName.get(m.name)?.cost ?? Infinity)) byName.set(m.name, m);
    }
    return [s.current, ...[...byName.values()].sort((a, b) => priority.indexOf(a.name) - priority.indexOf(b.name)).slice(0, 5)];
  });
  function visit(index: number, used: number, value: number) {
    if (index === slots.length) {
      if (used >= 0 && used <= energy.energyCapacity && value > score) { score = value; best = [...changes]; }
      return;
    }
    const { current, index: socketIndex } = slots[index];
    for (const m of choices[index]) {
      const changed = m.hash !== current.hash;
      const duplicate = picked.has(m.name);
      if (duplicate && changed) continue;
      const rank = priority.indexOf(m.name);
      const mark = rank < 0 || duplicate ? 0 : 60 - rank * 2;
      const delta = m.cost - current.cost;
      if (changed) changes.push({ itemId, socketIndex, plugHash: m.hash, from: current.name, to: m.name, delta });
      picked.add(m.name);
      visit(index + 1, used + delta, value + mark - (changed ? 1 : 0));
      if (!duplicate) picked.delete(m.name);
      if (changed) changes.pop();
    }
  }
  if (slots.length <= 5) visit(0, energy.energyUsed, 0);
  return best.sort((a, b) => a.delta - b.delta);
}

export function armorPlanner(client: BungieClient, membership: Membership, profile: GearProfile, characterId: string) {
  const cache = new Map<string, Promise<Slot[]>>();
  const restrictions = new Map<string, number>();
  async function load(r: Candidate) {
    const id = r.itemId!;
    const [def, instance] = await Promise.all([client.definition(itemDefinition, r.itemHash),
      client.item<ItemDetails>(membership, id, [300, 305, 307, 310])]);
    if (!def || instance.item?.data?.itemHash !== r.itemHash) return [];
    const slots: Slot[] = [];
    for (const [index, s] of (instance.sockets?.data?.sockets ?? []).entries()) {
      const current = armorMod(s.plugHash);
      if (!current || s.isEnabled === false || s.isVisible === false) continue;
      const options = await socketChoices(client, def, instance, profile, characterId, index, false);
      for (const o of options) if (armorMod(o.plugHash) && (o.canInsert === false || o.failureIndexes?.length))
        restrictions.set(id, (restrictions.get(id) ?? 0) + 1);
      const choices = options.flatMap(o => {
        const mod = armorMod(o.plugHash);
        return mod && o.canInsert === true && !o.failureIndexes?.length && (o.source === 'item' || o.source === 'unlocks') ? [mod] : [];
      });
      if (choices.length) slots.push({ index, current, choices });
    }
    return slots;
  }
  return async (r: Candidate, priority: string[]) => {
    const id = r.itemId!;
    const sockets = profile.itemComponents?.sockets?.data?.[id]?.sockets;
    const base = { slot: r.slot, itemId: id, energy: energyReport(r.energy, sockets, []) };
    if (!r.energy || !Number.isFinite(r.energy.energyUsed) || !r.energy.energyCapacity)
      return { ...base, changes: [], skipped: 'No energy budget reported.' };
    if (!cache.has(id)) cache.set(id, load(r).catch(() => []));
    const slots = await cache.get(id)!;
    if (!slots.length || slots.length > 5) return { ...base, changes: [], skipped: 'No verified standard mod choices.' };
    const changes = optimizeMods(id, slots, r.energy, priority);
    const desired = optimizeMods(id, slots, { ...r.energy, energyCapacity: Number.MAX_SAFE_INTEGER }, priority);
    const assess = (mods: Change[]) => energyReport(r.energy, sockets, mods.map(m => ({ cost: armorMod(m.plugHash)!.cost, delta: m.delta })));
    const preferred = assess(desired);
    return { ...base, changes, energy: assess(changes), restrictedChoices: restrictions.get(id),
      preferredIfMoreEnergy: preferred.shortBy ? { ...preferred, mods: desired.map(m => m.to) } : undefined, used: r.energy.energyUsed, capacity: r.energy.energyCapacity,
      after: r.energy.energyUsed + changes.reduce((sum, c) => sum + c.delta, 0) };
  };
}
