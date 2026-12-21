// The state one step of applying a build works from, and the replies every stage of it can give.
import { Component } from '../../domain/components.ts'
import type { BungieClient, Membership } from '../../domain/game.ts'
import { type GearProfile, inventoryComponents } from '../../domain/inventory/inventory.ts'
import { armorMod } from '../planning/armor.ts'
import type { SpacePreferences } from '../planning/vault.ts'
import type { Journal, Selection } from './operations.ts'
import { type checkEquipped, saveBuild } from './save.ts'
import { socketKey } from './socketChecks.ts'
import type { Ended, StepResult, Waiting } from './step.ts'

const RETRY_AFTER_MS = 2_000
const LONG_DEADLINE_MS = 24_000
const SHORT_DEADLINE_MS = 12_000

export type Run = ReturnType<typeof openRun>

export const openRun = (
  client: BungieClient,
  membership: Membership,
  args: Selection & { preview: boolean },
  journal: Journal,
  byId: boolean,
  planning?: SpacePreferences,
) => {
  // Background slices are independent of the MCP request timeout. Keep
  // checking cancellation and approval at each journaled mutation.
  const deadline = Date.now() + (journal.data.batchId && !args.preview ? LONG_DEADLINE_MS : SHORT_DEADLINE_MS)
  const { characterId, sockets, slot, overwrite, preview } = args
  const itemIds = [...(journal.data.gearPlan?.itemIds ?? args.itemIds)]
  const writes = journal.data.writes
  const expected = { itemIds, sockets }
  const blocked = (stage: string, reason: string): Ended => ({ status: 'blocked', stage, reason, writes })

  const waiting = (stage: string, pendingSockets = 0, detail?: string, priorSocketRead = false): Waiting => ({
    priorSocketRead,
    status: 'continue',
    stage,
    slot,
    waitingForReadback: true,
    retryAfterMs: RETRY_AFTER_MS,
    pendingSockets,
    remainingSockets: sockets.filter((s) => !writes[socketKey(s)] && journal.data.previousPlugs?.[socketKey(s)] !== s.plugHash).length,
    reason:
      detail ??
      (pendingSockets
        ? `Checking ${pendingSockets}${pendingSockets === 1 ? ' pending socket change.' : ' pending socket changes.'}`
        : 'Waiting for equipped gear to match the requested items. No snapshot sent.'),
    snapshotSent: false,
    next: 'Continue this same plan after the indicated delay. Do not repeat writes or start a new plan.',
  })

  const waitingOnSockets = (verification?: Awaited<ReturnType<typeof checkEquipped>>) =>
    verification &&
    !verification.missingItems.length &&
    !verification.inactiveSockets.length &&
    verification.wrongSockets.length &&
    verification.wrongSockets.every(
      (s) =>
        (writes[socketKey(s)] && journal.data.previousPlugs?.[socketKey(s)] === s.observed) ||
        (s.observed !== null && journal.data.socketHistory?.[socketKey(s)]?.includes(s.observed)),
    )

  const save = async (initial?: GearProfile): Promise<StepResult> => {
    const result = await saveBuild(client, membership, characterId, slot!, overwrite, expected, journal, initial)

    if (result.outcome === 'waiting') return waiting('verify', 0, result.reason)
    if (
      !writes.save &&
      journal.data.batchId &&
      result.verification?.inactiveSockets.length &&
      result.verification.inactiveSockets.every((s) => writes[socketKey(s)])
    )
      return waiting(
        'verify',
        result.verification.inactiveSockets.length,
        'Checking whether the inserted sockets are active. No snapshot sent.',
      )
    if (!writes.save && result.outcome === 'failed' && waitingOnSockets(result.verification))
      return waiting(
        'verify',
        result.verification!.wrongSockets.length,
        undefined,
        result.verification!.wrongSockets.some(
          (s) => s.observed != null && journal.data.socketHistory?.[socketKey(s)]?.includes(s.observed),
        ),
      )
    return {
      status: result.outcome === 'confirmed' ? 'saved' : result.outcome === 'failed' ? 'blocked' : result.outcome,
      stage: 'save',
      ...result,
    }
  }

  const read = () =>
    client.profile<GearProfile>(
      membership,
      [
        ...inventoryComponents,
        Component.CharacterLoadouts,
        Component.ItemSockets,
        ...(preview && sockets.some((s) => armorMod(s.plugHash))
          ? [Component.ProfileCurrencies, Component.ItemInstances, Component.ItemStats]
          : []),
      ],
      preview ? 'approval' : undefined,
    )

  // Never poll a faster equipment endpoint while transfers, a replacement
  // or a refused item still require a full inventory. That would keep moving
  // the timestamp ahead of the inventory we need in order to make progress.
  // Character/profile plug sets come back with ItemSockets (305).
  // Gear-only checks omit them, but both socket execution paths need them.
  const equipComponents = sockets.length
    ? [
        Component.Characters,
        Component.CharacterEquipment,
        Component.CharacterLoadouts,
        Component.ItemSockets,
        Component.ItemInstances,
        Component.ItemReusablePlugs,
      ]
    : [Component.Characters, Component.CharacterEquipment, Component.CharacterLoadouts]

  return {
    client,
    membership,
    args,
    journal,
    byId,
    planning,
    deadline,
    characterId,
    sockets,
    slot,
    overwrite,
    preview,
    itemIds,
    writes,
    expected,
    blocked,
    waiting,
    waitingOnSockets,
    save,
    read,
    equipComponents,
  }
}
