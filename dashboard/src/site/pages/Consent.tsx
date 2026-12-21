export const Consent = () => (
  <section class="panel narrow">
    <h1>Approve MCP access</h1>
    <p class="lede">
      <strong data-text="client" /> is requesting permission to read your Destiny 2 characters, Guardian Rank progress, quests, unlocks,
      inventory, and loadouts.
    </p>
    <p class="caption">
      Your assistant receives the requested results. Fashion presets and build preferences you ask to save are shared across your connected
      assistants until you clear them or delete your data. Screeb keeps pseudonymous tool usage counts by client and request country for up
      to 30 days. Recent loot checks can save private item IDs and first-seen times for seven days after the last refresh.{' '}
      <a class="text-button" href="/privacy" target="_blank" rel="noopener">
        Privacy and deletion
      </a>
    </p>
    <form method="post" action="/authorize" class="consent-form">
      <input type="hidden" name="handle" value="" data-value="handle" />
      <label class="check-option">
        <input type="checkbox" name="allowGear" />
        <span>
          <strong>Allow gear and loadout changes</strong>
          <small>
            This client can move and equip gear, change perks, mods and subclass settings, and equip, save or replace in-game loadouts.
            Approved batches can run in the background.
          </small>
        </span>
      </label>
      <div class="actions">
        <button class="button primary" type="submit" name="decision" value="approve" data-on="disabled:offline">
          Continue to Bungie <span aria-hidden="true">↗</span>
        </button>
        <button class="button secondary" type="submit" name="decision" value="deny">
          Deny
        </button>
      </div>
      <p class="caption">
        After signing in, you’ll return to <span data-text="host" />.
      </p>
    </form>
    <details class="review-login" data-if="review" data-on="open:offline">
      <summary>Reviewer sandbox</summary>
      <p>
        Use your demo credentials here. This connects a fresh fictional Warlock to <span data-text="client" />. All data and changes are
        simulated. Never enter your Bungie password.
      </p>
      <form method="post" action="/authorize" class="consent-form">
        <input type="hidden" name="handle" value="" data-value="handle" />
        <input type="hidden" name="decision" value="review" />
        <label>
          Demo username
          <input name="username" type="text" autocomplete="username" required />
        </label>
        <label>
          Demo password
          <input name="password" type="password" autocomplete="current-password" required />
        </label>
        <label class="check-option">
          <input type="checkbox" name="allowGear" />
          Allow simulated gear changes
        </label>
        <label class="check-option">
          <input type="checkbox" name="fullSlots" />
          Fill every loadout slot
        </label>
        <button class="button primary" type="submit">
          Connect demo Warlock
        </button>
      </form>
    </details>
  </section>
)
