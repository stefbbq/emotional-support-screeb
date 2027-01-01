// The last stage of applying a build: write the socket changes, then save or verify.
import type { GearProfile } from '../../domain/inventory/inventory.ts'
import { delay } from '../../shared/runtime.ts'
import { armorMod } from '../planning/armor.ts'
import tuning from '../tuning.json' with { type: 'json' }
import type { Run } from './buildRun.ts'
import { writeBuildSockets } from './changeSockets.ts'
import { started } from './equipment.ts'
import type { planBuildSockets } from './planSockets.ts'
import { checkEquipped } from './save.ts'
import { socketKey } from './socketChecks.ts'
import type { StepResult } from './step.ts'

// Socket writes allowed in one step: a direct build by item id, or one pass of a queued build.
const DIRECT_SOCKET_WRITES = 20
const QUEUED_SOCKET_WRITES = 3

// Names the first socket that cannot be changed and why, for the player.
export const socketProblem = (prepared: Awaited<ReturnType<typeof planBuildSockets>>) => {
  const p = prepared.problems[0]
  const denied = prepared.plan.find((c) => !c.alreadyInstalled && c.canInsert === false)
  const issue = p ?? denied

  if (!issue) return 'Check socket prerequisites before resuming.'
  const name = ('name' in issue && issue.name) || `Item ${issue.itemId}`
  const position = 'socketIndex' in issue ? ` socket ${issue.socketIndex}` : ''
  const plug = 'plugHash' in issue ? (armorMod(issue.plugHash)?.name ?? String(issue.plugHash)) : ''

  return `${name + position + (plug ? ` (${plug})` : '')}. ${p?.reason ?? 'Bungie reports this option is blocked.'}`
}

export const checkSocketSources = (
  run: Run,
  prepared: Awaited<ReturnType<typeof planBuildSockets>>,
  live: GearProfile,
): StepResult | undefined => {
  const { journal, writes, waiting, blocked } = run
  const previous = journal.data.previousPlugs

  if (!previous) return

  for (const p of prepared.plan) {
    const key = socketKey(p)

    if (p.alreadyInstalled || writes[key] || previous[key] === p.previousPlug) continue
    const label = `${p.name ?? `Item ${p.itemId}`} socket ${p.socketIndex}`
    const reported = live.itemComponents?.sockets?.data?.[p.itemId]?.sockets[p.socketIndex]

    // A previous slot can be confirmed before GetItem catches up. Require
    // agreement on a later pass, never authorize a change from a conflict.
    if (journal.data.batchId && reported && (reported.plugHash ?? null) !== p.previousPlug)
      return waiting('sockets', 0, `${label} has conflicting readings. Checking again before changing it.`)
    const describe = (hash?: number | null) => armorMod(hash)?.name ?? (hash ? String(hash) : 'empty')

    return blocked(
      'sockets',
      `${label} changed since preview. Expected ${describe(previous[key])}, found ${describe(
        p.previousPlug,
      )}. Preview again before applying ${describe(p.plugHash)}.`,
    )
  }
}

export const finishSockets = async (
  run: Run,
  prepared: Awaited<ReturnType<typeof planBuildSockets>>,
  profile: GearProfile,
  needsEquip: boolean,
): Promise<StepResult> => {
  const { client, membership, characterId, journal, byId, deadline, writes, slot, sockets, expected } = run
  const { blocked, waiting, waitingOnSockets, save, read } = run

  if (prepared.lagging) return waiting('sockets', 0, prepared.lagging, true)
  if (!prepared.ready || prepared.plan.some((p) => !p.alreadyInstalled && p.canInsert === false))
    return { ...blocked('sockets', socketProblem(prepared)), problems: prepared.problems }
  const conflict = checkSocketSources(run, prepared, profile)

  if (conflict) return conflict
  if (prepared.pending.some((p) => p.sent === 'sent')) return waiting('sockets', prepared.pending.length)

  const changed = await writeBuildSockets(
    client,
    membership,
    characterId,
    prepared.plan,
    byId ? DIRECT_SOCKET_WRITES : QUEUED_SOCKET_WRITES,
    deadline,
    journal,
  )

  if ('failed' in changed && writes[socketKey(changed.failed)] === 'sent') return waiting('sockets', prepared.pending.length + 1)
  if ('failed' in changed) return { status: 'blocked', stage: 'sockets', ...changed }
  if (changed.waitingForEnergy)
    return {
      ...waiting('sockets', changed.waitingForEnergy, 'Checking that lower-cost mods have freed energy before inserting dependent mods.'),
      changedSockets: changed.installed.length,
    }
  if (prepared.pending.length && !changed.remaining)
    return { ...waiting('sockets', prepared.pending.length), changedSockets: changed.installed.length }

  if (changed.remaining || (changed.installed.length && Date.now() >= deadline)) {
    return {
      status: 'continue',
      stage: changed.remaining ? 'sockets' : 'verify',
      changedSockets: changed.installed.length,
      remainingSockets: changed.remaining,
      slot,
    }
  }

  if (slot !== undefined) {
    if (journal.data.batchId) journal.data.verifyOnly = true
    return save(!needsEquip && !sockets.length && journal.data.batchId ? profile : undefined)
  }

  let verification = await checkEquipped(client, membership, profile, characterId, expected)

  for (const wait of tuning.waitsMs.equipRecheck) {
    if (verification.matches && !verification.inactiveSockets.length) break
    await delay(wait)
    verification = await checkEquipped(client, membership, await read(), characterId, expected)
  }

  if (verification.missingItems.length && started(journal.data, characterId)) return waiting('equipment')
  if (waitingOnSockets(verification)) return waiting('verify', verification.wrongSockets.length)
  return { status: verification.matches && !verification.inactiveSockets.length ? 'applied' : 'blocked', stage: 'verify', verification }
}
