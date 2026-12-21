import { actions, asWrite } from '../../domain/actions.ts'
import { BungieClient } from './bungie.ts'
import { type ItemDetails, postmasterBucket } from '../../domain/inventory/inventory.ts'
import type { Profile } from '../../application/progression/progress.ts'
import { definitions, gear, lockedAspect, member, plug, warlock } from './reviewData.ts'
import type { PresetIds } from '../../application/execution/loadouts.ts'

type Snapshot = Record<string, number[]>
type Inventory = {
  equipped: string[]
  carried: string[]
  vault: string[]
  sockets: Snapshot
  loadouts: Snapshot[]
  styles?: Record<number, PresetIds>
}
const postmaster = '1014'

const demoPresets = {
  loadoutNameHashes: [90, 2755629636, 2755629642, 2738852078],
  loadoutColorHashes: [1, 1693821585, 1693821588],
  loadoutIconHashes: [1, 1143786719, 1143786712],
}

const snapshot = (state: Inventory): Snapshot => Object.fromEntries(state.equipped.map((id) => [id, [...state.sockets[id]]]))

const initialState = (fullSlots: boolean): Inventory => {
  const state: Inventory = {
    equipped: ['1001', '1002', '1003', '1004', '1005', '1006', '1007', '1008', '1009'],
    carried: ['1010'],
    vault: ['1011', '1012', '1013'],
    sockets: Object.fromEntries(Object.entries(gear).map(([id, row]) => [id, row.choices.map((options) => options[0])])),
    loadouts: [],
  }

  state.loadouts = [snapshot(state), fullSlots ? snapshot(state) : {}, fullSlots ? snapshot(state) : {}]
  return state
}

const details = (state: Inventory, id: string): ItemDetails => {
  const row = gear[id]

  if (!row) throw new Error('Item not found in this sample inventory.')
  const armor = !row.damage && row.power > 0
  const used = state.sockets[id].slice(0, 2).reduce((sum, hash) => sum + (hash === 1285086138 ? 0 : hash === 3726719281 ? 2 : 3), 0)
  const vault = state.vault.includes(id)
  const bucketHash = id === postmaster ? postmasterBucket : vault ? 138197802 : row.bucket

  return {
    characterId: vault ? null : warlock,
    item: { data: { itemHash: row.hash, itemInstanceId: id, bucketHash, state: id === '1011' ? 1 : 0 } },
    instance: {
      data: {
        primaryStat: row.power ? { value: row.power } : undefined,
        damageType: row.damage,
        energy: armor ? { energyCapacity: 10, energyUsed: used, energyUnused: 10 - used } : undefined,
      },
    },
    stats: armor
      ? { data: { stats: { 91: { statHash: 91, value: row.power - 425 }, 92: { statHash: 92, value: 460 - row.power } } } }
      : undefined,
    sockets: { data: { sockets: state.sockets[id].map((plugHash) => ({ plugHash, isVisible: true, isEnabled: true })) } },
    reusablePlugs: { data: { plugs: Object.fromEntries(row.choices.map((options, index) => [index, options.map(plug)])) } },
  }
}

const profile = (state: Inventory, started: number): Profile => {
  const rows = Object.keys(gear).map((id) => ({ id, item: details(state, id) }))
  const items = (ids: string[]) => ({ items: ids.map((id) => details(state, id).item!.data!) })

  const goal = (objectiveHash: number, progress: number, completionValue: number) => ({
    objectiveHash,
    progress,
    completionValue,
    complete: progress >= completionValue,
  })

  return {
    profile: { data: { currentGuardianRank: 7, renewedGuardianRank: 7 } },
    characters: {
      data: { [warlock]: { characterId: warlock, classType: 2, light: 447, dateLastPlayed: new Date(started).toISOString() } },
    },
    profileRecords: {
      data: {
        records: {
          82: { state: 1 },
          83: { state: 4, objectives: [goal(93, 1, 2)] },
          84: { state: 0, objectives: [goal(94, 5, 5)] },
          85: { state: 4, objectives: [goal(95, 2, 3)] },
          86: { state: 4, objectives: [goal(96, 30, 50)] },
          87: { state: 4, objectives: [goal(97, 3, 5)] },
          97: { state: 4, objectives: [goal(98, 1, 2)] },
        },
      },
    },
    profileCollectibles: { data: { collectibles: { 88: { state: 1 } } } },
    characterProgressions: {
      data: {
        [warlock]: {
          quests: [{ questHash: 87, stepHash: 88, stepObjectives: [goal(95, 19, 21)] }],
          milestones: { 85: { milestoneHash: 85, activities: [{ activityHash: 86, challenges: [{ objective: goal(93, 1, 2) }] }] } },
        },
      },
    },
    characterPlugSets: { data: { [warlock]: { plugs: { 1: gear['1009'].choices.flat().map(plug) } } } },
    profileInventory: { data: items(state.vault) },
    characterInventories: { data: { [warlock]: items([...state.carried, postmaster]) } },
    characterEquipment: { data: { [warlock]: items(state.equipped) } },
    characterLoadouts: {
      data: {
        [warlock]: {
          loadouts: state.loadouts.map((slot, index) => ({
            nameHash: Object.keys(slot).length ? 90 : 2166136261,
            colorHash: 1,
            iconHash: 1,
            ...state.styles?.[index],
            items: Object.entries(slot).map(([itemInstanceId, plugItemHashes]) => ({ itemInstanceId, plugItemHashes })),
          })),
        },
      },
    },
    itemComponents: {
      reusablePlugs: { data: Object.fromEntries(rows.map(({ id, item }) => [id, item.reusablePlugs!.data!])) },
      instances: { data: Object.fromEntries(rows.map(({ id, item }) => [id, item.instance!.data!])) },
      stats: { data: Object.fromEntries(rows.filter(({ item }) => item.stats).map(({ id, item }) => [id, item.stats!.data!])) },
      sockets: { data: Object.fromEntries(rows.map(({ id, item }) => [id, item.sockets!.data!])) },
    },
  }
}

const move = (from: string[], to: string[], id: string) => {
  const index = from.indexOf(id)

  if (index < 0) throw new Error('Item unavailable in that demo location.')
  from.splice(index, 1)
  to.push(id)
}

const equip = (state: Inventory, ids: string[]) => {
  const slots = new Set<number>()

  for (const id of ids) {
    const bucket = gear[id]?.bucket

    if (!bucket || slots.has(bucket)) throw new Error('Choose one owned item per slot.')
    slots.add(bucket)
    if (state.equipped.includes(id)) continue
    const old = state.equipped.find((other) => gear[other].bucket === bucket)

    if (old) move(state.equipped, state.carried, old)
    move(state.carried, state.equipped, id)
  }

  return { equipResults: ids.map((itemInstanceId) => ({ itemInstanceId, equipStatus: 1 })) }
}

const apply = (state: Inventory, path: string, body: { characterId?: string }) => {
  if (body.characterId !== warlock) throw new Error('Unknown demo character.')
  const write = asWrite(path, body)

  switch (write?.path) {
    case actions.transfer: {
      const { itemId, transferToVault } = write.body

      if (gear[itemId]?.bucket === 3284755031) throw new Error('A subclass stays on its character.')
      if (transferToVault) move(state.carried, state.vault, itemId)
      else move(state.vault, state.carried, itemId)
      break
    }

    case actions.equip:
      return equip(state, write.body.itemIds)

    case actions.insertPlug: {
      const {
        itemId,
        plug: { socketIndex, plugItemHash },
      } = write.body

      if (
        (!state.equipped.includes(itemId) && !state.carried.includes(itemId)) ||
        !gear[itemId]?.choices[socketIndex]?.includes(plugItemHash) ||
        plugItemHash === lockedAspect
      ) {
        throw new Error('Unavailable demo socket option.')
      }

      state.sockets[itemId][socketIndex] = plugItemHash
      break
    }

    case actions.styleLoadout:

    case actions.snapshotLoadout: {
      const { nameHash, iconHash, colorHash, loadoutIndex } = write.body

      if (
        !demoPresets.loadoutNameHashes.includes(nameHash) ||
        !demoPresets.loadoutColorHashes.includes(colorHash) ||
        !demoPresets.loadoutIconHashes.includes(iconHash)
      )
        throw new Error('Invalid demo presets.')
      if (!state.loadouts[loadoutIndex]) throw new Error('Unknown slot.')
      if (write.path === actions.snapshotLoadout) state.loadouts[loadoutIndex] = snapshot(state)
      else if (!Object.keys(state.loadouts[loadoutIndex]).length) throw new Error('Empty slot.')
      ;(state.styles ??= {})[loadoutIndex] = { nameHash, iconHash, colorHash }
      break
    }

    case actions.equipLoadout: {
      const saved = state.loadouts[write.body.loadoutIndex]

      if (!saved || !Object.keys(saved).length) throw new Error('Empty slot.')
      for (const id of Object.keys(saved)) if (state.vault.includes(id)) move(state.vault, state.carried, id)
      equip(state, Object.keys(saved))
      Object.assign(state.sockets, structuredClone(saved))
      break
    }

    default:
      throw new Error('Unsupported sandbox action.')
  }

  return 0
}

// Deliberately has no network transport, Bungie secrets or fallback to the live client.
export class ReviewClient extends BungieClient {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly started: number,
    private readonly fullSlots: boolean,
    private readonly canWrite: boolean,
  ) {
    super()
  }

  async loadoutPresets() {
    return demoPresets
  }

  async request<T>(path: string, body?: object): Promise<T> {
    if (body) {
      if (!this.canWrite) throw new Error('Read-only demo session.')
      const state = await this.inventory()
      const result = apply(state, path, body)

      await this.storage.put('review', state)
      return result as T
    }

    if (path === '/User/GetMembershipsForCurrentUser/') {
      const displayName = 'Screeb Demo'

      return {
        bungieNetUser: { displayName },
        primaryMembershipId: member,
        destinyMemberships: [{ membershipId: member, membershipType: 3, displayName }],
      } as T
    }

    if (path === '/Destiny2/Milestones/') {
      return { 85: { milestoneHash: 85, activities: [{ activityHash: 86 }] } } as T
    }

    const manifest = path.match(/^\/Destiny2\/Manifest\/(\w+\/\d+)\/$/)

    if (manifest) return definitions.get(manifest[1]) as T
    const base = `/Destiny2/3/Profile/${member}/`

    if (path.startsWith(`${base}?components=`)) return profile(await this.inventory(), this.started) as T
    if (path.startsWith(`${base}Item/`)) return details(await this.inventory(), path.slice(base.length).split('/')[1]) as T
    throw new Error('Unavailable in the reviewer sandbox.')
  }

  private async inventory() {
    return (await this.storage.get<Inventory>('review')) ?? initialState(this.fullSlots)
  }
}
