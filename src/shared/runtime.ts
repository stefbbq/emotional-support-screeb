export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
export const AES_GCM_IV_BYTES = 12
const HEX_RADIX = 16
const HEX_DIGITS_PER_BYTE = 2

export const hex = (bytes: Uint8Array) => Array.from(bytes, (n) => n.toString(HEX_RADIX).padStart(HEX_DIGITS_PER_BYTE, '0')).join('')
export const message = (error: unknown) => (error instanceof Error ? error.message : 'Bungie did not confirm the action.')

export const digest = async (value: unknown) => {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))))
}

// A stable, URL-safe identifier for a JSON value.
export const fingerprint = async (value: unknown) => Buffer.from(await digest(value)).toString('base64url')

// The origin this server is published at.
export const siteOrigin = (env: { MCP_RESOURCE: string }) => new URL(env.MCP_RESOURCE).origin
