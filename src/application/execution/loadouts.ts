import { Component } from '../../domain/components.ts'
import { actions } from '../../domain/actions.ts'
import { type BungieClient, BungieThrottle, type Membership, PendingProfile, ProfileReadError } from '../../domain/game.ts'
import { type GearProfile, itemDefinition, occupied, requireLoadout, subclassBucket, usableId } from '../../domain/inventory/inventory.ts'
import { type Journal, type Operation, dispatch, persist, recentSaves } from './operations.ts'
import { catalogName } from '../../domain/inventory/catalog.ts'
import { chooseStyle, describeStyle, elementOf } from '../../domain/loadouts/style.ts'
import tuning from '../tuning.json' with { type: 'json' }
import { delay } from '../../shared/runtime.ts'

const READBACK_RETRY_SECONDS = 15

export * from '../../domain/loadouts/style.ts'

export const saveStyle = async (
  client: BungieClient,
  profile: GearProfile,
  characterId: string,
  slot: number,
  journal?: Journal,
  selected: string[] = [],
) => {
  const row = requireLoadout(profile, characterId, slot)
  const recent = journal ? await recentSaves(journal) : []

  if (recent.some((op) => op.selection.slot === slot && (!occupied(row) || !op.completed)))
    throw new Error('A recent save reserves that slot. Verify it before choosing another empty slot.')
  const p = await client.loadoutPresets()
  const data = journal?.data

  if (data?.presets) {
    const validated = chooseStyle(p, row, [], undefined, {
      name: String(data.presets.nameHash),
      icon: String(data.presets.iconHash),
      color: String(data.presets.colorHash),
    })

    return validated
  }

  const list = profile.characterLoadouts!.data![characterId].loadouts

  const used = [
    ...list.filter((r, i) => i !== slot - 1 && occupied(r)).map((r) => r.nameHash),
    ...recent.filter((r) => r.selection.slot !== slot).flatMap((r) => r.presets?.nameHash ?? []),
  ]

  const all = [
    ...(profile.characterEquipment?.data?.[characterId]?.items ?? []),
    ...(profile.characterInventories?.data?.[characterId]?.items ?? []),
  ]

  const sub =
    all.find((i) => i.bucketHash === subclassBucket && selected.includes(i.itemInstanceId!)) ??
    profile.characterEquipment?.data?.[characterId]?.items.find((i) => i.bucketHash === subclassBucket)

  const subclass = sub && (catalogName(sub.itemHash) ?? (await client.definition(itemDefinition, sub.itemHash))?.displayProperties?.name)
  const theme = elementOf(subclass)

  if (sub && !subclass && !data?.selection.appearance?.name && (data?.selection.overwrite || !data?.selection.appearance?.preserve))
    throw new Error('Subclass data unavailable. Preview again or choose an explicit name.')
  const requested = data?.selection.expectedSubclass

  if (requested && ![subclass, theme].some((s) => s?.toLowerCase() === requested.toLowerCase()))
    throw new Error(`Expected ${requested} but found ${subclass ?? 'an unverified subclass'}. No snapshot was sent.`)

  const result = chooseStyle(
    p,
    row,
    used,
    theme,
    data?.selection.appearance,
    data?.selection.overwrite ? false : (data?.selection.appearance?.preserve ?? !theme),
  )

  if (data) data.presets = result
  return result
}

export const freshness = (profile: GearProfile, op: Operation) => {
  const time = Date.parse(profile.responseMintedTimestamp ?? '')
  const before = Date.parse(op.beforeMint ?? '')

  return {
    profileMintedAt: profile.responseMintedTimestamp,
    submittedAt: op.submittedAt,
    freshness: !Number.isFinite(time) ? 'unknown' : time <= before || time < (op.submittedAt ?? 0) ? 'stale' : 'newer',
  }
}

// Saved plugs are an unordered list. Match duplicates by multiplicity and
// never count a plug reported on a different copy of the same weapon.
export const savedEvidence = (op: Operation, profile: GearProfile) => {
  const { slot, characterId, sockets } = op.selection
  const row = requireLoadout(profile, characterId, slot!)

  if (!op.savedItems?.length || !op.savedItems.every((id) => row.items.some((i) => i.itemInstanceId === id)))
    return { conflict: occupied(row) ? 'The slot shows different items.' : 'The profile still shows an empty slot.' }
  if (
    op.presets &&
    (row.nameHash !== op.presets.nameHash || row.iconHash !== op.presets.iconHash || row.colorHash !== op.presets.colorHash)
  )
    return { conflict: 'The slot does not show the selected appearance yet.' }
  if (op.writes.save === 'sent' && op.beforeSnapshot === JSON.stringify(row))
    return { uncertain: 'The slot is unchanged and Bungie did not acknowledge the overwrite.' }
  const plugs = new Map(row.items.map((i) => [i.itemInstanceId, [...(i.plugItemHashes ?? [])]]))
  let confirmedPlugs = 0

  for (const s of sockets) {
    const installed = plugs.get(s.itemId)

    if (!row.items.find((i) => i.itemInstanceId === s.itemId)?.plugItemHashes?.length) continue
    const index = installed?.indexOf(s.plugHash) ?? -1

    if (index < 0) return { conflict: 'The slot does not show the selected plugs yet.' }
    installed!.splice(index, 1)
    confirmedPlugs++
  }

  return { readback: { itemIds: op.savedItems, confirmedPlugs, unreportedPlugs: sockets.length - confirmedPlugs } }
}

export const verifyLoadout = async (client: BungieClient, member: Membership, journal: Journal, poll = false) => {
  const op = journal.data
  const { characterId, slot } = op.selection

  if (!slot || !op.writes.save || !op.savedItems?.length) throw new Error('No submitted loadout change for this plan.')

  const base = {
    operationId: journal.id,
    characterId,
    slot,
    action: op.customization ? 'customize' : 'snapshot',
    appearance: op.presets && describeStyle(op.presets),
    expiresAt: op.expiresAt,
  }

  let observed: ReturnType<typeof freshness> | undefined
  let reason = 'Slot update has not appeared yet.'

  for (const wait of poll ? tuning.waitsMs.loadoutPoll : [0]) {
    if (wait) await delay(wait)

    try {
      const profile = await client.profile<GearProfile>(member, [Component.Characters, Component.CharacterLoadouts])

      observed = freshness(profile, op)

      if (observed.freshness === 'stale') {
        reason = 'The profile predates the change.'
        continue
      }

      const evidence = savedEvidence(op, profile)

      if (!evidence.readback) {
        reason = evidence.conflict ?? evidence.uncertain
        continue
      }

      if (!op.completed) {
        op.completed = true
        await persist(journal)
      }

      return {
        ...base,
        ...observed,
        outcome: 'confirmed' as const,
        saved: true,
        savedSlot: slot,
        detailStatus: evidence.readback.unreportedPlugs ? 'unverified' : 'verified',
        readback: evidence.readback,
      }
    } catch (error) {
      if (op.batchId && (error instanceof ProfileReadError || error instanceof PendingProfile || error instanceof BungieThrottle))
        throw error
      reason = error instanceof Error ? error.message : 'Verification unavailable.'
      break
    }
  }

  const acknowledged = op.writes.save === 'accepted'

  return {
    ...base,
    ...observed,
    outcome: acknowledged ? ('accepted' as const) : ('pending' as const),
    stage: 'readback',
    acknowledged,
    reason,
    retryAfterSeconds: READBACK_RETRY_SECONDS,
    next: 'Report the change as awaiting verification. Recheck with the operation ID using read-only verification. Do not send a second write.',
  }
}

export const customize = async (client: BungieClient, member: Membership, journal: Journal, preview: boolean) => {
  const op = journal.data
  const { characterId, slot, appearance } = op.selection

  if (!slot || !appearance || ![appearance.name, appearance.color, appearance.icon].some(Boolean))
    throw new Error('Choose a name, color or icon.')
  if (op.writes.save) return verifyLoadout(client, member, journal)
  const read = () => client.profile<GearProfile>(member, [Component.Characters, Component.CharacterLoadouts])
  const profile = await read()
  const row = requireLoadout(profile, characterId, slot)

  if (!occupied(row)) throw new Error('This slot is empty or has not refreshed yet. No change sent.')
  const ids = chooseStyle(await client.loadoutPresets(), row, [], undefined, appearance)

  if (preview)
    return {
      status: 'preview',
      slot,
      before: describeStyle(row),
      after: describeStyle(ids),
      itemIds: row.items.map((i) => i.itemInstanceId),
    }
  const fresh = await read()

  if (JSON.stringify(requireLoadout(fresh, characterId, slot)) !== JSON.stringify(row)) throw new Error('Slot changed. Preview again.')
  op.customization = true
  op.savedItems = row.items.map((i) => i.itemInstanceId).filter(usableId)
  op.presets = ids
  op.beforeMint = fresh.responseMintedTimestamp
  op.submittedAt = Date.now()

  try {
    await dispatch(client, journal, 'save', {
      path: actions.styleLoadout,
      body: {
        characterId,
        membershipType: member.membershipType,
        loadoutIndex: slot - 1,
        ...ids,
      },
    })
  } catch (error) {
    if (!op.writes.save) return { outcome: 'failed', reason: error instanceof Error ? error.message : 'Change declined.' }
  }

  return verifyLoadout(client, member, journal, true)
}
