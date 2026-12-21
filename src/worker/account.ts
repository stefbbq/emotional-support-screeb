import { siteOrigin } from '../shared/runtime.ts'
import { HTTP_FORBIDDEN, HTTP_OK, HTTP_SERVICE_UNAVAILABLE } from '../shared/http.ts'
import { clearSiteAccount, readSiteAccount } from '../interfaces/http/onboarding.ts'
import { accountPage, noticePage, redirect } from '../interfaces/http/pages.ts'
import type { Env } from './env.ts'

// The router only sends GET and POST here.
export const manageData = async (request: Request, env: Env) => {
  const account = await readSiteAccount(request, env)

  if (!account) return redirect('/')
  const player = env.PLAYER_STATE.getByName(account.userId)

  if (request.method === 'GET') {
    if (!(await player.authorized(account.signedInAt))) return redirect('/', clearSiteAccount())
    return accountPage(account, await player.hasLootHistory())
  }

  if (request.headers.get('Origin') !== siteOrigin(env)) return new Response('Forbidden', { status: HTTP_FORBIDDEN })
  const form = await request.formData()
  const action = form.get('action')

  if (form.get('nonce') !== account.nonce || form.get('confirm') !== action || (action !== 'loot' && action !== 'all')) {
    return new Response('Confirmation required', { status: HTTP_FORBIDDEN })
  }

  const disconnect = action === 'all'
  // Snapshot the grants first, so a new sign-in after deletion survives cleanup.
  const ids: string[] = []

  if (disconnect) {
    let cursor: string | undefined

    do {
      const grants = await env.OAUTH_PROVIDER.listUserGrants(account.userId, { cursor })

      ids.push(...grants.items.map((grant) => grant.id))
      cursor = grants.cursor
    } while (cursor)
  }

  if (!(await player.clearPlayerData(disconnect, account.signedInAt))) return redirect('/', clearSiteAccount())
  if (!disconnect) return redirect('/account')
  for (const id of ids) await env.OAUTH_PROVIDER.revokeGrant(id, account.userId)
  return noticePage(
    'Screeb data deleted',
    'Your loot history and usage counts were cleared and Screeb connections were revoked. Remove Screeb from your assistants and revoke it under Authorized Applications on Bungie.net. Your Destiny gear and loadouts are unchanged.',
    HTTP_OK,
    { headers: clearSiteAccount() },
  )
}

export const deletionUnconfirmed = () => {
  return noticePage(
    'Couldn’t confirm deletion',
    'Some changes may have completed. Sign in again, open Manage Screeb data and retry.',
    HTTP_SERVICE_UNAVAILABLE,
    { siteSignIn: true },
  )
}
