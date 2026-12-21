export const Setup = () => (
  <section class="panel setup">
    <div class="panel-heading">
      <p class="eyebrow">Bungie sign-in complete</p>
      <h1>Connect your MCP client.</h1>
      <p class="lede">
        Signed in as <strong data-text="account" />. Add this URL to an MCP client to use your Destiny 2 account.
      </p>
    </div>
    <div class="endpoint">
      <label for="mcp-url">MCP server URL</label>
      <div class="endpoint-field">
        <input id="mcp-url" type="url" value="" data-value="resource" readonly spellcheck="false" />
        <button class="button secondary copy" id="copy-mcp-url" type="button" hidden>
          Copy URL
        </button>
      </div>
      <p class="caption">Streamable HTTP · OAuth</p>
      <p id="copy-status" class="visually-hidden" aria-live="polite" />
    </div>
    <div class="client-steps">
      <h2>Remote HTTP clients</h2>
      <ol>
        <li>
          Add a remote MCP server named <strong>screeb</strong>.
        </li>
        <li>
          Select <strong>Streamable HTTP</strong>, paste the URL above, and use <strong>OAuth</strong> if asked.
        </li>
        <li>Save the connection and approve it through Bungie when your client prompts you.</li>
      </ol>
      <details>
        <summary>Clients that launch a local command (stdio)</summary>
        <p>
          With Node.js available, use <a href="https://github.com/punkpeye/mcp-remote">mcp-remote</a> to connect to the same URL. Enter the
          command and arguments below in your client, or use this example if it accepts an <code>mcpServers</code> config.
        </p>
        <pre tabindex="0" aria-label="Example stdio server configuration">
          <code data-text="stdioConfig" />
        </pre>
      </details>
      <p class="caption">
        Your client opens its own approval screen. Choose gear access there if you want it to equip gear or save in-game loadouts.
      </p>
    </div>
    <form class="sign-out" method="post" action="/signout">
      <a class="text-button" href="/account">
        Manage Screeb data
      </a>
      <button class="text-button" type="submit">
        Sign out of this site
      </button>
    </form>
  </section>
)
