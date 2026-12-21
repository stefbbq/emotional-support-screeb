import masterworks from '../../domain/builds/armorEnergy.json' with { type: 'json' }
import type { BungieClient, Definition } from '../../domain/game.ts'
import { type GearProfile, type Socket, itemDefinition } from '../../domain/inventory/inventory.ts'

// The first column of each masterwork row is the armor generation.
const ARMOR_2 = 2
const ARMOR_3 = 3
const MAX_ENERGY = 10

const rows: Record<number, number[]> = masterworks

type Energy = { energyCapacity: number; energyUsed: number }
type Change = { cost: number; delta: number }

export const energyReport = (energy: Energy | undefined, sockets: Socket[] | undefined, changes: Change[]) => {
  const removed = changes.reduce((sum, c) => sum + c.cost - c.delta, 0)
  const added = changes.reduce((sum, c) => sum + c.cost, 0)

  const known =
    energy &&
    Number.isInteger(energy.energyUsed) &&
    Number.isInteger(energy.energyCapacity) &&
    energy.energyCapacity > 0 &&
    energy.energyUsed >= removed &&
    energy.energyUsed <= energy.energyCapacity

  const after = known ? energy.energyUsed - removed + added : undefined
  const shortBy = after === undefined ? undefined : Math.max(0, after - energy!.energyCapacity)

  const evidence =
    sockets?.flatMap((s, index) =>
      s.plugHash && rows[s.plugHash] && s.isEnabled !== false && rows[s.plugHash][1] === energy?.energyCapacity
        ? [{ index, hash: s.plugHash }]
        : [],
    ) ?? []

  const active = evidence.length === 1 ? evidence[0] : undefined
  const generation = active ? (rows[active.hash][0] === ARMOR_3 ? 'Armor 3.0' : 'Armor 2.0') : 'unknown'

  return {
    generation,
    active,
    used: energy?.energyUsed,
    capacity: energy?.energyCapacity,
    removed,
    added,
    after,
    shortBy,
    guidance:
      shortBy === undefined
        ? 'Energy data incomplete. Inspect the piece before changing mods.'
        : !shortBy
          ? undefined
          : generation === 'Armor 3.0'
            ? 'Full mod energy. Masterworking will not add capacity. Use cheaper mods or another piece.'
            : `Reduce the mod cost by ${shortBy} or compare another owned piece.`,
  }
}

export const upgradeQuote = async (
  client: BungieClient,
  profile: GearProfile,
  def: Definition,
  report: ReturnType<typeof energyReport>,
) => {
  if (report.generation !== 'Armor 2.0' || !report.active || !report.shortBy || !report.after || report.after > MAX_ENERGY) return
  const { index, hash } = report.active
  const choices = def.sockets?.socketEntries?.[index]?.reusablePlugItems ?? []
  const steps = []

  for (let capacity = report.capacity! + 1; capacity <= report.after; capacity++) {
    const options = choices
      .map((o) => rows[o.plugItemHash])
      .filter((r) => r && r[0] === ARMOR_2 && r[1] === capacity && r[2] === rows[hash][2])

    if (options.length !== 1) return
    steps.push({ capacity, requirement: options[0][3] })
  }

  const offer = {
    targetCapacity: report.after,
    steps: steps.map((s) => s.capacity),
    inGameOnly: true,
    next: 'Choose a free revision or upgrade this piece in game. Refresh and preview again before applying. Screeb cannot spend materials.',
  }

  const totals = new Map<number, number>()
  const unknown = { ...offer, cost: 'unknown' as const }

  const requirements = await Promise.all(
    steps.map((s) => (s.requirement ? client.definition('DestinyMaterialRequirementSetDefinition', s.requirement) : undefined)),
  )

  for (const def of requirements) {
    if (!def?.materials?.length) return unknown

    for (const m of def.materials) {
      if (!m.countIsConstant || m.hasVirtualStackSize || !Number.isInteger(m.count) || m.count < 0 || !m.deleteOnAction) return unknown
      totals.set(m.itemHash, (totals.get(m.itemHash) ?? 0) + m.count)
    }
  }

  const cost = await Promise.all(
    [...totals].map(async ([itemHash, required]) => {
      const currency = profile.profileCurrencies?.data?.items.filter((i) => i.itemHash === itemHash)
      const stacks = currency?.length ? currency : profile.profileInventory?.data?.items.filter((i) => i.itemHash === itemHash)

      const available =
        stacks?.length && stacks.every((i) => Number.isFinite(i.quantity)) ? stacks.reduce((n, i) => n + i.quantity!, 0) : undefined

      const name = (await client.definition(itemDefinition, itemHash))?.displayProperties?.name

      return { itemHash, name, required, available, shortBy: available === undefined ? undefined : Math.max(0, required - available) }
    }),
  )

  return { ...offer, cost }
}
