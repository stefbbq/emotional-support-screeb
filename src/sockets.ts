import { BungieClient, type Definition } from './bungie.ts';
import {
  gearSummary, itemDefinition, namedStats, type GearProfile, type ItemDetails, type Plug,
} from './inventory.ts';

export interface SocketChoice { plugHash: number; canInsert?: boolean; failureIndexes?: number[]; source: 'installed' | 'item' | 'unlocks' | 'definition' }
export interface SocketChange { itemId: string; socketIndex: number; plugHash: number }

function liveChoices(options: Plug[], source: 'item' | 'unlocks'): SocketChoice[] {
  return options.map((plug) => ({ plugHash: plug.plugItemHash, canInsert: plug.canInsert,
    failureIndexes: plug.insertFailIndexes?.length ? plug.insertFailIndexes : undefined, source }));
}

export async function socketChoices(
  client: BungieClient,
  definition: Definition,
  item: ItemDetails,
  profile: GearProfile,
  characterId: string,
  index: number,
  resolveManifest = true,
) {
  const current = item.sockets?.data?.sockets[index]?.plugHash;
  const entry = definition.sockets?.socketEntries?.[index];
  const local = item.reusablePlugs?.data?.plugs[String(index)] ?? [];
  const candidates = liveChoices(local, 'item');
  const shared = entry?.reusablePlugSetHash;
  const liveSets = shared ? [profile.profilePlugSets?.data?.plugs[shared],
    profile.characterPlugSets?.data?.[characterId]?.plugs[shared]].flatMap((set) => set ?? []) : [];

  // A random roll's manifest describes the entire perk pool. Only instance data confirms that roll.
  if (definition.itemType !== 3) candidates.push(...liveChoices(liveSets, 'unlocks'));
  const fixed = [entry?.singleInitialItemHash, ...(entry?.reusablePlugItems ?? []).map((plug) => plug.plugItemHash)];
  if (resolveManifest && shared && !local.length && !liveSets.length && definition.itemType !== 3) {
    const set = await client.definition('DestinyPlugSetDefinition', shared);
    fixed.push(...(set?.reusablePlugItems ?? []).map((plug) => plug.plugItemHash));
  }
  for (const hash of fixed) {
    if (hash) candidates.push({ plugHash: hash, source: 'definition' });
  }

  const unique = new Map<number, SocketChoice>();
  for (const choice of candidates) {
    const previous = unique.get(choice.plugHash);
    if (!previous || (choice.canInsert === true && previous.source === 'unlocks')) unique.set(choice.plugHash, choice);
  }
  if (current) unique.set(current, { plugHash: current, canInsert: true, source: 'installed' });
  return [...unique.values()];
}

async function describePlug(client: BungieClient, hash?: number | null) {
  if (!hash) return null;
  const plug = await client.definition(itemDefinition, hash);
  return { plugHash: hash, name: plug?.displayProperties?.name, type: plug?.itemTypeDisplayName,
    description: plug?.displayProperties?.description, category: plug?.plug?.plugCategoryIdentifier,
    energyCost: plug?.plug?.energyCost?.energyCost };
}

export async function inspectItem(client: BungieClient, definition: Definition, item: ItemDetails,
  profile: GearProfile, target: string, args: { socketIndex?: number; offset: number; limit: number }) {
  const sockets = item.sockets?.data?.sockets ?? [];
  const base = item.item?.data;
  if (!base) throw new Error('Bungie did not return that item.');
  const summary = gearSummary(base, definition, item.instance?.data);
  const stats = await namedStats(client, item.stats?.data);
  const socketIndex = args.socketIndex;
  if (socketIndex !== undefined) {
    const socket = sockets[socketIndex];
    if (!socket) throw new Error(`Bungie did not report socket ${socketIndex} on this item.`);
    const options = await socketChoices(client, definition, item, profile, target, socketIndex);
    const page = options.slice(args.offset, args.offset + args.limit);
    return { item: summary, stats, socketIndex, visible: socket.isVisible, enabled: socket.isEnabled,
      current: await describePlug(client, socket.plugHash), options: await Promise.all(page.map(async (choice) =>
        ({ ...await describePlug(client, choice.plugHash), ...choice }))),
      nextOffset: args.offset + args.limit < options.length ? args.offset + args.limit : null };
  }

  const visible = sockets.map((socket, index) => ({ socket, index })).filter(({ socket }) => socket.isVisible !== false);
  const selected = visible.slice(args.offset, args.offset + args.limit);
  // Resolve every current plug and a bounded number of weapon alternatives within a Worker request.
  const selectedHashes = new Set(selected.flatMap(({ socket }) => socket.plugHash ? [socket.plugHash] : []));
  const names = new Set(selectedHashes);
  const rows = [];
  for (const { socket, index } of selected) {
    const choices = await socketChoices(client, definition, item, profile, target, index, false);
    const options = [];
    if (definition.itemType === 3) {
      for (const choice of choices) {
        if (choice.source === 'definition' || choice.source === 'installed') continue;
        if (names.size < 24 || names.has(choice.plugHash)) {
          names.add(choice.plugHash);
          const plug = await describePlug(client, choice.plugHash);
          options.push({ plugHash: choice.plugHash, name: plug?.name, canInsert: choice.canInsert });
        } else options.push({ plugHash: choice.plugHash, canInsert: choice.canInsert });
      }
    }
    rows.push({ socketIndex: index, enabled: socket.isEnabled, current: await describePlug(client, socket.plugHash),
      alternatives: choices.filter((choice) => choice.source !== 'installed').length, rolledOptions: options });
  }
  return { item: summary, stats, sockets: rows, nextOffset: args.offset + args.limit < visible.length ? args.offset + args.limit : null };
}
