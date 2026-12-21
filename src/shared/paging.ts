export type PageRequest = { offset: number; limit: number }

export const pageOf = <T>(rows: readonly T[], { offset, limit }: PageRequest) => rows.slice(offset, offset + limit)

// Where the next page starts, or null after the last one.
export const nextOffset = (total: number, { offset, limit }: PageRequest) => (offset + limit < total ? offset + limit : null)

export const page = <T>(rows: readonly T[], request: PageRequest) => {
  return { total: rows.length, items: pageOf(rows, request), nextOffset: nextOffset(rows.length, request) }
}
