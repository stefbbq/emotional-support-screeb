type Fold = { (text: string): string; (text: string | undefined): string | undefined }

// Lowercases and straightens curly apostrophes, so a name a player types matches the name in the game data.
export const fold: Fold = (text?: string) => text?.toLowerCase().replaceAll('’', "'") as string

// The folded text without surrounding space. Absent text becomes the empty string.
export const normalize = (text?: string) => fold(text ?? '').trim()

// Whether the text contains the query, ignoring case and apostrophe style. No query matches everything.
export const matches = (text: string, query?: string) => !query || fold(text).includes(fold(query))
