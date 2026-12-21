import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from 'solid-js'

import '@fontsource-variable/inter/wght.css'
import './styles.css'
import { reportRanges } from '../../src/application/ops/contracts.ts'
import { type Access, AccessDenied, queueFeed } from './api.ts'
import { Icon } from './components/charts'
import { createPlace } from './location.ts'
import { type Feed, aggregate, dateLabel, utcTime } from './model.ts'
import { example } from './sample/queue.ts'
import { Queue } from './pages/Queue'
import { Usage } from './pages/Usage'

const REFRESH_INTERVAL_MS = 120_000

const App = () => {
  const [place, go] = createPlace()
  const [feed, setFeed] = createSignal<Feed>()
  const [status, setStatus] = createSignal<'loading' | 'ready' | 'error' | Access>('loading')
  const [busy, setBusy] = createSignal(false)
  const sampling = createMemo(() => place().sample)
  // A separate local preview. It is never merged with the live response.
  const sample = createMemo(() => (sampling() ? example(new Date()) : undefined))
  const usage = () => place().view === 'usage'
  const current = () => sample() ?? feed()
  const days = createMemo(() => current()?.days.slice(-place().days) ?? [])
  const stats = createMemo(() => aggregate(days()))

  const lock = (access: Access) => {
    setFeed(undefined)
    setStatus(access)
  }

  const refresh = async () => {
    if (busy() || sampling()) return
    setBusy(true)

    try {
      setFeed(await queueFeed())
      setStatus('ready')
    } catch (error) {
      if (error instanceof AccessDenied) lock(error.access)
      else setStatus('error')
    } finally {
      setBusy(false)
    }
  }

  onMount(() => {
    void refresh()

    const update = () => {
      if (!document.hidden && (status() === 'ready' || status() === 'error')) void refresh()
    }

    const timer = setInterval(update, REFRESH_INTERVAL_MS)

    document.addEventListener('visibilitychange', update)
    onCleanup(() => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
    })
  })
  createEffect(() => {
    document.title = `${usage() ? 'MCP usage' : 'Queue health'} · Screeb`
  })
  const preview = () => go({ sample: true })

  return (
    <>
      <header>
        <div class="bar">
          <a class="brand" href="/" rel="external">
            <img src="/assets/screeb.svg" alt="" />
            Screeb
          </a>
          <span class="divider">/</span>
          <span>Monitoring</span>
          <div class="actions">
            <Show
              when={sample()}
              fallback={
                <Show when={feed()}>
                  <span class="time">Checked {utcTime(current()?.asOf ?? '')} UTC</span>
                  <button class="refresh" disabled={busy()} aria-label="Refresh reports" onClick={refresh}>
                    <Icon name="retry" />
                  </button>
                  <a href="/account" rel="external">
                    Account
                  </a>
                </Show>
              }
            >
              <button
                class="link"
                onClick={() => {
                  go({ sample: false })
                  void refresh()
                }}
              >
                Exit sample <Icon name="arrow" />
              </button>
            </Show>
          </div>
        </div>
      </header>
      <main>
        <Show
          when={current()}
          fallback={
            <div class="gate" role="status">
              <img src="/assets/screeb.svg" alt="" width="86" height="86" />
              <h1>Queue health</h1>
              <Show when={status() !== 'loading'} fallback={<p>Checking access…</p>}>
                <p>
                  {status() === 'error'
                    ? 'Reports are unavailable right now. Try again in a moment.'
                    : status() === 'denied'
                      ? 'This Bungie account doesn’t have access to production reports.'
                      : 'Sign in with the operator account to see loadout saves, delays and MCP usage.'}
                </p>
                <Show
                  when={status() !== 'error'}
                  fallback={
                    <button class="primary" onClick={refresh}>
                      Try again
                    </button>
                  }
                >
                  <a class="primary" href="/signin?next=dashboard" rel="external">
                    <Icon name="lock" />
                    {status() === 'denied' ? 'Switch Bungie account' : 'Sign in with Bungie'}
                  </a>
                </Show>
                <button class="link" onClick={preview}>
                  Explore sample data <Icon name="arrow" />
                </button>
              </Show>
            </div>
          }
        >
          <nav aria-label="Monitoring reports">
            <button aria-pressed={!usage()} onClick={() => go({ view: 'queue' })}>
              Queue
            </button>
            <button aria-pressed={usage()} onClick={() => go({ view: 'usage' })}>
              Usage
            </button>
          </nav>
          <div class="intro">
            <div>
              <div class="eyebrow">
                <i class={`dot ${sample() ? 'paused' : 'completed'}`} />
                {sample() ? 'Sample data' : 'Production'} <span>/</span> Destiny 2
              </div>
              <h1>{usage() ? 'MCP usage' : 'Queue health'}</h1>
              <p>
                {dateLabel(days()[0].date)} – {dateLabel(days().at(-1)!.date)} UTC ·{' '}
                {usage() ? 'Authenticated calls' : `${stats().reported} of ${days().length} days reported`}
              </p>
            </div>
            <div class="range" role="group" aria-label="Date range">
              <For each={reportRanges}>
                {(n) => (
                  <button aria-pressed={place().days === n} onClick={() => go({ days: n })}>
                    {n} days
                  </button>
                )}
              </For>
            </div>
          </div>
          <Show when={!sample() && status() === 'error'}>
            <p role="alert">Refresh failed. Showing the last available reports.</p>
          </Show>
          <Show when={!usage()} fallback={<Usage days={days()} sample={!!sample()} onDenied={lock} preview={preview} />}>
            <Queue days={days()} stats={stats()} sample={!!sample()} preview={preview} />
          </Show>
        </Show>
      </main>
    </>
  )
}

export default App
