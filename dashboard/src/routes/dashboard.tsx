import { createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { Usage } from '../usage';
import { Activity, Icon, Interruptions, Outcomes, Timing, Totals } from '../charts';
import { aggregate, count, dateLabel, example, outcomes, type Day, type Feed } from '../model.ts';

function Operations(p:{stats:ReturnType<typeof aggregate>}) {
  const labels={profile:'Inventory & gear',item:'Item details',TransferItem:'Transfers',EquipItems:'Equips',
    InsertSocketPlugFree:'Socket changes',SnapshotLoadout:'Loadout saves',readback:'Save checks'};
  const rows=()=> (Object.keys(labels) as (keyof typeof labels)[]).map(k=>({
    label:labels[k],...p.stats.timing[k]
  })).filter(r=>r.calls).sort((a,b)=>b.ms-a.ms);
  const seconds=(ms:number)=>(ms/1000).toLocaleString('en-US',{maximumFractionDigits:1})+'s';
  return <Show when={rows().length}><article class="table">
    <div class="heading"><h2>Where time goes</h2></div>
    <p>{seconds(p.stats.timing.execution.ms)} executing builds and {seconds(p.stats.timing.backoff.ms)} in scheduled waits. Request times can overlap.</p>
    <div class="overflow"><table><thead><tr><th>Operation</th><th>Calls</th><th>Mean time</th><th>Total time</th><th>Errors</th></tr></thead>
      <tbody><For each={rows()}>{r=><tr><th>{r.label}</th><td>{count(r.calls)}</td><td>{count(Math.round(r.ms/r.calls))} ms</td>
        <td>{seconds(r.ms)}</td><td>{count(r.errors)}</td></tr>}</For></tbody></table></div>
  </article></Show>;
}

function DailyTable(p:{days:Day[],sample:boolean}) {
  function download() {
    const csv=['UTC date,Completed,Paused,Blocked,Cancelled,Confirmed slots,Retries,Stale reads',
      ...p.days.map(({date,metrics:m})=>[date,...outcomes.map(k=>m?.runs[k]),m?.confirmed,m?.retries,m?.stale].join(','))].join('\r\n');
    const url=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));
    const link=document.createElement('a');
    link.download=(p.sample?'screeb-sample-':'screeb-queue-')+p.days.at(-1)!.date+'.csv';
    link.href=url;
    link.click();
    setTimeout(()=>URL.revokeObjectURL(url),500);
  }
  return <article class="table">
    <div class="heading"><h2>Daily reports</h2><button class="link" onClick={download}><Icon name="download"/>Export CSV</button></div>
    <div class="overflow"><table><thead>
      <tr><th>Date (UTC)</th><th>Completed</th><th>Paused</th><th>Blocked</th><th>Cancelled</th><th>Slots saved</th><th>Retries</th><th>Stale reads</th></tr>
    </thead><tbody><For each={p.days.toReversed()}>{d=><tr><th>{dateLabel(d.date)}</th>
      <Show when={d.metrics} fallback={<td class="muted" colspan={7}>No report</td>}>{m=><>
        <For each={outcomes}>{k=><td>{count(m().runs[k])}</td>}</For>
        <td>{count(m().confirmed)}</td><td>{count(m().retries)}</td><td>{count(m().stale)}</td>
      </>}</Show>
    </tr>}</For></tbody></table></div>
  </article>;
}

export default function Dashboard() {
  const [usage,setUsage]=createSignal(false);
  const [range,setRange]=createSignal(14);
  const [feed,setFeed]=createSignal<Feed>();
  const [status,setStatus]=createSignal<'loading'|'ready'|'locked'|'denied'|'error'>('loading');
  const [sample,setSample]=createSignal<Feed>();
  const [busy,setBusy]=createSignal(false);
  const current=()=>sample()??feed();
  const days=createMemo(()=>current()?.days.slice(-range())??[]);
  const stats=createMemo(()=>aggregate(days()));
  async function refresh() {
    if (busy() || sample()) return;
    setBusy(true);
    try {
      const response=await fetch('/api/queue-reports',{cache:'no-store',signal:AbortSignal.timeout(12000)});
      if (response.status===401 || response.status===403) {
        setFeed(undefined);
        setStatus(response.status===401?'locked':'denied');
        return;
      }
      if (!response.ok) throw Error();
      const data=await response.json() as Feed;
      if (!data.days?.length) throw Error();
      setFeed(data);
      setStatus('ready');
    } catch { setStatus('error'); }
    finally { setBusy(false); }
  }
  onMount(()=>{
    void refresh();
    const update=()=>{ if (!document.hidden && (status()==='ready' || status()==='error')) void refresh(); };
    const timer=setInterval(update,120000);
    document.addEventListener('visibilitychange',update);
    onCleanup(()=>{ clearInterval(timer); document.removeEventListener('visibilitychange',update); });
  });
  const denied=(code:number)=>{setFeed(undefined);setStatus(code===401?'locked':'denied');};
  const preview=()=>setSample(example(new Date()));

  return <>
    <header><div class="bar">
      <a class="brand" href="/" rel="external"><img src="/assets/screeb.svg" alt=""/>Screeb</a>
      <span class="divider">/</span><span>Monitoring</span>
      <div class="actions">
        <Show when={sample()} fallback={<Show when={feed()}>
          <span class="time">Checked {current()?.asOf.slice(11,16)} UTC</span>
          <button class="refresh" disabled={busy()} aria-label="Refresh reports" onClick={refresh}><Icon name="retry"/></button>
          <a href="/account" rel="external">Account</a>
        </Show>}>
          <button class="link" onClick={()=>{setSample(undefined);void refresh()}}>Exit sample <Icon name="arrow"/></button>
        </Show>
      </div>
    </div></header>
    <main>
      <Show when={current()} fallback={
        <div class="gate" role="status">
          <img src="/assets/screeb.svg" alt="" width="86" height="86"/>
          <h1>Queue health</h1>
          <Show when={status()!=='loading'} fallback={<p>Checking access…</p>}>
            <p>{status()==='error'?'Reports are unavailable right now. Try again in a moment.':
              status()==='denied'?'This Bungie account doesn’t have access to production reports.':
              'Sign in with the operator account to see loadout saves, delays and MCP usage.'}</p>
            <Show when={status()!=='error'} fallback={<button class="primary" onClick={refresh}>Try again</button>}>
              <a class="primary" href="/signin?next=dashboard" rel="external"><Icon name="lock"/>{status()==='denied'?'Switch Bungie account':'Sign in with Bungie'}</a>
            </Show>
            <button class="link" onClick={preview}>Explore sample data <Icon name="arrow"/></button>
          </Show>
        </div>
      }>
        <nav aria-label="Monitoring reports">
          <button aria-pressed={!usage()} onClick={()=>setUsage(false)}>Queue</button>
          <button aria-pressed={usage()} onClick={()=>setUsage(true)}>Usage</button>
        </nav>
        <div class="intro">
          <div>
            <div class="eyebrow"><i class={'dot '+(sample()?'paused':'completed')}/>{sample()?'Sample data':'Production'} <span>/</span> Destiny 2</div>
            <h1>{usage()?'MCP usage':'Queue health'}</h1>
            <p>{dateLabel(days()[0].date)} – {dateLabel(days().at(-1)!.date)} UTC · {usage()?'Authenticated calls':stats().reported+' of '+days().length+' days reported'}</p>
          </div>
          <div class="range" role="group" aria-label="Date range"><For each={[7,14,30]}>{n=>
            <button aria-pressed={range()===n} onClick={()=>setRange(n)}>{n} days</button>
          }</For></div>
        </div>
        <Show when={!sample() && status()==='error'}><p role="alert">Refresh failed. Showing the last available reports.</p></Show>
        <Show when={!usage()} fallback={<Usage days={days()} sample={!!sample()} onDenied={denied} preview={preview}/>}>
        <Show when={stats().reported} fallback={<article class="empty">
          <h2>No reports for these dates</h2>
          <p>Reports appear after a production run completes, pauses, blocks or is cancelled. Demo runs are excluded.</p>
          <button class="link" onClick={preview}>Explore sample data <Icon name="arrow"/></button>
        </article>}>
          <Totals stats={stats()} days={days()}/>
          <div class="panels"><Activity days={days()}/><Outcomes stats={stats()}/>
            <Timing stats={stats()}/><Interruptions stats={stats()}/></div>
          <details><summary><Icon name="info"/>How to read these numbers<Icon name="down"/></summary>
            <p>Each start or resume counts as a run when it ends. A blocked run and a successful resume count separately. Empty dates have no report. Demo runs are excluded.</p>
            <p>Retries count scheduled waits. Stale reads count rejected observations. Slot time includes pauses. Save time includes time until the next check. Percentiles show the upper end of the recorded time range.</p>
            <p>Reports cover up to 30 UTC days. This page checks every two minutes while open. New results can take a few minutes to reach the dashboard.</p>
          </details>
          <Operations stats={stats()}/>
          <DailyTable days={days()} sample={!!sample()}/>
        </Show>
        </Show>
      </Show>
    </main>
  </>;
}
