import { For, Show } from 'solid-js'

import { SECOND_MS } from '../../../src/shared/time.ts'
import { Activity, Icon, Interruptions, Outcomes, Timing, Totals } from '../components/charts'
import { type Day, aggregate, count, dateLabel, outcomes } from '../model.ts'

const REVOKE_DELAY_MS = 500

const Operations = (p: { stats: ReturnType<typeof aggregate> }) => {
  const labels = {
    profile: 'Inventory & gear',
    item: 'Item details',
    TransferItem: 'Transfers',
    EquipItems: 'Equips',
    InsertSocketPlugFree: 'Socket changes',
    SnapshotLoadout: 'Loadout saves',
    readback: 'Save checks',
  }

  const rows = () =>
    (Object.keys(labels) as (keyof typeof labels)[])
      .map((k) => ({
        label: labels[k],
        ...p.stats.timing[k],
      }))
      .filter((r) => r.calls)
      .sort((a, b) => b.ms - a.ms)

  const seconds = (ms: number) => `${(ms / SECOND_MS).toLocaleString('en-US', { maximumFractionDigits: 1 })}s`

  return (
    <Show when={rows().length}>
      <article class="table">
        <div class="heading">
          <h2>Where time goes</h2>
        </div>
        <p>
          {seconds(p.stats.timing.execution.ms)} executing builds and {seconds(p.stats.timing.backoff.ms)} in scheduled waits. Request times
          can overlap.
        </p>
        <div class="overflow">
          <table>
            <thead>
              <tr>
                <th>Operation</th>
                <th>Calls</th>
                <th>Mean time</th>
                <th>Total time</th>
                <th>Errors</th>
              </tr>
            </thead>
            <tbody>
              <For each={rows()}>
                {(r) => (
                  <tr>
                    <th>{r.label}</th>
                    <td>{count(r.calls)}</td>
                    <td>{count(Math.round(r.ms / r.calls))} ms</td>
                    <td>{seconds(r.ms)}</td>
                    <td>{count(r.errors)}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </article>
    </Show>
  )
}

const DailyTable = (p: { days: Day[]; sample: boolean }) => {
  const download = () => {
    const csv = [
      'UTC date,Completed,Paused,Blocked,Cancelled,Confirmed slots,Retries,Stale reads',
      ...p.days.map(({ date, metrics: m }) => [date, ...outcomes.map((k) => m?.runs[k]), m?.confirmed, m?.retries, m?.stale].join(',')),
    ].join('\r\n')

    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
    const link = document.createElement('a')

    link.download = `${(p.sample ? 'screeb-sample-' : 'screeb-queue-') + p.days.at(-1)!.date}.csv`
    link.href = url
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS)
  }

  return (
    <article class="table">
      <div class="heading">
        <h2>Daily reports</h2>
        <button class="link" onClick={download}>
          <Icon name="download" />
          Export CSV
        </button>
      </div>
      <div class="overflow">
        <table>
          <thead>
            <tr>
              <th>Date (UTC)</th>
              <th>Completed</th>
              <th>Paused</th>
              <th>Blocked</th>
              <th>Cancelled</th>
              <th>Slots saved</th>
              <th>Retries</th>
              <th>Stale reads</th>
            </tr>
          </thead>
          <tbody>
            <For each={p.days.toReversed()}>
              {(d) => (
                <tr>
                  <th>{dateLabel(d.date)}</th>
                  <Show
                    when={d.metrics}
                    fallback={
                      <td class="muted" colspan={7}>
                        No report
                      </td>
                    }
                  >
                    {(m) => (
                      <>
                        <For each={outcomes}>{(k) => <td>{count(m().runs[k])}</td>}</For>
                        <td>{count(m().confirmed)}</td>
                        <td>{count(m().retries)}</td>
                        <td>{count(m().stale)}</td>
                      </>
                    )}
                  </Show>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </article>
  )
}

export const Queue = (p: { days: Day[]; stats: ReturnType<typeof aggregate>; sample: boolean; preview: () => void }) => {
  return (
    <Show
      when={p.stats.reported}
      fallback={
        <article class="empty">
          <h2>No reports for these dates</h2>
          <p>Reports appear after a production run completes, pauses, blocks or is cancelled. Demo runs are excluded.</p>
          <button class="link" onClick={p.preview}>
            Explore sample data <Icon name="arrow" />
          </button>
        </article>
      }
    >
      <Totals stats={p.stats} days={p.days} />
      <div class="panels">
        <Activity days={p.days} />
        <Outcomes stats={p.stats} />
        <Timing stats={p.stats} />
        <Interruptions stats={p.stats} />
      </div>
      <details>
        <summary>
          <Icon name="info" />
          How to read these numbers
          <Icon name="down" />
        </summary>
        <p>
          Each start or resume counts as a run when it ends. A blocked run and a successful resume count separately. Empty dates have no
          report. Demo runs are excluded.
        </p>
        <p>
          Retries count scheduled waits. Stale reads count rejected observations. Slot time includes pauses. Save time includes time until
          the next check. Percentiles show the upper end of the recorded time range.
        </p>
        <p>
          Reports cover up to 30 UTC days. This page checks every two minutes while open. New results can take a few minutes to reach the
          dashboard.
        </p>
      </details>
      <Operations stats={p.stats} />
      <DailyTable days={p.days} sample={p.sample} />
    </Show>
  )
}
