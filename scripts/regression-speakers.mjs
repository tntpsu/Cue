#!/usr/bin/env node
// Speaker-feature regression for Cue in Vite `--mode simulator-test`.
// Requires scripts/simulator-ci.sh (or equivalent): Vite on :5176 in
// simulator-test mode + evenhub-simulator on :9897.
//
// Exercises PR #9 via the real transport path with a mocked Worker that
// returns diarized fixtures (see src/sim-fixtures.ts / sim-harness.ts):
//   a. Labels on → S1/S2 captions, line length ≤ 76, screenshot
//   b. Mid-line speaker change → separate turns
//   c. Others-only: wearer skipped, other answered, filter fallback
//   d. Labels off (default): no tags
//   e. Settings persist across reload (default off)
//   f. Worker /transcribe includes or omits diarize as expected
//
// Skips cleanly when the harness is not present (normal `npm run sim`).

import { writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SIM_BASE = 'http://127.0.0.1:9897'
const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(HERE, '..', 'tests', 'screenshots-regression')
const CAPTION_LINE_MAX = 76

let lastConsoleId = -1
let pass = 0
let fail = 0
const failures = []

async function ping() {
  const r = await fetch(`${SIM_BASE}/api/ping`)
  if (!r.ok) throw new Error(`simulator not reachable on ${SIM_BASE}`)
}
async function input(action) {
  const r = await fetch(`${SIM_BASE}/api/input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  })
  if (!r.ok) throw new Error(`input ${action} failed: ${r.status}`)
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function fetchConsoleEntries() {
  const r = await fetch(`${SIM_BASE}/api/console`)
  const body = await r.json()
  return body.entries ?? []
}

async function waitForConsole(predicate, { timeoutMs = 20_000, label } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const entries = await fetchConsoleEntries()
    const fresh = entries.filter(e => e.id > lastConsoleId)
    for (const e of fresh) {
      if (typeof e.message === 'string' && predicate(e.message)) {
        lastConsoleId = e.id
        return e
      }
      if (e.id > lastConsoleId) lastConsoleId = e.id
    }
    await sleep(200)
  }
  throw new Error(`timed out waiting for console: ${label ?? '(unlabeled)'}`)
}

async function drainConsole() {
  const entries = await fetchConsoleEntries()
  if (entries.length > 0) lastConsoleId = entries[entries.length - 1].id
  return entries
}

function recentMessages(entries, sinceId) {
  return entries.filter(e => e.id > sinceId && typeof e.message === 'string').map(e => e.message)
}

async function screenshot(name) {
  await mkdir(OUT_DIR, { recursive: true })
  const r = await fetch(`${SIM_BASE}/api/screenshot/glasses`)
  const buf = Buffer.from(await r.arrayBuffer())
  await writeFile(join(OUT_DIR, `${name}.png`), buf)
}

function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`)
    pass += 1
  } else {
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
    failures.push(label)
    fail += 1
  }
}

function parseDisplay(msg) {
  const m = msg.match(/\[cue:display\] lines=(\d+) maxLen=(\d+) text=(.*)$/)
  if (!m) return null
  try {
    return { lines: Number(m[1]), maxLen: Number(m[2]), text: JSON.parse(m[3]) }
  } catch {
    return null
  }
}

async function runSession(scenarioId, { timeoutMs = 25_000, shot } = {}) {
  const before = await drainConsole()
  const since = before.length > 0 ? before[before.length - 1].id : lastConsoleId
  await input('click')
  await waitForConsole(m => m.includes('mic=on') && m.includes('stage=live'), {
    label: `${scenarioId} mic on`,
    timeoutMs: 5_000,
  })
  const done = await waitForConsole(
    m => m.includes('[cue:sim] scenario-complete') && m.includes(`id=${scenarioId}`),
    { label: `${scenarioId} complete`, timeoutMs },
  )
  // Collect display + fetch logs from this session window.
  const entries = await fetchConsoleEntries()
  const msgs = recentMessages(entries, since)
  const displays = msgs.map(parseDisplay).filter(Boolean)
  const fetches = msgs.filter(m => m.includes('[cue:fetch]'))
  const suggests = msgs.filter(m => m.includes('[cue:sim] suggest#'))
  // Capture while the session is still live; after mic off the idle screen replaces it.
  if (shot) await screenshot(shot)
  await input('click')
  await waitForConsole(m => m.includes('mic=off'), { label: `${scenarioId} mic off`, timeoutMs: 5_000 })
  // Allow harness to arm the next scenario / maybe reload.
  await sleep(500)
  return { done, displays, fetches, suggests, msgs }
}

async function main() {
  console.log('Cue speaker regression (simulator-test)')
  console.log(`  simulator: ${SIM_BASE}`)
  console.log()

  try {
    await ping()
  } catch {
    if (process.env.CUE_E2E_REQUIRE_SPEAKERS === '1') {
      console.log('  ✗ simulator not reachable (required by scripts/simulator-ci.sh)')
      console.log('Result: 0 passed, 1 failed')
      process.exit(1)
    }
    console.log('  (skip) simulator not reachable — run via scripts/simulator-ci.sh / npm run test:e2e:ci')
    console.log('Result: 0 passed, 0 failed (skipped)')
    return
  }
  // The harness logs ready/hydrated during app boot, before this script starts,
  // so look through the whole console history rather than only new entries.
  const isReady = m => typeof m === 'string' && (m.includes('[cue:sim] ready') || m.includes('[cue:sim] hydrated'))
  let ready = (await fetchConsoleEntries()).find(e => isReady(e.message))
  if (!ready) {
    try {
      ready = await waitForConsole(m => isReady(m), { timeoutMs: 8_000, label: 'sim harness ready' })
    } catch {
      ready = undefined
    }
  }
  if (!ready) {
    // Under scripts/simulator-ci.sh the harness MUST be present: a missing
    // harness is a failure, never a silent skip (which would look green in CI).
    if (process.env.CUE_E2E_REQUIRE_SPEAKERS === '1') {
      console.log('  ✗ simulator-test harness not detected (required by scripts/simulator-ci.sh)')
      console.log('Result: 0 passed, 1 failed')
      process.exit(1)
    }
    console.log('  (skip) simulator-test harness not detected — run via scripts/simulator-ci.sh')
    console.log('Result: 0 passed, 0 failed (skipped)')
    return
  }
  await drainConsole()
  check('simulator-test harness ready', true, ready.message.slice(0, 80))

  // --- e early: default hydrate is labels off (before content scenarios) ---
  console.log('e. Settings default / persistence')
  const bootMsgs = (await fetchConsoleEntries()).map(e => e.message).filter(m => typeof m === 'string')
  const hydrated = [...bootMsgs].reverse().find(m => m.includes('[cue:sim] hydrated'))
  check(
    'default speakerLabels is off on hydrate',
    !!hydrated && hydrated.includes('speakerLabels=false'),
    hydrated ?? '(missing)',
  )

  // If we landed mid settings round-trip, wait it out then exit.
  if (bootMsgs.some(m => m.includes('settings-roundtrip-ok'))) {
    check('settings round-trip already complete', true)
    console.log()
    console.log(`Result: ${pass} passed, ${fail} failed`)
    if (fail > 0) process.exit(1)
    return
  }
  if (bootMsgs.some(m => m.includes('persisting speakerLabels='))) {
    const done = await waitForConsole(m => m.includes('settings-roundtrip-ok'), {
      timeoutMs: 30_000,
      label: 'settings round-trip',
    })
    check('settings round-trip persists across reloads', !!done, done.message)
    console.log()
    console.log(`Result: ${pass} passed, ${fail} failed`)
    if (fail > 0) process.exit(1)
    return
  }

  // --- d + f: labels off ---
  console.log('d/f. Labels off (default) + diarize=0')
  {
    const s = await runSession('labels-off-default', { shot: '10-speakers-labels-off' })
    const last = s.displays.at(-1)
    check('labels off: no S1/S2 tags in display', !!last && !last.text.includes('[S1]') && !last.text.includes('[S2]'), last?.text.slice(0, 120))
    check(
      'labels off: /transcribe omits diarize (diarize=0)',
      s.fetches.some(m => m.includes('/transcribe') && m.includes('diarize=0')),
      s.fetches.filter(m => m.includes('/transcribe')).slice(-1)[0] ?? '(no fetch)',
    )
    check('labels off: suggest still fires for other speech', s.suggests.length >= 1, `${s.suggests.length} suggests`)
  }

  // --- a + f: labels on ---
  console.log('a/f. Labels on: S1/S2 + line length + diarize')
  {
    const s = await runSession('labels-on-captions', { shot: '11-speakers-labels-on' })
    const tagged = s.displays.filter(d => d.text.includes('[S1]') || d.text.includes('[S2]'))
    check('labels on: captions include S1 and S2', tagged.some(d => d.text.includes('[S1]')) && tagged.some(d => d.text.includes('[S2]')))
    check(
      'labels on: no display line exceeds caption limit',
      s.displays.every(d => d.maxLen <= CAPTION_LINE_MAX),
      `max observed ${Math.max(0, ...s.displays.map(d => d.maxLen))}`,
    )
    check(
      'labels on: /transcribe has no diarize=0',
      s.fetches.some(m => m.includes('/transcribe') && !m.includes('diarize=0')),
      s.fetches.filter(m => m.includes('/transcribe')).slice(-1)[0] ?? '(no fetch)',
    )
  }

  // --- b: mid-line speaker change ---
  console.log('b. Mid-line speaker change')
  {
    const s = await runSession('mid-line-speaker-change', { shot: '12-speakers-midline' })
    // The wearer's own turn renders as "[S2 (you)]", so accept an optional (you) suffix.
    const hasS2 = text => /\[S2( \(you\))?\]/.test(text)
    const hit = s.displays.find(d => d.text.includes('[S1]') && hasS2(d.text))
    check('mid-line change: both S1 and S2 turns appear', !!hit, hit?.text.slice(0, 160))
    // Separate turns: S1 line should not contain the S2 utterance text.
    if (hit) {
      const lines = hit.text.split('\n')
      const s1 = lines.find(l => l.includes('[S1]'))
      const s2 = lines.find(l => hasS2(l))
      check('mid-line change: S1 turn does not merge S2 text', !!s1 && !s1.includes('switch speakers'), s1)
      check('mid-line change: S2 turn present', !!s2 && s2.includes('switch'), s2)
    } else {
      check('mid-line change: S1 turn does not merge S2 text', false)
      check('mid-line change: S2 turn present', false)
    }
  }

  // --- c: others-only ---
  console.log('c. Others-only filter')
  {
    const skipped = await runSession('others-only-wearer-skipped')
    check('others-only: wearer question does not call /suggest', skipped.suggests.length === 0, `${skipped.suggests.length} suggests`)

    const answered = await runSession('others-only-other-answered')
    check('others-only: confirmed-other question is answered', answered.suggests.length >= 1, `${answered.suggests.length} suggests`)
    check(
      'others-only: OTHER tag on confirmed-other caption',
      answered.displays.some(d => d.text.includes('[OTHER]') && d.text.includes('meeting')),
    )

    const filtered = await runSession('others-only-word-filter')
    check('others-only: self-word drop still answers other question', filtered.suggests.length >= 1, `${filtered.suggests.length} suggests`)

    const fallback = await runSession('others-only-filter-fallback', { shot: '13-speakers-others-only' })
    check(
      'others-only: non-question remnant fallback does not answer',
      fallback.suggests.length === 0,
      `${fallback.suggests.length} suggests`,
    )
  }

  // --- e: settings round-trip (harness reloads after all-scenarios-done) ---
  console.log('e. Settings persistence round-trip')
  await waitForConsole(m => m.includes('all-scenarios-done') || m.includes('persisting speakerLabels=true'), {
    timeoutMs: 10_000,
    label: 'start settings round-trip',
  })
  const roundtrip = await waitForConsole(m => m.includes('settings-roundtrip-ok'), {
    timeoutMs: 45_000,
    label: 'settings round-trip ok',
  })
  check('settings toggle persists across reloads (on then off)', !!roundtrip, roundtrip.message)
  // After round-trip, default-off hydrate should appear again.
  const after = (await fetchConsoleEntries()).map(e => e.message).filter(m => typeof m === 'string')
  const lastHydrate = [...after].reverse().find(m => m.includes('[cue:sim] hydrated'))
  check(
    'after round-trip hydrate ends with labels off',
    !!lastHydrate && lastHydrate.includes('speakerLabels=false'),
    lastHydrate ?? '(missing)',
  )
  await screenshot('14-speakers-settings')

  console.log()
  console.log(`Result: ${pass} passed, ${fail} failed`)
  if (fail > 0) {
    console.log('Failures:')
    for (const f of failures) console.log(`  - ${f}`)
    process.exit(1)
  }
}

main().catch(err => {
  console.error('FATAL:', err.message)
  process.exit(1)
})
