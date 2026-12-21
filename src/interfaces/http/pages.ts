import { HTTP_OK, HTTP_SEE_OTHER } from '../../shared/http.ts'
import { appName } from '../../shared/brand.ts'
import type { SiteAccount } from './onboarding.ts'
import accountShell from './pages/account.html'
import consentShell from './pages/consent.html'
import landingShell from './pages/landing.html'
import noticeShell from './pages/notice.html'
import privacyShell from './pages/privacy.html'
import reviewShell from './pages/review.html'
import setupShell from './pages/setup.html'
import supportShell from './pages/support.html'
import termsShell from './pages/terms.html'

// The pages are built from dashboard/src/site as plain HTML. Each marks what a response fills in:
//   data-text="key"            the text becomes the element's content
//   data-value="key"           the text becomes the element's value
//   data-if="flag"             the element stays only when the flag is set
//   data-on="attribute:flag"   the element gains the attribute when the flag is set
type Fill = { text?: Record<string, string>; flags?: Array<string | false> }
type Delivery = { status?: number; headers?: Headers; consentRedirect?: URL }

const securityHeaders = (delivery: Delivery) => {
  const headers = new Headers(delivery.headers)
  const formTargets = delivery.consentRedirect ? ` https://www.bungie.net ${delivery.consentRedirect.origin}` : ''

  headers.set('Content-Type', 'text/html; charset=utf-8')
  headers.set('Cache-Control', 'no-store')
  // Keep the Origin on same-site consent form posts, without sending the request URL to a client.
  headers.set('Referrer-Policy', delivery.consentRedirect ? 'same-origin' : 'no-referrer')
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'self'; img-src 'self'; script-src 'self'; frame-ancestors 'none'; form-action 'self'${formTargets}; base-uri 'none'`,
  )
  return headers
}

// Reads a marker and removes it, so no marker reaches the browser.
const take = (element: Element, marker: string) => {
  const value = element.getAttribute(marker) ?? ''

  element.removeAttribute(marker)
  return value
}

// The rewriter escapes text content in full, but only the quotes of an attribute value.
const attribute = (value: string) => value.replaceAll('&', '&amp;')

const render = (shell: string, fill: Fill = {}, delivery: Delivery = {}) => {
  const text = fill.text ?? {}
  const flags = new Set(fill.flags)

  return new HTMLRewriter()
    .on('[data-if]', {
      element: (element) => {
        if (!flags.has(take(element, 'data-if'))) element.remove()
      },
    })
    .on('[data-on]', {
      element: (element) => {
        const [attribute, flag] = take(element, 'data-on').split(':')

        if (flags.has(flag)) element.setAttribute(attribute, '')
      },
    })
    .on('[data-text]', { element: (element) => void element.setInnerContent(text[take(element, 'data-text')] ?? '') })
    .on('[data-value]', { element: (element) => void element.setAttribute('value', attribute(text[take(element, 'data-value')] ?? '')) })
    .transform(new Response(shell, { status: delivery.status ?? HTTP_OK, headers: securityHeaders(delivery) }))
}

export const landingPage = (signedIn: boolean, configured: boolean) => {
  return render(landingShell, { flags: [signedIn ? 'signedIn' : configured ? 'signIn' : 'unconfigured'] })
}

export const setupPage = (account: string, resource: string) => {
  const stdioConfig = JSON.stringify(
    {
      mcpServers: {
        screeb: {
          command: 'npx',
          args: ['-y', 'mcp-remote', resource, '--transport', 'http-only'],
        },
      },
    },
    null,
    2,
  )

  return render(setupShell, { text: { account, resource, stdioConfig } })
}

export const accountPage = (account: SiteAccount, hasLoot: boolean) => {
  return render(accountShell, { text: { account: account.name, nonce: account.nonce }, flags: [hasLoot ? 'loot' : 'noLoot'] })
}

export const reviewPage = (resource: string) => render(reviewShell, { text: { resource } })

export const consentPage = (client: string, handle: string, headers: Headers, callback: URL, review: boolean, live: boolean) => {
  return render(
    consentShell,
    { text: { client, handle, host: callback.host }, flags: [review && 'review', !live && 'offline'] },
    { headers, consentRedirect: callback },
  )
}

export const supportPage = (resource: string) => render(supportShell, { text: { resource } })
export const termsPage = () => render(termsShell)
export const privacyPage = () => render(privacyShell)

export const noticePage = (title: string, message: string, status: number, options: { headers?: Headers; siteSignIn?: boolean } = {}) => {
  return render(
    noticeShell,
    {
      text: { title: title ? `${title} · ${appName}` : appName, heading: title, message },
      flags: [options.siteSignIn ? 'signIn' : 'home'],
    },
    { status, headers: options.headers },
  )
}

export const redirect = (location: string, headers = new Headers()) => {
  headers.set('Location', location)
  headers.set('Cache-Control', 'no-store')
  headers.set('Referrer-Policy', 'no-referrer')
  return new Response(null, { status: HTTP_SEE_OTHER, headers })
}
