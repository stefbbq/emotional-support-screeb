export const Notice = () => (
  <section class="panel narrow">
    <h1 data-text="heading" />
    <p class="lede" data-text="message" />
    <div class="actions">
      <a data-if="signIn" class="button primary" href="/signin">
        Sign in with Bungie
      </a>
      <a data-if="home" class="button secondary" href="/">
        Back to Screeb
      </a>
    </div>
  </section>
)
