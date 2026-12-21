import type { Component } from 'solid-js'

import type { Frame } from './Document'
import type { PageName } from './names.ts'
import { Account } from './pages/Account'
import { Consent } from './pages/Consent'
import { Landing } from './pages/Landing'
import { Notice } from './pages/Notice'
import { Privacy } from './pages/Privacy'
import { Review } from './pages/Review'
import { Setup } from './pages/Setup'
import { Support } from './pages/Support'
import { Terms } from './pages/Terms'

export const pages: Record<PageName, Frame & { view: Component }> = {
  landing: { view: Landing, landing: true },
  setup: { view: Setup, title: 'MCP setup', copyUrl: true },
  account: { view: Account, title: 'Manage Screeb data' },
  review: { view: Review, title: 'Reviewer sandbox' },
  consent: { view: Consent, title: 'Approve MCP access' },
  support: { view: Support, title: 'Support' },
  terms: { view: Terms, title: 'Terms of use' },
  privacy: { view: Privacy, title: 'Privacy' },
  notice: { view: Notice, titleSlot: true },
}
