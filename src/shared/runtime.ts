export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
export const AES_GCM_IV_BYTES = 12
const HEX_RADIX = 16
const HEX_DIGITS_PER_BYTE = 2

export const hex = (bytes: Uint8Array) => Array.from(bytes, (n) => n.toString(HEX_RADIX).padStart(HEX_DIGITS_PER_BYTE, '0')).join('')
export const message = (error: unknown) => (error instanceof Error ? error.message : 'Bungie did not confirm the action.')
