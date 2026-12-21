import { HTTP_OK, HTTP_SEE_OTHER } from '../../shared/http.ts'
import type { SiteAccount } from './onboarding.ts'

const appName = 'Emotional Support Screeb'

export const escapeHtml = (value: string) => {
  const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

  return value.replace(/[&<>"']/g, (character) => escapes[character])
}

type PageOptions = {
  title?: string
  headers?: Headers
  status?: number
  consentRedirect?: URL
  copyUrl?: boolean
  landing?: boolean
}

const frame = (body: string, options: PageOptions = {}) => {
  const headers = new Headers(options.headers)

  headers.set('Content-Type', 'text/html; charset=utf-8')
  headers.set('Cache-Control', 'no-store')
  // Keep the Origin on same-site consent form posts, without sending the request URL to a client.
  headers.set('Referrer-Policy', options.consentRedirect ? 'same-origin' : 'no-referrer')
  headers.set('X-Content-Type-Options', 'nosniff')
  const formTargets = options.consentRedirect ? ` https://www.bungie.net ${options.consentRedirect.origin}` : ''

  headers.set(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'self'; img-src 'self'; script-src 'self'; frame-ancestors 'none'; form-action 'self'${formTargets}; base-uri 'none'`,
  )
  const title = options.title ? `${options.title} · ${appName}` : appName

  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#100d17">
  <title>${escapeHtml(title)}</title>
  <link rel="icon" type="image/png" sizes="512x512" href="/favicon.png">
  <link rel="icon" type="image/svg+xml" sizes="any" href="/assets/screeb.svg">
  <link rel="stylesheet" href="/assets/screeb.css">
  ${options.copyUrl ? '<script src="/assets/copyUrl.js" defer></script>' : ''}
</head>
<body>
  <header class="site-header wrap">
    <a class="brand" href="/"><img src="/assets/screeb.svg" alt="" width="34" height="34">${appName}</a>
    <nav aria-label="Main navigation"><a href="/privacy">Privacy</a></nav>
  </header>
  <main class="wrap${options.landing ? ' landing' : ''}">${body}</main>
</body>
</html>`,
    { headers, status: options.status ?? HTTP_OK },
  )
}

export const landingPage = (signedIn: boolean, configured: boolean) => {
  const action = signedIn
    ? '<a class="button primary" href="/setup">Open MCP setup <span aria-hidden="true">↗</span></a>'
    : configured
      ? '<a class="button primary" href="/signin">Sign in with Bungie <span aria-hidden="true">↗</span></a>'
      : '<p class="notice" role="status">Bungie sign-in is being configured.</p>'

  return frame(
    `<section class="hero" aria-labelledby="intro">
    <p class="eyebrow">Destiny 2 companion</p>
    <h1 id="intro">Find your next run.<br><em>Build your next loadout.</em></h1>
    <p class="lede">Connect Destiny 2 to your AI assistant for recommendations based on your quests, gear, and loadouts.</p>
    <div class="actions">${action}</div>
  </section>
  <section class="features" aria-label="What Screeb can do">
    <article><span class="feature-mark" aria-hidden="true">✧</span><h2>Pick an activity</h2><p>See what’s left for your next Guardian Rank, which Prismatic adventures to run, and which quests are nearly done.</p></article>
    <article><span class="feature-mark" aria-hidden="true">◇</span><h2>Build from your vault</h2><p>Get recommendations based on gear you already own.</p></article>
    <article><span class="feature-mark" aria-hidden="true">⊞</span><h2>Save in-game loadouts</h2><p>Equip gear and save it to a loadout slot when you grant gear access.</p></article>
  </section>`,
    { landing: true },
  )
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

  return frame(
    `<section class="panel setup">
    <div class="panel-heading">
      <p class="eyebrow">Bungie sign-in complete</p>
      <h1>Connect your MCP client.</h1>
      <p class="lede">Signed in as <strong>${escapeHtml(account)}</strong>. Add this URL to an MCP client to use your Destiny 2 account.</p>
    </div>
    <div class="endpoint">
      <label for="mcp-url">MCP server URL</label>
      <div class="endpoint-field"><input id="mcp-url" type="url" value="${escapeHtml(resource)}" readonly spellcheck="false">
        <button class="button secondary copy" id="copy-mcp-url" type="button" hidden>Copy URL</button></div>
      <p class="caption">Streamable HTTP · OAuth</p>
      <p id="copy-status" class="visually-hidden" aria-live="polite"></p>
    </div>
    <div class="client-steps">
      <h2>Remote HTTP clients</h2>
      <ol><li>Add a remote MCP server named <strong>screeb</strong>.</li>
        <li>Select <strong>Streamable HTTP</strong>, paste the URL above, and use <strong>OAuth</strong> if asked.</li>
        <li>Save the connection and approve it through Bungie when your client prompts you.</li></ol>
      <details><summary>Clients that launch a local command (stdio)</summary>
        <p>With Node.js available, use <a href="https://github.com/punkpeye/mcp-remote">mcp-remote</a> to connect to the same URL. Enter the command and arguments below in your client, or use this example if it accepts an <code>mcpServers</code> config.</p>
        <pre tabindex="0" aria-label="Example stdio server configuration"><code>${escapeHtml(stdioConfig)}</code></pre>
      </details>
      <p class="caption">Your client opens its own approval screen. Choose gear access there if you want it to equip gear or save in-game loadouts.</p>
    </div>
    <form class="sign-out" method="post" action="/signout"><a class="text-button" href="/account">Manage Screeb data</a>
      <button class="text-button" type="submit">Sign out of this site</button></form>
  </section>`,
    { title: 'MCP setup', copyUrl: true },
  )
}

export const accountPage = (account: SiteAccount, hasLoot: boolean) => {
  const confirmation = (action: 'all' | 'loot', label: string, button: string) => `
    <form method="post" action="/account" class="consent-form">
      <input type="hidden" name="nonce" value="${escapeHtml(account.nonce)}">
      <label class="check-option"><input required type="checkbox" name="confirm" value="${action}">
        <span>${label}</span></label>
      <button class="button secondary" type="submit" name="action" value="${action}">${button}</button>
    </form>`

  return frame(
    `<article class="panel narrow prose">
    <h1>Manage Screeb data</h1>
    <p>Signed in as <strong>${escapeHtml(account.name)}</strong>. These controls affect your Screeb connections across all assistants. Your gear and in-game loadouts stay as they are.</p>
    <h2>Loot history</h2>
    ${
      hasLoot
        ? `<p>Erase stored item IDs and first-seen times for all linked characters. Your assistants stay connected. The next loot refresh starts a new history.</p>
    ${confirmation('loot', 'I understand this history cannot be restored.', 'Clear loot history')}`
        : '<p role="status">No loot history is stored. Your next loot refresh will start a new history.</p>'
    }
    <h2>Delete data and disconnect</h2>
    <p>Erase saved fashion presets, build preferences, loot history and usage counts, revoke all Screeb connections and sign out of this site. You’ll need to authorize each assistant again. A temporary security timestamp blocks old connections for 31 days.</p>
    ${confirmation('all', 'I want to delete my Screeb data and disconnect every assistant.', 'Delete data and disconnect')}
    <div class="actions"><a href="/setup">Back to setup</a><a href="/privacy">Privacy</a></div>
  </article>`,
    { title: 'Manage Screeb data' },
  )
}

export const reviewPage = (resource: string) => {
  return frame(
    `<article class="panel narrow prose">
    <h1>Screeb reviewer sandbox</h1>
    <p>Start in your assistant so Screeb can return you to the right connection. You won’t need a Bungie account.</p>
    <ol>
      <li>Choose Connect for Emotional Support Screeb. For a custom MCP, use <code>${escapeHtml(resource)}</code>.</li>
      <li>On the approval screen, expand <strong>Reviewer sandbox</strong> and enter the demo credentials provided for review.</li>
      <li>Select <strong>Allow simulated gear changes</strong> for the full tool set. Leave it off for the read-only test. Select <strong>Fill every loadout slot</strong> for the occupied-slot test.</li>
      <li>Choose <strong>Connect demo Warlock</strong>. Ask which Prismatic adventures you still need or preview a Grandmaster build.</li>
    </ol>
    <p>Gear, quests, and the activity rotation are simulated. Reconnect to reset your sample data or change permissions. Each connection is private and lasts up to 30 days.</p>
  </article>`,
    { title: 'Reviewer sandbox' },
  )
}

export const consentPage = (client: string, handle: string, headers: Headers, callback: URL, review: boolean, live: boolean) => {
  return frame(
    `<section class="panel narrow">
    <h1>Approve MCP access</h1>
    <p class="lede"><strong>${escapeHtml(client)}</strong> is requesting permission to read your Destiny 2 characters, Guardian Rank progress, quests, unlocks, inventory, and loadouts.</p>
    <p class="caption">Your assistant receives the requested results. Fashion presets and build preferences you ask to save are shared across your connected assistants until you clear them or delete your data. Screeb keeps pseudonymous tool usage counts by client and request country for up to 30 days. Recent loot checks can save private item IDs and first-seen times for seven days after the last refresh. <a class="text-button" href="/privacy" target="_blank" rel="noopener">Privacy and deletion</a></p>
    <form method="post" action="/authorize" class="consent-form">
      <input type="hidden" name="handle" value="${escapeHtml(handle)}">
      <label class="check-option"><input type="checkbox" name="allowGear">
        <span><strong>Allow gear and loadout changes</strong><small>This client can move and equip gear, change perks, mods and subclass settings, and equip, save or replace in-game loadouts. Approved batches can run in the background.</small></span>
      </label>
      <div class="actions"><button class="button primary" type="submit" name="decision" value="approve"${live ? '' : ' disabled'}>Continue to Bungie <span aria-hidden="true">↗</span></button>
        <button class="button secondary" type="submit" name="decision" value="deny">Deny</button></div>
      <p class="caption">After signing in, you’ll return to ${escapeHtml(callback.host)}.</p>
    </form>
    ${
      review
        ? `<details class="review-login"${live ? '' : ' open'}>
      <summary>Reviewer sandbox</summary>
      <p>Use your demo credentials here. This connects a fresh fictional Warlock to ${escapeHtml(client)}. All data and changes are simulated. Never enter your Bungie password.</p>
      <form method="post" action="/authorize" class="consent-form">
        <input type="hidden" name="handle" value="${escapeHtml(handle)}">
        <input type="hidden" name="decision" value="review">
        <label>Demo username<input name="username" type="text" autocomplete="username" required></label>
        <label>Demo password<input name="password" type="password" autocomplete="current-password" required></label>
        <label class="check-option"><input type="checkbox" name="allowGear">Allow simulated gear changes</label>
        <label class="check-option"><input type="checkbox" name="fullSlots">Fill every loadout slot</label>
        <button class="button primary" type="submit">Connect demo Warlock</button>
      </form>
    </details>`
        : ''
    }
  </section>`,
    { title: 'Approve MCP access', headers, consentRedirect: callback },
  )
}

export const supportPage = (resource: string) => {
  return frame(
    `<article class="panel narrow prose">
    <h1>Screeb support</h1>
    <h2>Connect your account</h2>
    <p>Open Screeb in your assistant, choose Connect and sign in with Bungie. For a custom connection, use <code>${escapeHtml(resource)}</code> with OAuth. Keep one Screeb connection per assistant.</p>
    <h2>Get a recommendation</h2>
    <p>Ask “What should I do next?” for your most recently played character. Name a class to switch, or ask “What’s left for my next Guardian Rank?”</p>
    <h2>Missing or stale progress</h2>
    <p>Return to orbit and check again after Bungie updates your profile. For Prismatic adventures, check the reward at the orange flag near Ghost in the Lost City. If sign-in expired, reconnect Screeb in your assistant.</p>
    <h2>Gear changes</h2>
    <p>Choose gear access when connecting and preview your build first. If a change stops halfway, check your equipped items and retry the same plan from orbit.</p>
    <p>For a collection, approve the preview once. Ask your assistant to check progress, pause, resume or cancel in the same connection. Stopping a chat does not stop a background batch. Cancelling leaves previous changes in place.</p>
    <h2>Manage or delete your data</h2>
    <p><a href="/signin">Sign in with Bungie</a> on this site and select <a href="/account">Manage Screeb data</a> on the setup page. Choose Clear loot history to keep your connections, or Delete data and disconnect to revoke them all. Check the matching box and confirm.</p>
    <p>Remove the connection in each assistant and revoke Emotional Support Screeb under Authorized Applications in your Bungie.net settings. To switch to read-only access, reconnect with gear changes unchecked.</p>
    <p><a href="/privacy">Account access and privacy</a> · <a href="/terms">Terms of use</a></p>
  </article>`,
    { title: 'Support' },
  )
}

export const termsPage = () => {
  return frame(
    `<article class="panel narrow prose">
    <h1>Terms of use</h1>
    <p>Emotional Support Screeb is an independent Destiny 2 companion by stefbbq. Bungie does not sponsor or operate it.</p>
    <h2>Using Screeb</h2>
    <p>Connect only a Bungie account you’re authorized to use. Follow Bungie’s rules and the terms of your AI assistant. You can disconnect at any time.</p>
    <h2>Game actions</h2>
    <p>Check recommendations against the game before acting. With gear access, your assistant can move and equip items and save or replace loadouts. Review the character, items and destination slot before approving a change.</p>
    <h2>Availability</h2>
    <p>Screeb relies on Bungie and your assistant. Progress can lag behind the game and gear changes can stop partway through. Check your character before retrying.</p>
    <p><a href="/support">Get help</a> · <a href="/privacy">Account access and privacy</a></p>
  </article>`,
    { title: 'Terms of use' },
  )
}

export const privacyPage = () => {
  return frame(
    `<article class="panel narrow prose">
    <h1>Account access and privacy</h1>
    <p>Fashion presets and build preferences are optional. Presets store a name and cosmetic identifiers for each armor slot. If you explicitly ask to save them, Screeb stores structured choices on your Bungie account across connected assistants until you ask to clear them or choose Delete data and disconnect. These choices are separate from gear changes and loot history. Usage reports exclude their values.</p>
    <h2>Signing in on the website</h2>
    <p>Screeb uses an encrypted sign-in cookie for up to ten minutes. An encrypted session cookie keeps your Bungie account ID, primary membership ID and display name for one hour so you can view setup and manage your data. Signing out clears both cookies on this browser. Screeb discards the Bungie tokens from website sign-in.</p>
    <h2>Connecting an MCP client</h2>
    <p>You approve each assistant separately. Screeb uses your Bungie account and membership IDs to retrieve characters, quests, rank, unlocks, inventory and loadouts for the requested task. Your assistant receives the results. With gear permission, Screeb can also send equipment, perk, mod, subclass and loadout changes to Bungie.</p>
    <p>Cloudflare hosts Screeb and stores connection records including account and client IDs, permissions, expiration times and encrypted Bungie credentials. Connections expire after 30 days unless revoked sooner. Screeb does not request chat history or sell player data.</p>
      <h2>Reviewer sandbox</h2>
      <p>Demo sign-ins use a random connection ID and simulated data. Screeb stores simulated gear and loadout changes for up to 30 days from sign-in. Demo tools never contact Bungie.</p>
    <h2>Build progress</h2>
    <p>Screeb may reuse inventory reads for up to five seconds when browsing or planning. Gear changes clear those results. To detect outdated game data, Screeb keeps change timestamps and expected item locations for up to one hour. Deleting your data clears these records.</p>
    <p>Screeb stores selected item IDs, source characters, sockets, presets, slots and progress for 15 minutes. For approved background batches it can retain plans, labels, results and timing measurements for up to one hour after starting. While running, it keeps an encrypted copy of the current Screeb access token to recheck permission. Pausing, stopping or finishing removes that copy. Deleting your data also clears these plans.</p>
    <h2>Service monitoring</h2>
    <p>For up to 30 days, Screeb counts authenticated tool calls, response times and errors by day, tool, client family, request country and a keyed account pseudonym. This helps the operator understand adoption and diagnose reliability. The country can reflect an assistant’s servers. The operator sees monthly player labels, active days, call counts and client families. Analytics exclude demo traffic, names, raw account IDs, IP addresses, tool arguments, results and chat content. Deleting your data removes these account-level usage counts.</p>
    <p>For up to 30 days, Screeb keeps daily totals of queue outcomes, broad interruption reasons, retry counts and timing ranges to help diagnose delays. These totals exclude demo sessions, account and item identifiers, messages and build details.</p>
    <h2>Reviewing loot</h2>
    <p>When a client checks for new gear, Screeb keeps a private inventory checkpoint containing item instance IDs and when it first saw them. Checkpoints expire after seven days without a refresh.</p>
    <h2>Delete your data</h2>
    <p><a href="/signin">Sign in with Bungie</a> and open <a href="/account">Manage Screeb data</a>. Clear loot history at any time, or choose Delete data and disconnect to clear history and usage counts and revoke all Screeb connections. Screeb keeps a security timestamp for 31 days to reject old credentials.</p>
    <p>Remove Screeb in each assistant and revoke Emotional Support Screeb under Authorized Applications in your Bungie.net settings. Your Destiny account, saved loadouts and existing assistant chats stay with those services. Manage their data directly with each provider.</p>
    <p><a href="/support">Get help</a> · <a href="/terms">Terms of use</a></p>
  </article>`,
    { title: 'Privacy' },
  )
}

export const noticePage = (title: string, message: string, status: number, options: { headers?: Headers; siteSignIn?: boolean } = {}) => {
  return frame(
    `<section class="panel narrow"><h1>${escapeHtml(title)}</h1><p class="lede">${escapeHtml(message)}</p>
    <div class="actions"><a class="button ${options.siteSignIn ? 'primary' : 'secondary'}" href="${options.siteSignIn ? '/signin' : '/'}">${options.siteSignIn ? 'Sign in with Bungie' : 'Back to Screeb'}</a></div>
  </section>`,
    { title, status, headers: options.headers },
  )
}

export const redirect = (location: string, headers = new Headers()) => {
  headers.set('Location', location)
  headers.set('Cache-Control', 'no-store')
  headers.set('Referrer-Policy', 'no-referrer')
  return new Response(null, { status: HTTP_SEE_OTHER, headers })
}
