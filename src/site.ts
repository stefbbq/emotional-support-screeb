const appName = 'Emotional Support Screeb';

export function escapeHtml(value: string) {
  const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return value.replace(/[&<>"']/g, (character) => escapes[character]);
}

interface PageOptions {
  title?: string;
  headers?: Headers;
  status?: number;
  consentRedirect?: URL;
  copyUrl?: boolean;
}

function frame(body: string, options: PageOptions = {}) {
  const headers = new Headers(options.headers);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  const formTargets = options.consentRedirect ? ` https://www.bungie.net ${options.consentRedirect.origin}` : '';
  headers.set('Content-Security-Policy', `default-src 'none'; style-src 'self'; img-src 'self'; script-src 'self'; frame-ancestors 'none'; form-action 'self'${formTargets}; base-uri 'none'`);
  const title = options.title ? `${options.title} · ${appName}` : appName;
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#100d17">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="/assets/screeb.css">
  ${options.copyUrl ? '<script src="/assets/copy-url.js" defer></script>' : ''}
</head>
<body>
  <header class="site-header wrap">
    <a class="brand" href="/"><span class="brand-mark" aria-hidden="true"><i></i><i></i></span>${appName}</a>
    <nav aria-label="Main navigation"><a href="/privacy">Privacy</a></nav>
  </header>
  <main class="wrap">${body}</main>
  <footer class="site-footer wrap"><span>${appName}</span><span>Independent Destiny 2 companion</span></footer>
</body>
</html>`, { headers, status: options.status ?? 200 });
}

export function landingPage(signedIn: boolean, configured: boolean) {
  const action = signedIn ? '<a class="button primary" href="/setup">Open MCP setup <span aria-hidden="true">↗</span></a>'
    : configured ? '<a class="button primary" href="/signin">Sign in with Bungie <span aria-hidden="true">↗</span></a>'
    : '<p class="notice" role="status">Bungie sign-in is being configured.</p>';
  return frame(`<section class="hero" aria-labelledby="intro">
    <div class="hero-copy">
      <p class="eyebrow">Destiny 2 companion</p>
      <h1 id="intro">Find your next run.<br><em>Build your next loadout.</em></h1>
      <p class="lede">Connect Destiny 2 to your AI assistant for recommendations based on your quests, gear, and loadouts.</p>
      <div class="actions">${action}</div>
      <p class="caption">Works with Codex and other remote MCP clients.</p>
    </div>
    <div class="hero-visual" aria-hidden="true"><img src="/assets/companion.jpg" alt="" width="900" height="1125" fetchpriority="high"></div>
  </section>
  <section class="features" aria-label="What Screeb can do">
    <article><span class="feature-mark" aria-hidden="true">✧</span><h2>Pick an activity</h2><p>Use your quest progress and the current rotation to decide what to play.</p></article>
    <article><span class="feature-mark" aria-hidden="true">◇</span><h2>Build from your vault</h2><p>Get recommendations based on gear you already own.</p></article>
    <article><span class="feature-mark" aria-hidden="true">⊞</span><h2>Save in-game loadouts</h2><p>Equip gear and save it to a loadout slot when you grant gear access.</p></article>
  </section>`);
}

export function setupPage(account: string, resource: string) {
  return frame(`<section class="panel setup">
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
      <details open><summary>Codex desktop</summary>
        <ol><li>Open <strong>Settings → MCP servers → Add server</strong>.</li>
          <li>Use <strong>screeb</strong> as the name, select <strong>Streamable HTTP</strong>, and paste the URL above.</li>
          <li>Save, restart if prompted, then select <strong>Authenticate</strong> for Screeb.</li></ol>
      </details>
      <details><summary>Other MCP clients</summary>
        <p>Add a remote, Streamable HTTP server using the URL above. Choose OAuth if your client asks how to authenticate.</p>
      </details>
      <p class="caption">Your client opens its own approval screen. Choose gear access there if you want it to equip gear or save in-game loadouts.</p>
    </div>
    <form class="sign-out" method="post" action="/signout"><button class="text-button" type="submit">Sign out of this site</button></form>
  </section>`, { title: 'MCP setup', copyUrl: true });
}

export function consentPage(client: string, handle: string, headers: Headers, callback: URL) {
  return frame(`<section class="panel narrow">
    <p class="eyebrow">MCP client access</p>
    <h1>Connect ${escapeHtml(client)}.</h1>
    <p class="lede">This client will be able to read your Destiny 2 characters, quests, inventory, and loadouts.</p>
    <form method="post" action="/authorize" class="consent-form">
      <input type="hidden" name="handle" value="${escapeHtml(handle)}">
      <label class="check-option"><input type="checkbox" name="allowGear">
        <span><strong>Allow gear and loadout changes</strong><small>This client can move and equip gear, equip saved loadouts, and save loadouts in Destiny 2.</small></span>
      </label>
      <div class="actions"><button class="button primary" type="submit" name="decision" value="approve">Continue to Bungie <span aria-hidden="true">↗</span></button>
        <button class="button secondary" type="submit" name="decision" value="deny">Deny</button></div>
      <p class="caption">After signing in, you’ll return to ${escapeHtml(callback.host)}.</p>
    </form>
  </section>`, { title: 'Connect your MCP client', headers, consentRedirect: callback });
}

export function privacyPage() {
  return frame(`<article class="panel narrow prose">
    <h1>Account access and privacy</h1>
    <h2>Signing in on the website</h2>
    <p>The website keeps your display name in an encrypted, one-hour browser cookie to show your setup page. It discards the Bungie tokens from that website sign-in.</p>
    <h2>Connecting an MCP client</h2>
    <p>You approve each client separately. The connection can read Destiny 2 data and optionally change gear and loadouts. The Worker stores the Bungie tokens for that connection in an encrypted grant. Your MCP client receives the Destiny data it requests.</p>
    <h2>Disconnecting</h2>
    <p>Remove Screeb from your MCP client and revoke Emotional Support Screeb under Authorized Applications in your Bungie.net account settings. An active access token can last up to 30 minutes.</p>
  </article>`, { title: 'Privacy' });
}

export function noticePage(title: string, message: string, status: number, options: { headers?: Headers; siteSignIn?: boolean } = {}) {
  return frame(`<section class="panel narrow"><h1>${escapeHtml(title)}</h1><p class="lede">${escapeHtml(message)}</p>
    <div class="actions"><a class="button ${options.siteSignIn ? 'primary' : 'secondary'}" href="${options.siteSignIn ? '/signin' : '/'}">${options.siteSignIn ? 'Sign in with Bungie' : 'Back to Screeb'}</a></div>
  </section>`, { title, status, headers: options.headers });
}
