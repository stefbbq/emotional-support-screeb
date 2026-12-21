import type { JSX } from 'solid-js'

import { appName } from '../../../src/shared/brand.ts'

export type Frame = {
  // Shown before the app name in the browser tab.
  title?: string
  // The Worker writes the tab title for each response.
  titleSlot?: boolean
  landing?: boolean
  copyUrl?: boolean
}

// The frame every site page shares. It loads no client script of its own, so the page stays inside the site's content policy.
export const Document = (props: Frame & { children: JSX.Element }) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="theme-color" content="#100d17" />
      <title data-text={props.titleSlot ? 'title' : undefined}>{props.title ? `${props.title} · ${appName}` : appName}</title>
      <link rel="icon" type="image/png" sizes="512x512" href="/favicon.png" />
      <link rel="icon" type="image/svg+xml" sizes="any" href="/assets/screeb.svg" />
      <link rel="stylesheet" href="/assets/screeb.css" />
      {props.copyUrl && <script src="/assets/copyUrl.js" defer />}
    </head>
    <body>
      <header class="site-header wrap">
        <a class="brand" href="/">
          <img src="/assets/screeb.svg" alt="" width="34" height="34" />
          {appName}
        </a>
        <nav aria-label="Main navigation">
          <a href="/privacy">Privacy</a>
        </nav>
      </header>
      <main class={props.landing ? 'wrap landing' : 'wrap'}>{props.children}</main>
    </body>
  </html>
)
