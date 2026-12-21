import { For, Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js'

import { SECOND_MS } from '../../../src/shared/time.ts'
import { type Access, AccessDenied, usageReport } from '../api.ts'
import { type Day, PERCENT, count, dateLabel, percent } from '../model.ts'
import { type Group, type UsageReport, allTools, region } from '../usageModel.ts'
import { sampleUsage } from '../sample/usage.ts'

const DATE_LABELS = 6

const latency = (calls: number, ms: number) =>
  !calls ? '—' : ms / calls >= SECOND_MS ? `${(ms / calls / SECOND_MS).toFixed(1)}s` : `${Math.round(ms / calls)}ms`

const Ranking = (p: { title: string; description: string; rows: Group[]; location?: boolean }) => {
  return (
    <article class="ranking">
      <h2>{p.title}</h2>
      <p>{p.description}</p>
      <div class="rank">
        <For each={p.rows}>
          {(row) => (
            <div>
              <span>{p.location ? region(row.name) : row.name}</span>
              <div class="track">
                <div style={{ width: `${(PERCENT * row.calls) / p.rows[0].calls}%` }} />
              </div>
              <b>{count(row.calls)}</b>
            </div>
          )}
        </For>
      </div>
    </article>
  )
}

const Tools = (p: { report: UsageReport }) => {
  const [search, setSearch] = createSignal('')
  const [order, setOrder] = createSignal('calls')

  const value = (row: Group) =>
    order() === 'latency'
      ? row.ms / Math.max(1, row.calls)
      : order() === 'players'
        ? row.players
        : order() === 'errors'
          ? row.errors
          : row.calls

  const rows = createMemo(() =>
    allTools(p.report)
      .filter((row) => row.name.includes(search().toLowerCase().trim().replaceAll(' ', '_')))
      .sort((a, b) => value(b) - value(a) || b.calls - a.calls || a.name.localeCompare(b.name)),
  )

  return (
    <article class="table tool-list">
      <div class="heading">
        <h2>MCP tools</h2>
        <div class="filters">
          <input
            type="search"
            placeholder="Find a tool"
            aria-label="Find a tool"
            value={search()}
            onInput={(e) => setSearch(e.currentTarget.value)}
          />
          <select aria-label="Sort tools" value={order()} onChange={(e) => setOrder(e.currentTarget.value)}>
            <option value="calls">Most calls</option>
            <option value="players">Most players</option>
            <option value="errors">Most errors</option>
            <option value="latency">Slowest</option>
          </select>
        </div>
      </div>
      <div class="overflow">
        <table>
          <thead>
            <tr>
              <th>Tool</th>
              <th>Calls</th>
              <th>Players</th>
              <th>Errors</th>
              <th>Error rate</th>
              <th>Mean response</th>
            </tr>
          </thead>
          <tbody>
            <For
              each={rows()}
              fallback={
                <tr>
                  <td colspan={6}>No matching tools</td>
                </tr>
              }
            >
              {(tool) => (
                <tr>
                  <th>
                    <code>{tool.name}</code>
                  </th>
                  <td>{count(tool.calls)}</td>
                  <td>{count(tool.players)}</td>
                  <td>{count(tool.errors)}</td>
                  <td>{percent(tool.calls ? tool.errors / tool.calls : null)}</td>
                  <td>{latency(tool.calls, tool.ms)}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
      <p>
        Errors include rejected tool requests. A valid reply about a paused queue counts as a successful response. Response times include
        requested waits.
      </p>
    </article>
  )
}

const Summary = (p: { report: UsageReport; days: Day[] }) => {
  const t = () => p.report.totals
  const [metric, setMetric] = createSignal<'players' | 'calls'>('players')

  const values = createMemo(() =>
    p.days.map((d) => ({ date: d.date, value: p.report.daily.find((row) => row.name === d.date)?.[metric()] ?? 0 })),
  )

  const max = () => Math.max(1, ...values().map((d) => d.value))

  return (
    <>
      <div class="totals usage-totals">
        <article>
          <span>Active players</span>
          <div class="metric">
            <strong>{count(t().players)}</strong>
          </div>
        </article>
        <article>
          <span>Tool calls</span>
          <div class="metric">
            <strong>{count(t().calls)}</strong>
          </div>
        </article>
        <article>
          <span>Tool errors</span>
          <div class="metric">
            <strong>{count(t().errors)}</strong>
            <small>{percent(t().errors / t().calls)}</small>
          </div>
        </article>
        <article>
          <span>Mean response</span>
          <div class="metric">
            <strong>{latency(t().calls, t().ms)}</strong>
          </div>
        </article>
      </div>
      <article class="trend">
        <div class="heading">
          <h2>Daily activity</h2>
          <select aria-label="Daily activity" onChange={(e) => setMetric(e.currentTarget.value as ReturnType<typeof metric>)}>
            <option value="players">Active players</option>
            <option value="calls">Tool calls</option>
          </select>
        </div>
        <div class="histogram">
          <For each={values()}>
            {(day, i) => (
              <button aria-label={`${dateLabel(day.date)} · ${day.value} ${metric()}`}>
                <span style={{ height: `${Math.max(1, (day.value / max()) * PERCENT)}%` }} />
                <b>{day.value}</b>
                <Show
                  when={
                    i() === 0 ||
                    i() === p.days.length - 1 ||
                    (i() % Math.ceil(p.days.length / DATE_LABELS) === 0 && i() < p.days.length - 2)
                  }
                >
                  <small>{dateLabel(day.date)}</small>
                </Show>
              </button>
            )}
          </For>
        </div>
      </article>
      <div class="panels audience">
        <Ranking title="MCP clients" description="Calls by reported assistant or app" rows={p.report.platforms} />
        <Ranking
          title="Request countries"
          description="Calls by network origin, which may be a provider’s server"
          rows={p.report.countries}
          location
        />
      </div>
      <Tools report={p.report} />
      <article class="table">
        <h2>Recent players</h2>
        <p>Up to 100 active Bungie accounts. Labels change monthly. One player can use multiple clients.</p>
        <div class="overflow">
          <table>
            <thead>
              <tr>
                <th>Player label</th>
                <th>Clients</th>
                <th>Active days</th>
                <th>Calls</th>
                <th>Errors</th>
                <th>Last active (UTC)</th>
              </tr>
            </thead>
            <tbody>
              <For each={p.report.people}>
                {(person) => (
                  <tr>
                    <th>
                      <code>{person.label}</code>
                    </th>
                    <td>{person.clients.split(',').join(', ')}</td>
                    <td>{person.days}</td>
                    <td>{count(person.calls)}</td>
                    <td>{count(person.errors)}</td>
                    <td>{dateLabel(person.lastDay)}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </article>
    </>
  )
}

export const Usage = (p: { days: Day[]; sample: boolean; onDenied: (access: Access) => void; preview: () => void }) => {
  const [report, setReport] = createSignal<UsageReport>()
  const [error, setError] = createSignal(false)
  let lastRange = 0

  createEffect(() => {
    const days = p.days

    setError(false)

    if (p.sample) {
      lastRange = 0
      setReport(sampleUsage(days))
      return
    }

    if (lastRange !== days.length) setReport(undefined)
    lastRange = days.length
    const abort = new AbortController()

    onCleanup(() => abort.abort())
    usageReport(days.length, abort.signal)
      .then((data) => {
        if (!abort.signal.aborted) setReport(data)
      })
      .catch((error) => {
        if (abort.signal.aborted) return
        if (error instanceof AccessDenied) return p.onDenied(error.access)
        setReport(undefined)
        setError(true)
      })
  })
  return (
    <Show when={report()} fallback={<p role="status">{error() ? 'Usage reports unavailable. Refresh to try again.' : 'Loading usage…'}</p>}>
      {(r) => (
        <Show
          when={r().totals.calls}
          fallback={
            <article class="empty">
              <h2>No tool calls recorded</h2>
              <p>Usage starts with authenticated tool calls after tracking was enabled. Demo traffic and tool discovery are excluded.</p>
              <button class="link" onClick={p.preview}>
                Explore sample data →
              </button>
            </article>
          }
        >
          <Summary report={r()} days={p.days} />
        </Show>
      )}
    </Show>
  )
}
