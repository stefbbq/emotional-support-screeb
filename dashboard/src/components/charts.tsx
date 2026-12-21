import { For, Show, createMemo, createSignal } from 'solid-js'

import { type DailyReport, type Day, PERCENT, count, dateLabel, duration, outcomes, percent, percentile, reasons, sum } from '../model.ts'

const MIN_SPARK_PERCENT = 4
// The run chart has four steps above its baseline, each a quarter of its height.
const GRID_STEPS = 4
const GRID_STEP_PERCENT = PERCENT / GRID_STEPS
const gridlines = Array.from({ length: GRID_STEPS + 1 }, (_, i) => GRID_STEPS - i)
// How many date labels the run chart shows on a wide and on a narrow screen.
const WIDE_LABELS = 6
const NARROW_LABELS = 3
const BAR_CENTER = 0.5
const FULL_TURN_DEGREES = 360
const MEDIAN = 0.5
const P95 = 0.95

const glyphs = {
  runs: 'M3 6h12M3 12h8M3 18h12M17 9l4 3-4 3',
  slots: 'M4 19V5a1 1 0 011-1h12l3 3v12a1 1 0 01-1 1H5a1 1 0 01-1-1ZM8 4v6h8V4M8 20v-6h8v6',
  retry: 'M20 11A8 8 0 005 8L3 10m0-6v6h6m-5 3a8 8 0 0015 3l2-2m0 6v-6h-6',
  stale: 'M12 7v5l3 2M4 8a9 9 0 118 13M3 13h.1M5 18h.1',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  down: 'M6 9l6 6 6-6',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  info: 'M12 10v6M12 7h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 018 0v3M12 14v3',
}

export const Icon = (p: { name: keyof typeof glyphs }) => {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      aria-hidden="true"
      stroke="currentColor"
      stroke-width="1.7"
      fill="none"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d={glyphs[p.name]} />
    </svg>
  )
}

export const Totals = (p: { stats: DailyReport; days: Day[] }) => {
  const cards = [
    ['runs', 'Queue runs', 'attempts'],
    ['slots', 'Slots saved', 'confirmed'],
    ['retry', 'Retries', 'retries'],
    ['stale', 'Stale reads', 'stale'],
  ] as const

  return (
    <div class="totals">
      <For each={cards}>
        {([icon, title, key]) => {
          const peak = () => Math.max(1, ...p.days.map((d) => d.metrics?.[key] ?? 0))

          return (
            <article>
              <div class="metric-label">
                <Icon name={icon} />
                {title}
              </div>
              <div class="metric">
                <strong>{count(p.stats[key])}</strong>
                <span class="spark" aria-hidden="true">
                  <For each={p.days}>
                    {(d) => (
                      <i style={{ height: `${d.metrics ? Math.max(MIN_SPARK_PERCENT, (d.metrics[key] * PERCENT) / peak()) : 0}%` }} />
                    )}
                  </For>
                </span>
              </div>
            </article>
          )
        }}
      </For>
    </div>
  )
}

export const Activity = (p: { days: Day[] }) => {
  const [hover, setHover] = createSignal<number>()
  const step = () => Math.max(1, Math.ceil(Math.max(...p.days.map((d) => d.metrics?.attempts ?? 0)) / GRID_STEPS))
  const selected = () => p.days[hover() ?? -1]

  return (
    <article class="activity">
      <div class="heading">
        <h2>Daily runs</h2>
        <span class="muted">UTC</span>
      </div>
      <div class="plot" onMouseLeave={() => setHover(undefined)}>
        <For each={gridlines}>
          {(n) => (
            <div class="gridline" style={{ bottom: `${n * GRID_STEP_PERCENT}%` }}>
              <span>{n * step()}</span>
            </div>
          )}
        </For>
        <div class="columns">
          <For each={p.days}>
            {(d, i) => {
              const tick = (intervals: number) =>
                Array.from({ length: intervals + 1 }, (_, n) => Math.round((n * (p.days.length - 1)) / intervals)).includes(i())

              return (
                <button
                  class="column"
                  classList={{ active: hover() === i() }}
                  onMouseEnter={() => setHover(i())}
                  onFocus={() => setHover(i())}
                  onBlur={() => setHover(undefined)}
                  onClick={() => setHover(i())}
                  aria-label={`${dateLabel(d.date)} · ${d.metrics ? outcomes.map((k) => `${d.metrics!.runs[k]} ${k}`).join(', ') : 'No report'}`}
                >
                  <For each={outcomes}>
                    {(k) => (
                      <span style={{ background: `var(--${k})`, height: `${((d.metrics?.runs[k] ?? 0) * GRID_STEP_PERCENT) / step()}%` }} />
                    )}
                  </For>
                  <Show when={!d.metrics}>
                    <span class="missing" />
                  </Show>
                  <Show when={tick(WIDE_LABELS)}>
                    <small classList={{ mobile: tick(NARROW_LABELS) }}>{dateLabel(d.date)}</small>
                  </Show>
                </button>
              )
            }}
          </For>
        </div>
        <Show when={selected()}>
          {(day) => (
            <div
              class="tooltip"
              style={{ left: `clamp(0px, ${(PERCENT * ((hover() ?? 0) + BAR_CENTER)) / p.days.length}% - 79px, 100% - 158px)` }}
            >
              <b>{dateLabel(day().date)}</b>
              <Show when={day().metrics} fallback={<div>No report</div>}>
                {(row) => (
                  <For each={outcomes}>
                    {(k) => (
                      <div>
                        <span>
                          <i class={`dot ${k}`} />
                          {k}
                        </span>
                        {row().runs[k]}
                      </div>
                    )}
                  </For>
                )}
              </Show>
            </div>
          )}
        </Show>
      </div>
    </article>
  )
}

export const Outcomes = (p: { stats: DailyReport }) => {
  const ring = createMemo(() => {
    let angle = 0

    return `conic-gradient(${outcomes
      .map((k) => {
        const a = angle

        angle += (FULL_TURN_DEGREES * p.stats.runs[k]) / Math.max(1, p.stats.attempts)
        return `var(--${k}) ${a}deg ${angle}deg`
      })
      .join(',')})`
  })

  return (
    <article>
      <h2>Run outcomes</h2>
      <div class="distribution">
        <div class="ring" style={{ background: p.stats.attempts ? ring() : 'var(--line)' }}>
          <div>
            <strong>{percent(p.stats.completionRate)}</strong>Complete
          </div>
        </div>
        <div class="legend">
          <For each={outcomes}>
            {(k) => (
              <div>
                <span>
                  <i class={`dot ${k}`} />
                  {k}
                </span>
                <b>{count(p.stats.runs[k])}</b>
              </div>
            )}
          </For>
        </div>
      </div>
    </article>
  )
}

export const Interruptions = (p: { stats: DailyReport }) => {
  const entries = () =>
    Object.entries(p.stats.interruptions)
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1])

  const total = () => sum(Object.values(p.stats.interruptions))

  return (
    <article>
      <div class="heading">
        <h2>Why runs stopped</h2>
        <span class="muted">{total()} total</span>
      </div>
      <p>Paused and blocked runs</p>
      <Show when={total()} fallback={<p class="quiet">No pauses or blocks reported.</p>}>
        <div class="reasons">
          <For each={entries()}>
            {([key, n]) => (
              <div>
                <span>{reasons[key as keyof typeof reasons]}</span>
                <div class="track">
                  <div style={{ width: `${(n * PERCENT) / total()}%` }} />
                </div>
                <b>{n}</b>
              </div>
            )}
          </For>
        </div>
      </Show>
    </article>
  )
}

export const Timing = (p: { stats: DailyReport }) => {
  const [view, setView] = createSignal<'slotSeconds' | 'saveConfirmationSeconds'>('slotSeconds')
  const values = () => p.stats[view()]
  const bounds = () => p.stats.upperBoundsSeconds
  const peak = () => Math.max(1, ...values())
  const [tip, setTip] = createSignal('')

  return (
    <article class="timing">
      <div class="heading">
        <h2>Time to confirm</h2>
        <select
          aria-label="Timing metric"
          onChange={(e) => {
            setView(e.currentTarget.value as ReturnType<typeof view>)
            setTip('')
          }}
        >
          <option value="slotSeconds">Entire slot</option>
          <option value="saveConfirmationSeconds">Save only</option>
        </select>
      </div>
      <Show when={sum(values())} fallback={<p class="quiet">No confirmed timings reported.</p>}>
        <div class="percentiles">
          <span>
            Median <b>{percentile(values(), bounds(), MEDIAN)}</b>
          </span>
          <span>
            95th percentile <b>{percentile(values(), bounds(), P95)}</b>
          </span>
        </div>
        <div class="histogram" onMouseLeave={() => setTip('')}>
          <For each={values()}>
            {(v, i) => {
              const label = () => (i() === bounds().length - 1 ? '>30m' : duration(bounds()[i()]))

              const text = () =>
                `${(i() === 0 ? '0–' : i() === bounds().length - 1 ? '' : `${duration(bounds()[i() - 1])}–`) + label()} · ${count(v)} slots`

              return (
                <button
                  onMouseEnter={() => setTip(text())}
                  onFocus={() => setTip(text())}
                  onBlur={() => setTip('')}
                  onClick={() => setTip(text())}
                  aria-label={text()}
                >
                  <span style={{ height: `${Math.max(2, (v * PERCENT) / peak())}%` }} />
                  <small>{label()}</small>
                </button>
              )
            }}
          </For>
        </div>
        <p aria-live="polite">{tip() || `${count(sum(values()))} observations · Includes time between checks`}</p>
      </Show>
    </article>
  )
}
