import index from './indexes.json' with { type: 'json' };

// The progression and armor indexes generated from Bungie's manifest by scripts/indexes.mjs.
// The JSON is typed here once, so no reader casts it again.
export type Entry = [string, string, string, number, string, string, string];
export type Collectible = [string, number, string, number, string, string, string];
export type Title = [string, number, number[], number, string];
export type Catalog = { records: Record<string, Entry>; collections: Record<string, Collectible>; titles: Record<string, Title> };
export type ArmorSet = [name: string, hashes: number[], bonuses: [number, string][]];

export const indexVersion = index.version;
export const journeyIndex = index as unknown as Catalog;
export const questIndex = index.quests as unknown as Record<string,[string,number[]]>;
export const setIndex = index.sets as unknown as Record<string,ArmorSet>;
export const modIndex = index.mods as unknown as Record<number,[string,number]>;
export const fragmentIndex = index.fragments as unknown as Record<number,[string,number,boolean][]>;
export const statSocketIndex: Record<string,number[]> = index.statSockets;
