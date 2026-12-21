import { Refusal } from '../../shared/refusal.ts'

const PROPOSAL_TTL_MS = 900_000
const MAX_PROPOSALS = 16

// An unapproved proposal is a short-lived convenience, never a write authorization.
// Keep the original inputs in the result so a cold instance can re-preview them.
export class ProposalCache {
  private readonly values = new Map<string, { expires: number; grant: number; inputs: Record<string, unknown> }>()
  clear() {
    this.values.clear()
  }
  forGrant(grant: number) {
    return {
      remember: (inputs: Record<string, unknown>) => {
        const now = Date.now()

        for (const [id, value] of this.values) if (value.expires <= now) this.values.delete(id)
        if (this.values.size >= MAX_PROPOSALS) this.values.delete(this.values.keys().next().value!)
        const id = crypto.randomUUID()

        this.values.set(id, { grant, expires: now + PROPOSAL_TTL_MS, inputs: structuredClone(inputs) })
        return id
      },
      resolve: (id: string) => {
        const value = this.values.get(id)

        if (!value || value.grant !== grant || value.expires <= Date.now())
          throw new Refusal('STALE_REVISION', 'Proposal expired. Preview the original build inputs again.')
        return structuredClone(value.inputs)
      },
    }
  }
}
