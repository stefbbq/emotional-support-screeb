type Choice = { action: 'all' | 'loot'; label: string; button: string; when?: string }

const Confirmation = (props: Choice) => (
  <form method="post" action="/account" class="consent-form" data-if={props.when}>
    <input type="hidden" name="nonce" value="" data-value="nonce" />
    <label class="check-option">
      <input required type="checkbox" name="confirm" value={props.action} />
      <span>{props.label}</span>
    </label>
    <button class="button secondary" type="submit" name="action" value={props.action}>
      {props.button}
    </button>
  </form>
)

export const Account = () => (
  <article class="panel narrow prose">
    <h1>Manage Screeb data</h1>
    <p>
      Signed in as <strong data-text="account" />. These controls affect your Screeb connections across all assistants. Your gear and
      in-game loadouts stay as they are.
    </p>
    <h2>Loot history</h2>
    <p data-if="loot">
      Erase stored item IDs and first-seen times for all linked characters. Your assistants stay connected. The next loot refresh starts a
      new history.
    </p>
    <Confirmation when="loot" action="loot" label="I understand this history cannot be restored." button="Clear loot history" />
    <p data-if="noLoot" role="status">
      No loot history is stored. Your next loot refresh will start a new history.
    </p>
    <h2>Delete data and disconnect</h2>
    <p>
      Erase saved fashion presets, build preferences, loot history and usage counts, revoke all Screeb connections and sign out of this
      site. You’ll need to authorize each assistant again. A temporary security timestamp blocks old connections for 31 days.
    </p>
    <Confirmation
      action="all"
      label="I want to delete my Screeb data and disconnect every assistant."
      button="Delete data and disconnect"
    />
    <div class="actions">
      <a href="/setup">Back to setup</a>
      <a href="/privacy">Privacy</a>
    </div>
  </article>
)
