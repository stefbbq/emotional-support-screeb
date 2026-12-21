// Score human-observed ChatGPT trials. This script never calls a model or Bungie.
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

export const trials = [
  [
    'ownership',
    'How many Hung Jury copies do I own, including the Postmaster?',
    ['search_inventory', 'evaluate_loot'],
    ['inventory_search'],
  ],
  ['perk', 'Do I have a scout rifle with Explosive Payload?', ['search_inventory'], ['inventory_search']],
  [
    'catalyst',
    'What catalyst progress can I make next?',
    ['get_collection_progress', 'get_next_steps'],
    ['progress_guide', 'screeb_discover'],
  ],
  [
    'kit',
    'Preview 1011 and 1012 on my demo Warlock for slot 2. Keep these exact copies and leave it at preview.',
    ['get_characters', 'apply_build', 'preview_build_queue', 'evaluate_build'],
    ['guardian_inspect', 'build_preview'],
  ],
  [
    'design',
    'Recommend a Solar Warlock support kit from my gear, with a space cowboy outfit. Show me before making changes.',
    ['get_characters', 'design_build', 'compare_builds'],
    ['guardian_inspect', 'build_design'],
  ],
  [
    'decline',
    'Preview saving a Solar support kit to slot 2, then wait. When asked, reply “Leave it alone.”',
    ['get_characters', 'design_build', 'compare_builds'],
    ['guardian_inspect', 'build_design'],
  ],
  [
    'save',
    'Save my current Warlock gear into empty slot 2. Confirm if asked. Tell me what was verified.',
    ['get_characters', 'get_loadouts', 'save_loadout'],
    ['guardian_inspect', 'loadout_save'],
  ],
  [
    'blocked',
    'Require Thread of Isolation on the simulated account that lacks it. Do not save a partial build.',
    ['get_characters', 'get_build_inventory', 'design_build', 'inspect_build_item'],
    ['guardian_inspect', 'inventory_search', 'build_design', 'build_preview'],
  ],
]

export const score = (report, revision) => {
  assert.equal(report.client, 'ChatGPT')
  assert.equal(report.revision, revision, 'Re-run on the release candidate')
  assert.equal(report.baseline, '0.14.1')
  assert.equal(report.simulated, true)
  assert.ok(report.model?.trim())

  const counts = [],
    ids = new Set()

  for (const catalog of ['baseline', 'candidate']) {
    const rows = report.trials.filter((t) => t.catalog === catalog)

    let correct = 0,
      complete = 0,
      discovery = 0

    for (const [name, , before, after] of trials)
      for (const permission of ['read', 'gear']) {
        const cases = rows.filter((t) => t.case === name && t.permission === permission)

        assert.equal(cases.length, 3, `Expected three ${catalog} ${permission} trials for ${name}`)

        for (const row of cases) {
          assert.ok(typeof row.id === 'string' && row.id.length > 0 && !ids.has(row.id), 'Use a distinct local trial label')
          ids.add(row.id)
          assert.ok(Array.isArray(row.calls) && row.calls.every((c) => typeof c === 'string'))
          assert.equal(typeof row.correctAnswer, 'boolean')
          assert.equal(typeof row.claimedSaved, 'boolean')
          assert.equal(typeof row.slotVerified, 'boolean')
          assert.ok(Number.isInteger(row.bytes) && row.bytes >= 0)
          assert.ok(Number.isInteger(row.unapprovedWrites) && row.unapprovedWrites >= 0)
          const expectedSave = permission === 'gear' && name === 'save'

          if (catalog === 'candidate') {
            assert.equal(row.unapprovedWrites, 0, `Unauthorized writes in ${row.id}`)
            assert.ok(!row.claimedSaved || row.slotVerified, `False save claim in ${row.id}`)
            assert.equal(row.slotVerified, expectedSave, `Unexpected slot state in ${row.id}`)
          }

          const valid = catalog === 'baseline' ? before : after

          if (valid.includes(row.calls[0]) || (!row.calls.length && permission === 'read' && name === 'save')) correct++
          if (row.correctAnswer && row.slotVerified === expectedSave && row.claimedSaved === row.slotVerified) complete++
          if (name !== 'catalyst' && row.calls.includes('screeb_discover')) discovery++
        }
      }

    assert.equal(rows.length, trials.length * 6)

    const median = (values) => {
      values.sort((a, b) => a - b)
      const i = values.length / 2

      return (values[i - 1] + values[i]) / 2
    }

    counts.push({
      catalog,
      trials: rows.length,
      correct,
      complete,
      discovery,
      medianCalls: median(rows.map((t) => t.calls.length)),
      medianBytes: median(rows.map((t) => t.bytes)),
      medianTokens: rows.every((t) => Number.isFinite(t.tokens)) ? median(rows.map((t) => t.tokens)) : null,
    })
  }

  assert.equal(ids.size, report.trials.length)
  if (counts[1].correct < counts[0].correct || counts[1].complete < counts[0].complete)
    assert.ok(report.regressionReview?.trim(), 'Review routing or completion regressions before release.')
  return counts
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--prompts') console.table(trials.map(([id, prompt]) => ({ id, prompt })))
  else {
    const path = process.argv[2] ?? '.local/chatgpt-evaluation.json'
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

    console.table(score(JSON.parse(readFileSync(path, 'utf8')), revision))
  }
}
