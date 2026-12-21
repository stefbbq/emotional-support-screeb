export const Privacy = () => (
  <article class="panel narrow prose">
    <h1>Account access and privacy</h1>
    <p>
      Fashion presets and build preferences are optional. Presets store a name and cosmetic identifiers for each armor slot. If you
      explicitly ask to save them, Screeb stores structured choices on your Bungie account across connected assistants until you ask to
      clear them or choose Delete data and disconnect. These choices are separate from gear changes and loot history. Usage reports exclude
      their values.
    </p>
    <h2>Signing in on the website</h2>
    <p>
      Screeb uses an encrypted sign-in cookie for up to ten minutes. An encrypted session cookie keeps your Bungie account ID, primary
      membership ID and display name for one hour so you can view setup and manage your data. Signing out clears both cookies on this
      browser. Screeb discards the Bungie tokens from website sign-in.
    </p>
    <h2>Connecting an MCP client</h2>
    <p>
      You approve each assistant separately. Screeb uses your Bungie account and membership IDs to retrieve characters, quests, rank,
      unlocks, inventory and loadouts for the requested task. Your assistant receives the results. With gear permission, Screeb can also
      send equipment, perk, mod, subclass and loadout changes to Bungie.
    </p>
    <p>
      Cloudflare hosts Screeb and stores connection records including account and client IDs, permissions, expiration times and encrypted
      Bungie credentials. Connections expire after 30 days unless revoked sooner. Screeb does not request chat history or sell player data.
    </p>
    <h2>Reviewer sandbox</h2>
    <p>
      Demo sign-ins use a random connection ID and simulated data. Screeb stores simulated gear and loadout changes for up to 30 days from
      sign-in. Demo tools never contact Bungie.
    </p>
    <h2>Build progress</h2>
    <p>
      Screeb may reuse inventory reads for up to five seconds when browsing or planning. Gear changes clear those results. To detect
      outdated game data, Screeb keeps change timestamps and expected item locations for up to one hour. Deleting your data clears these
      records.
    </p>
    <p>
      Screeb stores selected item IDs, source characters, sockets, presets, slots and progress for 15 minutes. For approved background
      batches it can retain plans, labels, results and timing measurements for up to one hour after starting. While running, it keeps an
      encrypted copy of the current Screeb access token to recheck permission. Pausing, stopping or finishing removes that copy. Deleting
      your data also clears these plans.
    </p>
    <h2>Service monitoring</h2>
    <p>
      For up to 30 days, Screeb counts authenticated tool calls, response times and errors by day, tool, client family, request country and
      a keyed account pseudonym. This helps the operator understand adoption and diagnose reliability. The country can reflect an
      assistant’s servers. The operator sees monthly player labels, active days, call counts and client families. Analytics exclude demo
      traffic, names, raw account IDs, IP addresses, tool arguments, results and chat content. Deleting your data removes these
      account-level usage counts.
    </p>
    <p>
      For up to 30 days, Screeb keeps daily totals of queue outcomes, broad interruption reasons, retry counts and timing ranges to help
      diagnose delays. These totals exclude demo sessions, account and item identifiers, messages and build details.
    </p>
    <h2>Reviewing loot</h2>
    <p>
      When a client checks for new gear, Screeb keeps a private inventory checkpoint containing item instance IDs and when it first saw
      them. Checkpoints expire after seven days without a refresh.
    </p>
    <h2>Delete your data</h2>
    <p>
      <a href="/signin">Sign in with Bungie</a> and open <a href="/account">Manage Screeb data</a>. Clear loot history at any time, or
      choose Delete data and disconnect to clear history and usage counts and revoke all Screeb connections. Screeb keeps a security
      timestamp for 31 days to reject old credentials.
    </p>
    <p>
      Remove Screeb in each assistant and revoke Emotional Support Screeb under Authorized Applications in your Bungie.net settings. Your
      Destiny account, saved loadouts and existing assistant chats stay with those services. Manage their data directly with each provider.
    </p>
    <p>
      <a href="/support">Get help</a> · <a href="/terms">Terms of use</a>
    </p>
  </article>
)
