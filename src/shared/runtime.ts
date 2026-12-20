export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
export const message = (error: unknown) => (error instanceof Error ? error.message : 'Bungie did not confirm the action.')
