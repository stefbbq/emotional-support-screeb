import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import { authorizationErrorRedirect } from '@cloudflare/workers-oauth-provider'

import { HTTP_BAD_REQUEST, HTTP_FORBIDDEN, HTTP_SERVICE_UNAVAILABLE } from '../shared/http.ts'
import { platform } from '../application/usage/calls.ts'
import { exchangeBungieToken } from '../infrastructure/bungie/bungie.ts'
import { bungieAuthorizeUrl, bungieCallback } from '../interfaces/http/onboarding.ts'
import { consentPage, noticePage, redirect } from '../interfaces/http/pages.ts'
import { type Env, type Handler, type ReviewGrant, bungieReady, read, reviewEnabled, write } from './env.ts'

const REVIEW_PASSWORD_LENGTH = 43
const unavailable = () => noticePage('Sign-in unavailable', 'Bungie sign-in is being configured.', HTTP_SERVICE_UNAVAILABLE)

// An assistant can connect through Bungie or, when a reviewer password is set, through the sandbox.
export const whenConfigured =
  (run: Handler): Handler =>
  (request, env, url) =>
    bungieReady(env) || reviewEnabled(env) ? run(request, env, url) : unavailable()

const reviewLogin = async (body: FormData, env: Env) => {
  const password = body.get('password')

  if (
    !reviewEnabled(env) ||
    body.get('username') !== 'reviewer' ||
    typeof password !== 'string' ||
    password.length !== REVIEW_PASSWORD_LENGTH
  )
    return false
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password))

  return timingSafeEqual(new Uint8Array(digest), Buffer.from(env.REVIEW_PASSWORD_SHA256!, 'hex'))
}

export const showConsent = async (request: Request, env: Env) => {
  const oauth = env.OAUTH_PROVIDER
  const original = await oauth.parseAuthRequest(request)
  const client = await oauth.lookupClient(original.clientId)
  const consent = await oauth.beginConsent(original)

  return consentPage(
    client?.clientName ?? 'MCP client',
    consent.handle,
    consent.headers,
    new URL(original.redirectUri),
    reviewEnabled(env),
    bungieReady(env),
  )
}

export const decideConsent = async (request: Request, env: Env, url: URL) => {
  const oauth = env.OAUTH_PROVIDER
  const body = await request.formData()
  const handle = body.get('handle')

  if (typeof handle !== 'string') return noticePage('Approval expired', 'Start again from your MCP client.', HTTP_BAD_REQUEST)

  if (body.get('decision') === 'deny') {
    const denied = await oauth.denyConsent(request, handle)

    return redirect(denied.redirectTo, denied.headers)
  }

  const review = body.get('decision') === 'review'

  if (!review && body.get('decision') !== 'approve')
    return noticePage('Choose whether to continue', 'Return to your MCP client to start again.', HTTP_BAD_REQUEST)
  if (!review && !bungieReady(env)) return unavailable()

  if (review && (request.headers.get('Origin') !== url.origin || !(await reviewLogin(body, env)))) {
    return noticePage('Reviewer sign-in failed', 'Restart the connection and check the demo credentials.', HTTP_FORBIDDEN)
  }

  const scopes = body.has('allowGear') ? [read, write] : [read]
  const approved = await oauth.approveConsent(request, handle, { scope: scopes })

  if (review) {
    const props: ReviewGrant = {
      review: true,
      revision: env.REVIEW_PASSWORD_SHA256!,
      fullSlots: body.has('fullSlots'),
      authorizedAt: Date.now(),
    }

    const completed = await oauth.completeAuthorization({
      request: approved.request,
      userId: `review-${crypto.randomUUID()}`,
      metadata: {},
      scope: scopes,
      props,
    })

    return redirect(completed.redirectTo, approved.headers)
  }

  const upstream = await oauth.beginUpstream(approved.request, { data: scopes, headers: approved.headers })

  return redirect(bungieAuthorizeUrl(env, upstream.state), upstream.headers)
}

export const finishConsent = async (request: Request, env: Env, url: URL) => {
  const oauth = env.OAUTH_PROVIDER
  const upstream = await oauth.finishUpstream<string[]>(request)
  const code = url.searchParams.get('code')

  if (!code || url.searchParams.has('error')) {
    return redirect(authorizationErrorRedirect(upstream.request, 'access_denied'), upstream.headers)
  }

  const grant = await exchangeBungieToken(env, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: new URL(bungieCallback, env.MCP_RESOURCE).href,
  })

  const client = platform((await oauth.lookupClient(upstream.request.clientId).catch(() => undefined))?.clientName)

  const completed = await oauth.completeAuthorization({
    request: upstream.request,
    userId: grant.membershipId,
    metadata: {},
    scope: upstream.data,
    props: { ...grant, client, authorizedAt: Date.now() },
  })

  return redirect(completed.redirectTo, upstream.headers)
}
