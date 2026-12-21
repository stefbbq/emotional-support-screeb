import { StartServer, createHandler } from '@solidjs/start/server'
import type { ComponentProps, JSX } from 'solid-js'
import { Dynamic, NoHydration, ssr } from 'solid-js/web'

import { Document } from './site/Document'
import { pageAt } from './site/names.ts'
import { pages } from './site/pages.ts'

const docType = ssr('<!doctype html>') as unknown as JSX.Element

const dashboardDocument: ComponentProps<typeof StartServer>['document'] = (props) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width,initial-scale=1" />
      <meta name="robots" content="noindex, nofollow" />
      <meta name="theme-color" content="#110f19" />
      <link rel="icon" href="/assets/screeb.svg" />
      <title>Queue health · Screeb</title>
      {props.assets}
    </head>
    <body>
      <div id="app">{props.children}</div>
      {props.scripts}
    </body>
  </html>
)

// A site page is plain HTML: no hydration markers, no client script and none of the dashboard's assets.
const SitePage = (props: { name: keyof typeof pages }) => {
  const { view, ...frame } = pages[props.name]

  return (
    <NoHydration>
      {docType}
      <Document {...frame}>
        <Dynamic component={view} />
      </Document>
    </NoHydration>
  )
}

export default createHandler((event) => {
  const name = pageAt(new URL(event.request.url).pathname)

  // The dashboard is rendered at the top level, where the client expects to find it when it takes over.
  return name ? <SitePage name={name} /> : <StartServer document={dashboardDocument} />
})
