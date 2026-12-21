export const MAX_PREVIEW_BUILDS = 10
export const MAX_SOCKET_CHANGES = 60
// One item for each gear slot, the subclass and the artifact.
export const MAX_BUILD_ITEMS = 10

// One item per slot and one destination per build. These checks do not need
// a player profile and must run before fetching definitions or simulating moves.
export const validateDestinations = (builds: readonly { itemIds: string[]; slot?: number; overwrite: boolean }[]) => {
  if (!builds.length || builds.length > MAX_PREVIEW_BUILDS) throw new Error('Preview one to ten builds.')
  const explicit = builds.flatMap((b) => (b.slot ? [b.slot] : []))

  if (new Set(explicit).size !== explicit.length) throw new Error('Choose a different slot for each build.')

  for (const [i, input] of builds.entries()) {
    if (input.overwrite && !input.slot) throw new Error('Specify the exact slot for an overwrite.')
    if (new Set(input.itemIds).size !== input.itemIds.length) throw new Error(`Duplicate item in build ${i + 1}`)
  }

  return explicit
}
