import { AuthorizationError } from '@cloudflare/workers-oauth-provider'

import { HTTP_BAD_REQUEST, HTTP_FORBIDDEN, HTTP_METHOD_NOT_ALLOWED, HTTP_NOT_FOUND, HTTP_SERVICE_UNAVAILABLE } from '../shared/http.ts'
import { opsPaths } from '../application/ops/contracts.ts'
import { BungieGrantExpired } from '../infrastructure/bungie/bungie.ts'
import { usageName } from '../infrastructure/storage/usage.ts'
import { dashboardData } from '../interfaces/http/dashboard.ts'
import {
  beginSiteSignIn,
  bungieCallback,
  clearSiteAccount,
  finishSiteSignIn,
  isSiteSignIn,
  readSiteAccount,
} from '../interfaces/http/onboarding.ts'
import { landingPage, noticePage, privacyPage, redirect, reviewPage, setupPage, supportPage, termsPage } from '../interfaces/http/pages.ts'
import { deletionUnconfirmed, manageData } from './account.ts'
import { decideConsent, finishConsent, showConsent, whenConfigured } from './consent.ts'
import { type Env, type Handler, bungieReady, reviewEnabled } from './env.ts'

const siteReady = (env: Env) => bungieReady(env) && Boolean(env.ONBOARDING_SESSION_KEY)

const home: Handler = async (request, env) => landingPage(Boolean(await readSiteAccount(request, env)), siteReady(env))

const setup: Handler = async (request, env) => {
  const account = await readSiteAccount(request, env)

  return account ? setupPage(account.name, env.MCP_RESOURCE) : redirect('/')
}

const signIn: Handler = async (_request, env, url) => {
  if (!siteReady(env)) return noticePage('Sign-in unavailable', 'Bungie sign-in is being configured.', HTTP_SERVICE_UNAVAILABLE)
  const started = await beginSiteSignIn(env, url.searchParams.get('next') === 'dashboard')

  return redirect(started.url, started.headers)
}

const signOut: Handler = (request, _env, url) =>
  request.headers.get('Origin') === url.origin
    ? redirect('/', clearSiteAccount())
    : new Response('Origin not allowed', { status: HTTP_FORBIDDEN })

const finishSignIn: Handler = async (request, env, url) => {
  const signedIn = await finishSiteSignIn(request, url, env)

  if (signedIn.status === 'signed-in') return redirect(signedIn.dashboard ? '/dashboard/' : '/setup', signedIn.headers)
  if (signedIn.status === 'cancelled')
    return noticePage('Sign-in canceled', 'You can restart Bungie sign-in when you’re ready.', HTTP_BAD_REQUEST, {
      headers: signedIn.headers,
      siteSignIn: true,
    })
  return noticePage('Sign-in expired', 'Start again in the same browser to complete your Bungie sign-in.', HTTP_BAD_REQUEST, {
    siteSignIn: true,
  })
}

// Bungie has one registered callback. The state prefix says whether the site or an assistant started the sign-in.
const callback: Handler = (request, env, url) =>
  isSiteSignIn(url) ? finishSignIn(request, env, url) : whenConfigured(finishConsent)(request, env, url)

const operations: Handler = (request, env) =>
  dashboardData(
    request,
    env,
    (account) => env.PLAYER_STATE.getByName(account.userId).authorized(account.signedInAt),
    (days) => env.PLAYER_STATE.getByName(usageName).getUsage(days),
  )

const interrupted = (error: unknown, url: URL) => {
  if (error instanceof AuthorizationError && error.redirectTo) return redirect(error.redirectTo)
  const known = error instanceof AuthorizationError || error instanceof BungieGrantExpired
  const siteSignIn = url.pathname === '/signin' || isSiteSignIn(url)

  return noticePage(
    'Sign-in interrupted',
    siteSignIn ? 'Try Bungie sign-in again from this browser.' : 'Start sign-in again from your MCP client.',
    known ? HTTP_BAD_REQUEST : HTTP_SERVICE_UNAVAILABLE,
    { siteSignIn },
  )
}

const recovering =
  (run: Handler, failed: (error: unknown, url: URL) => Response): Handler =>
  async (request, env, url) => {
    try {
      return await run(request, env, url)
    } catch (error) {
      return failed(error, url)
    }
  }

const signingIn = (run: Handler) => recovering(run, interrupted)

type Route = {
  GET?: Handler
  POST?: Handler
  when?: (env: Env) => unknown
}

// Every browser path the Worker answers. The OAuth provider serves /mcp, /token, /register and its own metadata.
const routes: Record<string, Route> = {
  '/': { GET: home },
  '/privacy': { GET: () => privacyPage() },
  '/support': { GET: (_request, env) => supportPage(env.MCP_RESOURCE) },
  '/terms': { GET: () => termsPage() },
  '/review': { when: reviewEnabled, GET: (_request, env) => reviewPage(env.MCP_RESOURCE) },
  '/setup': { GET: setup },
  '/signin': { GET: signingIn(signIn) },
  '/signout': { POST: signOut },
  '/account': { GET: recovering(manageData, deletionUnconfirmed), POST: recovering(manageData, deletionUnconfirmed) },
  '/authorize': { GET: signingIn(whenConfigured(showConsent)), POST: signingIn(whenConfigured(decideConsent)) },
  [bungieCallback]: { GET: signingIn(callback) },
  [opsPaths.queue]: { GET: operations },
  [opsPaths.usage]: { GET: operations },
  '/.well-known/google-connected-apps': {
    when: (env) => env.GOOGLE_CONNECTED_APPS_TOKEN,
    GET: (_request, env) => Response.json({ verification_tokens: [env.GOOGLE_CONNECTED_APPS_TOKEN] }),
  },
  '/.well-known/openai-apps-challenge': {
    when: (env) => env.OPENAI_APPS_CHALLENGE,
    GET: (_request, env) => new Response(env.OPENAI_APPS_CHALLENGE, { headers: { 'Content-Type': 'text/plain' } }),
  },
}

export const browse = async (request: Request, env: Env) => {
  const url = new URL(request.url)
  const route = Object.hasOwn(routes, url.pathname) ? routes[url.pathname] : undefined

  if (!route || (route.when && !route.when(env))) return new Response('Not found', { status: HTTP_NOT_FOUND })
  const handler = request.method === 'GET' ? route.GET : request.method === 'POST' ? route.POST : undefined

  if (!handler)
    return new Response('Method not allowed', {
      status: HTTP_METHOD_NOT_ALLOWED,
      headers: { Allow: [route.GET && 'GET', route.POST && 'POST'].filter(Boolean).join(', ') },
    })
  return handler(request, env, url)
}
