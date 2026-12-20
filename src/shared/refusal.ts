// A request refused for a reason the caller can act on. The code says which kind, so nothing has to read the
// wording to find out.
export type RefusalCode = 'STALE_REVISION' | 'SLOT_UNAVAILABLE' | 'PERMISSION_REQUIRED'

export class Refusal extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(message)
  }
}
