import type { VaultMove } from '../planning/vault.ts';
import type { planBuildSockets, writeBuildSockets } from './change-sockets.ts';
import type { equipBuild } from './equip.ts';
import type { describeStyle, saveStyle } from './loadouts.ts';
import type { Operation } from './operations.ts';
import type { checkEquipped } from './save.ts';
import type { simulateSwaps } from './swaps.ts';

// A value of one field across a union whose members do not all have it.
type Field<U, K extends PropertyKey> = U extends unknown ? K extends keyof U ? U[K] : never : never;
type Equipment = Awaited<ReturnType<typeof equipBuild>>;
type SocketPlan = Awaited<ReturnType<typeof planBuildSockets>>;
type SocketWrites = Awaited<ReturnType<typeof writeBuildSockets>>;
type Verification = Awaited<ReturnType<typeof checkEquipped>>;
type Style = Awaited<ReturnType<typeof saveStyle>>;
type Problem = NonNullable<Field<Equipment, 'problems'>>[number] | SocketPlan['problems'][number];

// What one pass over a build can report. A pass does as much as it safely can and then says where it stopped.
// The detail each stage adds (transfers, installed plugs and so on) rides along for the caller to show.
interface Report {
  stage?: string;
  slot?: number;
  reason?: string;
  error?: string;
  writes?: Operation['writes'];
  // Why the pass could not go on.
  problems?: Problem[];
  proposedMoves?: VaultMove[];
  armor?: SocketPlan['armor'];
  unavailable?: SocketPlan['plan'];
  failed?: Field<SocketWrites, 'failed'>;
  // Socket progress.
  pendingSockets?: number;
  remainingSockets?: number;
  changedSockets?: number;
  priorSocketRead?: boolean;
  // Present once the snapshot was sent and read back.
  freshness?: string;
  profileMintedAt?: string;
  readback?: { itemIds: string[]; confirmedPlugs: number; unreportedPlugs: number };
  verification?: Verification;
}

// The plan as it would run. Nothing was sent.
export interface Preview extends Report {
  status: 'preview';
  gear: (NonNullable<Field<Equipment, 'plan'>>[number] & { replaces?: string })[];
  sockets: SocketPlan['plan'];
  vaultMoves?: VaultMove[];
  releaseFirst?: Field<Equipment, 'release'>;
  before?: ReturnType<typeof describeStyle>;
  sourceChanges: NonNullable<Awaited<ReturnType<typeof simulateSwaps>>['changes']>;
  substitutions?: NonNullable<Operation['gearPlan']>['substitutions'];
  emptySlots?: number[];
  presets?: Style;
  appearance?: ReturnType<typeof describeStyle>;
}

// Bungie's data has not caught up. Run the same plan again after the delay. Nothing may be repeated.
export interface Waiting extends Report {
  status: 'continue';
  waitingForReadback: true;
  retryAfterMs: number;
  snapshotSent: false;
  next: string;
}

// This pass made progress and the next can start at once.
export interface Advanced extends Report {
  status: 'continue';
  waitingForReadback?: undefined;
  sourceChanges?: Preview['sourceChanges'];
  equipped?: boolean;
}

// The pass ended: saved and read back, applied without a slot, stopped, or sent and awaiting readback.
export interface Ended extends Report {
  status: 'saved' | 'applied' | 'blocked' | 'accepted' | 'pending';
}

export type StepResult = Preview | Waiting | Advanced | Ended;

export function isWaiting(result: StepResult): result is Waiting {
  return result.status === 'continue' && result.waitingForReadback === true;
}
