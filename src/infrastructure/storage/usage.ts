import { createHmac } from 'node:crypto'

import { DAY_MS, utcDay as utc, utcMonth } from '../../shared/time.ts'
import type { UsageReport } from '../../application/ops/contracts.ts'
import type { UsageCall } from '../../application/usage/calls.ts'

export const usageName = 'ops:tools:v1'
const day = DAY_MS
// The newest 30 days are kept: today and the 29 before it.
const RETAINED_PAST_DAYS = 29
const LABEL_LENGTH = 10

export const playerKey = (secret: string, id: string) => createHmac('sha256', secret).update(`usage/player/v1/${id}`).digest('hex')
type Totals = { calls: number; errors: number; players: number; ms: number }
type Group = Totals & { name: string }

const ready = new WeakSet<DurableObjectStorage>()

const database = (storage: DurableObjectStorage) => {
  const sql = storage.sql

  if (ready.has(storage)) return sql
  sql.exec(`CREATE TABLE IF NOT EXISTS usage (
    day TEXT, actor TEXT, tool TEXT, client TEXT, country TEXT,
    calls INTEGER, errors INTEGER, ms INTEGER,
    PRIMARY KEY (day,actor,tool,client,country)
  ) WITHOUT ROWID`)
  ready.add(storage)
  return sql
}

export const recordCall = async (storage: DurableObjectStorage, actor: string, call: UsageCall, now: number) => {
  const sql = database(storage)
  const alarm = await storage.getAlarm()

  if (alarm === null) await storage.setAlarm((Math.floor(now / day) + 1) * day)
  sql.exec(
    `INSERT INTO usage VALUES (?,?,?,?,?,1,?,?)
    ON CONFLICT DO UPDATE SET calls=calls+1,errors=errors+excluded.errors,ms=ms+excluded.ms`,
    utc(now),
    actor,
    call.tool,
    call.platform,
    call.country,
    Number(call.failed),
    Math.max(0, Math.round(call.ms)),
  )
}

export const forgetPlayer = (storage: DurableObjectStorage, actor: string) => {
  database(storage).exec('DELETE FROM usage WHERE actor=?', actor)
}

export const expireUsage = async (storage: DurableObjectStorage, now: number) => {
  const sql = database(storage)

  sql.exec('DELETE FROM usage WHERE day<?', utc(now - RETAINED_PAST_DAYS * day))
  if (sql.exec('SELECT 1 FROM usage LIMIT 1').toArray().length) await storage.setAlarm((Math.floor(now / day) + 1) * day)
}

export const usageReport = (
  storage: DurableObjectStorage,
  secret: string,
  days: number,
  now: number,
): UsageReport & { from: string; asOf: string } => {
  const fields = 'coalesce(sum(calls),0) calls, coalesce(sum(errors),0) errors, count(distinct actor) players, coalesce(sum(ms),0) ms'

  const sql = database(storage)
  const from = utc(now - (days - 1) * day)

  const groups = (key: 'tool' | 'client' | 'country' | 'day') =>
    sql.exec<Group>(`SELECT ${key} name, ${fields} FROM usage WHERE day>=? GROUP BY ${key} ORDER BY calls DESC,name`, from).toArray()

  const totals = sql.exec<Totals>(`SELECT ${fields} FROM usage WHERE day>=?`, from).one()

  // Monthly display aliases. The persistent pseudonym never leaves this object.
  const people = sql
    .exec<{ actor: string; calls: number; errors: number; lastDay: string; days: number; clients: string }>(
      `SELECT actor,sum(calls) calls,sum(errors) errors,max(day) lastDay,count(distinct day) days,
    group_concat(distinct client) clients FROM usage WHERE day>=? GROUP BY actor
    ORDER BY lastDay DESC,calls DESC,actor LIMIT 100`,
      from,
    )
    .toArray()
    .map(({ actor, ...row }) => ({
      ...row,
      label: createHmac('sha256', secret)
        .update(`usage/display/${utcMonth(now)}/${actor}`)
        .digest('hex')
        .slice(0, LABEL_LENGTH),
    }))

  return {
    totals,
    people,
    tools: groups('tool'),
    countries: groups('country'),
    platforms: groups('client'),
    daily: groups('day'),
    from,
    asOf: new Date(now).toISOString(),
  }
}
