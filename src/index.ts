import { siteOrigin } from './shared/runtime.ts'
import { HTTP_NOT_FOUND } from './shared/http.ts'
import type { Env } from './worker/env.ts'
import { provider } from './worker/oauth.ts'

export { PlayerState } from './worker/playerState.ts'

export default {
  fetch(request, env, ctx) {
    if (new URL(request.url).origin !== siteOrigin(env)) return new Response('Not found', { status: HTTP_NOT_FOUND })
    return provider(env).fetch(request, env, ctx)
  },
  async scheduled(_event, env) {
    await provider(env).purgeExpiredData(env)
  },
} satisfies ExportedHandler<Env>
