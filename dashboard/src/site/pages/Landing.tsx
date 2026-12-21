export const Landing = () => (
  <>
    <section class="hero" aria-labelledby="intro">
      <p class="eyebrow">Destiny 2 companion</p>
      <h1 id="intro">
        Find your next run.
        <br />
        <em>Build your next loadout.</em>
      </h1>
      <p class="lede">Connect Destiny 2 to your AI assistant for recommendations based on your quests, gear, and loadouts.</p>
      <div class="actions">
        <a data-if="signedIn" class="button primary" href="/setup">
          Open MCP setup <span aria-hidden="true">↗</span>
        </a>
        <a data-if="signIn" class="button primary" href="/signin">
          Sign in with Bungie <span aria-hidden="true">↗</span>
        </a>
        <p data-if="unconfigured" class="notice" role="status">
          Bungie sign-in is being configured.
        </p>
      </div>
    </section>
    <section class="features" aria-label="What Screeb can do">
      <article>
        <span class="feature-mark" aria-hidden="true">
          ✧
        </span>
        <h2>Pick an activity</h2>
        <p>See what’s left for your next Guardian Rank, which Prismatic adventures to run, and which quests are nearly done.</p>
      </article>
      <article>
        <span class="feature-mark" aria-hidden="true">
          ◇
        </span>
        <h2>Build from your vault</h2>
        <p>Get recommendations based on gear you already own.</p>
      </article>
      <article>
        <span class="feature-mark" aria-hidden="true">
          ⊞
        </span>
        <h2>Save in-game loadouts</h2>
        <p>Equip gear and save it to a loadout slot when you grant gear access.</p>
      </article>
    </section>
  </>
)
