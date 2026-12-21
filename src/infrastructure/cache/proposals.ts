import { Refusal } from '../../shared/refusal.ts'

const PROPOSAL_TTL_MS = 900_000
const MAX_PROPOSALS = 16

type Inputs = Record<string, unknown>
type Proposal = { expires: number; grant: number; inputs: Inputs }
type Proposals = Map<string, Proposal>

const dropExpired = (values: Proposals, now: number) => {
  for (const [id, value] of values) if (value.expires <= now) values.delete(id)
}

const remember = (values: Proposals, grant: number, inputs: Inputs) => {
  const now = Date.now()

  dropExpired(values, now)
  if (values.size >= MAX_PROPOSALS) values.delete(values.keys().next().value!)

  const id = crypto.randomUUID()

  values.set(id, { grant, expires: now + PROPOSAL_TTL_MS, inputs: structuredClone(inputs) })

  return id
}

const resolve = (values: Proposals, grant: number, id: string) => {
  const value = values.get(id)

  if (!value || value.grant !== grant || value.expires <= Date.now())
    throw new Refusal('STALE_REVISION', 'Proposal expired. Preview the original build inputs again.')

  return structuredClone(value.inputs)
}

// An unapproved proposal is a short-lived convenience, never a write authorization.
// Keep the original inputs in the result so a cold instance can re-preview them.
export const createProposals = () => {
  const values: Proposals = new Map()

  return {
    clear: () => values.clear(),
    forGrant: (grant: number) => ({
      remember: (inputs: Inputs) => remember(values, grant, inputs),
      resolve: (id: string) => resolve(values, grant, id),
    }),
  }
}
