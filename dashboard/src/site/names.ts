export const pageNames = ['landing', 'setup', 'account', 'review', 'consent', 'support', 'terms', 'privacy', 'notice'] as const
export type PageName = (typeof pageNames)[number]

// Where the build prerenders each page. The Worker serves the results at the site's own addresses.
const PREFIX = '/site/'

export const pagePath = (name: PageName) => `${PREFIX}${name}/`

export const pageAt = (path: string) => pageNames.find((name) => path === pagePath(name) || path === pagePath(name).slice(0, -1))
