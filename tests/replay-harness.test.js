'use strict'

// The replay harness is the instrument the duplicate-rate claim rests on. An
// instrument with no tests is an assertion, not a measurement — and every case
// below pins a defect that a design review actually found in it.

const test = require('node:test')
const assert = require('node:assert/strict')

const H = require('../tools/dev-probes/replay-duplicates.js')

const mkList = (n) => Array.from({ length: n }, (_, i) => ({ i, gap: i, collisions: 0, target: `t${i}` }))

test('selectDeterministic: the ceiling is applied DURING selection, not by slicing after', () => {
  // The bug: select a stride over all 81, then .slice(0, 30) -> the EARLIEST 30
  // onsets, i.e. a head sample of the session, while the printed message claims
  // it merely "trims the sample". An agent that raises --limit for coverage and
  // hits the quota ceiling would get the opposite of what it asked for.
  const list = mkList(81)
  const capped = H.selectDeterministic(list, 200, 0, 30)
  assert.equal(capped.length, 30)
  const headSample = list.slice(0, 30).map((s) => s.i)
  assert.notDeepEqual(capped.map((s) => s.i), headSample, 'capped selection must not be the head of the list')
  // A real spread reaches the end of the session, not just its first third.
  assert.ok(capped[capped.length - 1].i > 60, `expected spread to reach the tail, got ${capped[capped.length - 1].i}`)
  // And it must equal asking for that many directly.
  assert.deepEqual(capped.map((s) => s.i), H.selectDeterministic(list, 30, 0).map((s) => s.i))
})

test('selectDeterministic: no scenario is picked twice at any offset', () => {
  for (const off of [0, 1, 13, 40, 80]) {
    const picked = H.selectDeterministic(mkList(81), 20, off)
    assert.equal(picked.length, 20)
    assert.equal(new Set(picked.map((s) => s.i)).size, 20, `offset ${off} produced a duplicate`)
  }
})

test('selectStratified: refuses more than per-target scenarios from one cluster', () => {
  // 30 onsets, only 2 targets: an unstratified stride returns 20 pseudo-replicates
  // of 2 situations and a naive CI over them is a confident wrong answer.
  const list = Array.from({ length: 30 }, (_, i) => ({ i, gap: i, collisions: i % 5, target: i % 2 ? 'a.js' : 'b.js' }))
  const { picked } = H.selectStratified(list, { limit: 6, maxCalls: 30, strata: 'gap', perTarget: 2, seedOffset: 0, preferCollisions: true })
  const counts = picked.reduce((a, s) => (a[s.target] = (a[s.target] || 0) + 1, a), {})
  for (const [t, n] of Object.entries(counts)) assert.ok(n <= 2, `target ${t} appeared ${n} times, cap was 2`)
})

test('selectStratified: a binding per-target cap returns FEWER scenarios and reports it', () => {
  // Quietly topping the sample back up from the same file would restore the
  // count while destroying the property the cap buys: the count would look like
  // 8 and behave like 2. Returning 4 with a declared shortfall is the honest
  // answer, and the caller can raise --per-target deliberately.
  const list = Array.from({ length: 30 }, (_, i) => ({ i, gap: i, collisions: 0, target: i % 2 ? 'a.js' : 'b.js' }))
  const { picked, clusters, shortfall } = H.selectStratified(list, { limit: 8, maxCalls: 30, strata: 'gap', perTarget: 2, seedOffset: 0, preferCollisions: true })
  assert.equal(picked.length, 4, '2 targets x cap 2 = 4, not 8')
  assert.equal(clusters, 2)
  assert.equal(shortfall, 4)
  const counts = picked.reduce((a, s) => (a[s.target] = (a[s.target] || 0) + 1, a), {})
  for (const n of Object.values(counts)) assert.equal(n, 2)
})

test('selectStratified: spreads across gap quartiles instead of session position', () => {
  const list = Array.from({ length: 40 }, (_, i) => ({ i, gap: i, collisions: 0, target: `t${i}` }))
  const { picked } = H.selectStratified(list, { limit: 8, maxCalls: 30, strata: 'gap', perTarget: 3, seedOffset: 0, preferCollisions: true })
  const gaps = picked.map((s) => s.gap)
  assert.ok(Math.min(...gaps) < 10, 'low-gap quartile unrepresented')
  assert.ok(Math.max(...gaps) >= 30, 'high-gap quartile unrepresented')
})

test('selectStratified: honours the max-calls ceiling as well as the limit', () => {
  const list = mkList(40)
  const { picked } = H.selectStratified(list, { limit: 30, maxCalls: 5, strata: 'gap', perTarget: 3, seedOffset: 0, preferCollisions: true })
  assert.equal(picked.length, 5)
})

test('classify: TRUNCATED is keyed on output tokens, NOT on stop_reason', () => {
  // stop_reason is itself under test: the truncation-precedence fix makes a cut
  // off tool turn report max_tokens where the pre-fix build reports tool_use.
  // Keying the verdict on it would let a fix under test decide the
  // classification and bias the very comparison this harness exists to make.
  const opts = { maxTokens: 100 }
  const atCap = { calls: [{ name: 'Read', args: { file_path: '/a' } }], usage: { output_tokens: 100 } }
  const preFix = H.classify({ ...atCap, stop: 'tool_use' }, new Set(), 'x', opts)
  const postFix = H.classify({ ...atCap, stop: 'max_tokens' }, new Set(), 'x', opts)
  assert.equal(preFix.verdict, 'TRUNCATED')
  assert.equal(postFix.verdict, 'TRUNCATED')
  assert.equal(preFix.verdict, postFix.verdict, 'the two arms must classify identical output identically')
})

test('classify: an uncapped turn is judged on what it emitted', () => {
  const opts = { maxTokens: 2048 }
  const sig = H.sigOf('Read', { file_path: '/a' })
  const prefix = new Set([sig])
  const repeated = H.classify({ calls: [{ name: 'Read', args: { file_path: '/a' } }], usage: { output_tokens: 10 } }, prefix, sig, opts)
  assert.equal(repeated.verdict, 'REPEATED')
  assert.equal(repeated.repeatedExpected, true)
  const movedOn = H.classify({ calls: [{ name: 'Read', args: { file_path: '/b' } }], usage: { output_tokens: 10 } }, prefix, sig, opts)
  assert.equal(movedOn.verdict, 'MOVED_ON')
  const answered = H.classify({ calls: [], text: 'done', usage: { output_tokens: 10 } }, prefix, sig, opts)
  assert.equal(answered.verdict, 'ANSWERED')
})

test('classify: argument key order does not decide whether a call is a repeat', () => {
  const opts = { maxTokens: 2048 }
  const sig = H.sigOf('Read', { a: 1, b: 2 })
  const res = H.classify({ calls: [{ name: 'Read', args: { b: 2, a: 1 } }], usage: { output_tokens: 5 } }, new Set([sig]), sig, opts)
  assert.equal(res.verdict, 'REPEATED')
})

test('residueOf: protocol markers delivered as prose are detected', () => {
  // An ANSWERED cell that actually leaked `[TOOL CALL]` is a call the parser
  // failed to lift, not a model that reused the earlier result. The numbered
  // closer fix changes parsing, so the arms can differ here on identical output.
  assert.equal(H.residueOf('all done'), false)
  assert.equal(H.residueOf('text [END TOOL CALL] more'), true)
  assert.equal(H.residueOf('[TOOL CALL #3]'), true)
  assert.equal(H.residueOf('see [TOOL RESULT #2: Read]'), true)
  assert.equal(H.residueOf('<agent_final>x</agent_final>'), true)
})

test('mcnemarExact: matches the exact binomial tail', () => {
  assert.ok(Math.abs(H.mcnemarExact(10, 0) - 0.001953125) < 1e-9)
  assert.ok(Math.abs(H.mcnemarExact(9, 1) - 0.021484375) < 1e-9)
  assert.ok(Math.abs(H.mcnemarExact(8, 2) - 0.109375) < 1e-9)
  assert.equal(H.mcnemarExact(0, 0), 1)
  // Symmetric: the test is two-sided, so direction must not change the p-value.
  assert.equal(H.mcnemarExact(3, 7), H.mcnemarExact(7, 3))
})

test('targetOf: paging one file at many offsets is ONE cluster, not many', () => {
  const a = H.targetOf({ command: "sed -n '300,350p' /repo/src/Shell.tsx" })
  const b = H.targetOf({ command: "sed -n '250,300p' /repo/src/Shell.tsx" })
  assert.equal(a, b)
  assert.equal(a, 'Shell.tsx')
  // And a Read of the same file is the same situation as sed-ing it.
  assert.equal(H.targetOf({ file_path: '/repo/src/Shell.tsx' }), 'Shell.tsx')
})

test('targetOf: fileless commands do not all collapse into one bucket', () => {
  const a = H.targetOf({ command: 'tail -500 /tmp/server.log' })
  const b = H.targetOf({ command: 'docker ps -a' })
  assert.notEqual(a, b)
  assert.notEqual(a, '<none>')
  assert.notEqual(b, '<none>')
  // but the same command at different numeric arguments still collapses
  assert.equal(H.targetOf({ command: 'tail -500 /tmp/server.log' }), H.targetOf({ command: 'tail -200 /tmp/server.log' }))
})

test('annotate: collisions count same-tool different-argument calls in between', () => {
  // This is the root-cause-1 dose. Zero collisions means the numbering fix has
  // nothing to disambiguate and the cell can only ever exercise the ledger.
  const mk = (name, input) => ({ name, input, sig: H.sigOf(name, input), mi: 0 })
  const parsed = {
    calls: [
      mk('Read', { file_path: '/a' }),   // 0  <- anchor
      mk('Read', { file_path: '/b' }),   // 1  collision
      mk('Bash', { command: 'ls' }),     // 2  different tool, not a collision
      mk('Read', { file_path: '/c' }),   // 3  collision
      mk('Read', { file_path: '/a' })    // 4  <- onset
    ],
    messages: [{ role: 'user', content: [{ type: 'tool_result', content: 'x' }] }]
  }
  parsed.calls.forEach((c) => { c.mi = 1 })
  const a = H.annotate(parsed, { i: 4, j: 0 })
  assert.equal(a.collisions, 2)
  assert.equal(a.gap, 4)
  assert.equal(a.mutationBetween, false)
})

test('annotate: a mutating call in between marks the repeat as possibly CORRECT', () => {
  const mk = (name, input) => ({ name, input, sig: H.sigOf(name, input), mi: 1 })
  const parsed = {
    calls: [mk('Read', { file_path: '/a' }), mk('Edit', { file_path: '/a' }), mk('Read', { file_path: '/a' })],
    messages: [{ role: 'user', content: [{ type: 'tool_result', content: 'x' }] }]
  }
  const a = H.annotate(parsed, { i: 2, j: 0 })
  assert.equal(a.mutationBetween, true, 're-reading after an edit is correct behaviour, not the failure under test')
})

test('annotate: an empty decision-point result is flagged', () => {
  const mk = (name, input) => ({ name, input, sig: H.sigOf(name, input), mi: 1 })
  const parsed = {
    calls: [mk('Bash', { command: 'x' }), mk('Bash', { command: 'x' })],
    messages: [{ role: 'user', content: [{ type: 'tool_result', content: '(Bash completed with no output)' }] }]
  }
  assert.equal(H.annotate(parsed, { i: 1, j: 0 }).decisionResultEmpty, true)
})

test('parseSse: streaming tool calls are reconstructed with their arguments', () => {
  // Production streams. A harness that only ever measured the non-streaming
  // path is not evidence about the shipped one.
  const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`
  const raw =
    ev({ type: 'message_start', message: { usage: { input_tokens: 10 } } }) +
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read' } }) +
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path"' } }) +
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: ':"/a"}' } }) +
    ev({ type: 'content_block_stop', index: 0 }) +
    ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } })
  const out = H.parseSse(raw)
  assert.equal(out.calls.length, 1)
  assert.equal(out.calls[0].name, 'Read')
  assert.deepEqual(out.calls[0].args, { file_path: '/a' })
  assert.equal(out.stop, 'tool_use')
  assert.equal(out.usage.output_tokens, 7)
})

test('parseSse: text deltas are concatenated and unparseable arguments are preserved', () => {
  const ev = (o) => `data: ${JSON.stringify(o)}\n\n`
  const raw =
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'he' } }) +
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'llo' } }) +
    ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'x', name: 'Bash' } }) +
    ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{oops' } }) +
    ev({ type: 'content_block_stop', index: 1 })
  const out = H.parseSse(raw)
  assert.equal(out.text, 'hello')
  assert.equal(out.calls[0].args.__unparseable, '{oops')
})

test('ledgerAnchor: reports whether the about-to-be-repeated call survived the ledger cap', () => {
  // When the anchor has been evicted by the 6000-byte cap, the ledger half of
  // the treatment is switched OFF for that cell and nothing in the response
  // reveals it. Without this field a treated cell is indistinguishable from an
  // untreated one.
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: '/a.js' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'body of a' }] }
  ]
  const hit = H.ledgerAnchor(messages, 'Read', { file_path: '/a.js' })
  assert.equal(hit.present, true)
  assert.ok(hit.bytes > 0)
  const miss = H.ledgerAnchor(messages, 'Read', { file_path: '/never-called.js' })
  assert.equal(miss.present, false)
})

test('ledgerAnchor: no tool history means no ledger and no anchor', () => {
  const out = H.ledgerAnchor([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], 'Read', { file_path: '/a' })
  assert.equal(out.present, false)
  assert.equal(out.bytes, 0)
})

test('parseArgs: the budget cannot be raised past the externalisation threshold', () => {
  // Above 90 KiB the proxy uploads the context as a document, which is a
  // different subsystem. Measuring repetition across that boundary would
  // silently change what is under test.
  assert.throws(() => H.parseArgs(['--budget', '120']), /externalisation threshold/)
  assert.equal(H.parseArgs(['--budget', '90']).budgetKib, 90)
})

test('parseArgs: defaults target the population the numbering fix is aimed at', () => {
  const o = H.parseArgs([])
  // No built-in transcript default: transcripts are the operator's own sessions, so the harness
  // refuses to run rather than shipping somebody's absolute path. --transcript / TRANSCRIPT supply it.
  assert.equal(o.transcript, '', 'there must be no hardcoded transcript path')
  assert.match(H.parseArgs(['--transcript', '/tmp/s.jsonl']).transcript, /s\.jsonl$/)
  assert.equal(o.resultCap, 1200, 'the p90 real result is 980 B and must survive intact')
  assert.equal(o.strata, 'gap')
  assert.equal(o.perTarget, 3)
})

// Qwen2API-r0b (2026-12-03): the two caps of the harness count CODE POINTS. A sign above U+FFFF is two
// code units, and `slice` counts code units: until now a sign on the edge of --result-cap or --think-cap
// went into the request — the body of /v1/messages, the one place of its class that changes what the
// model sees — as half of itself, which `JSON.stringify` writes as an escape (`\ud83d`, the first half of
// 📝) and the model reads for litter. The caps and their numbers are as they were; what they count is
// signs. Run against the files of main dbaf4a7, the tests with a sign above U+FFFF are red there; the
// control of the BMP and the loose half are green on both trees.

// Signs above U+FFFF: one of the app's logger, one of the plane 2.
const CAP_SIGNS = [['📝 of the logger', '\u{1F4DD}'], ['a sign of the plane 2', '\u{20000}']]
const LONE_HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
// What `JSON.stringify` makes of a loose half; a whole sign is written as it is.
const ESCAPED_HALF = /\\ud[89a-f][0-9a-f]{3}/i
const NO_TRUNCATION = { truncatedResults: 0, truncatedThinking: 0, droppedThinking: 0 }

// A recorded turn up to a repeat of a Read of /a: the tool result of the first call and the thinking
// before the repeat are what the caps cut. Returns what they became and the body of the request as
// `post` writes it — the messages buildMessages returns, stringified.
const replayed = (result, thinking, caps = {}) => {
  const parsed = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: '/a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: result }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking }, { type: 'tool_use', id: 'c2', name: 'Read', input: { file_path: '/a' } }] }
    ],
    calls: [{ mi: 1 }, { mi: 4 }]
  }
  const built = H.buildMessages(parsed, { i: 1, j: 0 }, { ...H.parseArgs([]), ...caps })
  assert.equal(built.windowed, false, 'the prefix fits the budget whole')
  return {
    result: built.messages[2].content[0].content,
    thinking: built.messages[3].content[0].thinking,
    counters: built.counters,
    body: JSON.stringify({ model: 'qwen3.8-max', max_tokens: 256, messages: built.messages, tools: [], stream: false })
  }
}

test('Qwen2API-r0b: the caps count code points — a sign over the code unit of --result-cap and of --think-cap goes to the model whole', () => {
  for (const [what, sign] of CAP_SIGNS) {
    const result = `${'z'.repeat(1199)}${sign}tail`
    const thinking = `${'z'.repeat(399)}${sign}tail`
    // The sign's first code unit is the last one each cap keeps by code units: there the cut ended inside the sign.
    assert.ok(LONE_HALF.test(result.slice(0, 1200)) && LONE_HALF.test(thinking.slice(0, 400)), `${what}: the sign stands over the code unit of the caps`)
    const sent = replayed(result, thinking)
    assert.equal(sent.result, `${'z'.repeat(1199)}${sign}…`, `${what}: the tool result in the request`)
    assert.equal(sent.thinking, `${'z'.repeat(399)}${sign}…`, `${what}: the thinking in the request`)
    assert.deepEqual(sent.counters, { truncatedResults: 1, truncatedThinking: 1, droppedThinking: 0 })
    // The request itself: the sign as it is, and no half of one as an escape.
    assert.equal([...sent.body.matchAll(new RegExp(sign, 'g'))].length, 2, `${what}: both signs are in the body as they are\n${sent.body}`)
    assert.ok(!ESCAPED_HALF.test(sent.body), `${what}: a half of a sign is in the request as an escape\n${sent.body}`)
  }
})

test('Qwen2API-r0b: the control of the BMP — the caps keep what they kept, and 0 is still no cap', () => {
  // The same assertions with no sign above U+FFFF: a text of as many signs as the cap is kept whole;
  // one sign more, the cap's number of signs and an ellipsis. Green on main dbaf4a7 as well.
  for (const sign of ['z', '聊']) {
    const atCap = replayed(sign.repeat(1200), sign.repeat(400))
    assert.equal(atCap.result, sign.repeat(1200), `${JSON.stringify(sign)}: the result at the cap`)
    assert.equal(atCap.thinking, sign.repeat(400), `${JSON.stringify(sign)}: the thinking at the cap`)
    assert.deepEqual(atCap.counters, NO_TRUNCATION)
    const overCap = replayed(`${sign.repeat(1200)}tail`, `${sign.repeat(400)}tail`)
    assert.equal(overCap.result, `${sign.repeat(1200)}…`, `${JSON.stringify(sign)}: the result one sign over the cap`)
    assert.equal(overCap.thinking, `${sign.repeat(400)}…`, `${JSON.stringify(sign)}: the thinking one sign over the cap`)
    assert.deepEqual(overCap.counters, { truncatedResults: 1, truncatedThinking: 1, droppedThinking: 0 })
  }
  const uncapped = replayed('z'.repeat(5000), 'z'.repeat(5000), { resultCap: 0, thinkCap: 0 })
  assert.equal(uncapped.result, 'z'.repeat(5000), 'a cap of 0 does not cut a result')
  assert.equal(uncapped.thinking, 'z'.repeat(5000), 'a cap of 0 does not cut a thinking block')
  assert.deepEqual(uncapped.counters, NO_TRUNCATION)
})

test('Qwen2API-r0b: a text with more code units than its cap and no more code points is not cut — no ellipsis, not counted as truncated; one sign over, the cap in signs', () => {
  // 1400 and 500 code units: by code units both were cut, to 600 and 200 signs.
  for (const [what, sign] of CAP_SIGNS) {
    const within = replayed(sign.repeat(700), sign.repeat(250))
    assert.equal(within.result, sign.repeat(700), `${what}: the result of 700 signs, within the cap of 1200`)
    assert.equal(within.thinking, sign.repeat(250), `${what}: the thinking of 250 signs, within the cap of 400`)
    assert.deepEqual(within.counters, NO_TRUNCATION)
    const over = replayed(sign.repeat(1201), sign.repeat(401))
    assert.equal(over.result, `${sign.repeat(1200)}…`, `${what}: 1201 signs — the first 1200 and an ellipsis`)
    assert.equal(over.thinking, `${sign.repeat(400)}…`, `${what}: 401 signs — the first 400 and an ellipsis`)
    assert.deepEqual(over.counters, { truncatedResults: 1, truncatedThinking: 1, droppedThinking: 0 })
  }
})

test('Qwen2API-r0b: a cap is the first N code points and an ellipsis when the text has more than N code points, and nothing when it has not — every text of up to four kinds, every cap around them', () => {
  // Four kinds of sign: of the ASCII, above U+FFFF, a loose half, and of two bytes of the BMP. What the
  // cap keeps is what `Array.from` counts: the cap reads only the window that can hold what it keeps,
  // and this holds the two equal over every text — the loose half counts as a sign, as it does there.
  const KINDS = ['a', '\u{1F4DD}', '\uD83D', 'é']
  const texts = []
  for (let n = 1; n <= 5; n++) {
    for (let m = 0; m < 4 ** n; m++) {
      let text = ''
      for (let k = 0; k < n; k++) text += KINDS[Math.floor(m / 4 ** k) % 4]
      texts.push(text)
    }
  }
  assert.equal(texts.length, 1364)
  const byCodePoints = (text, cap) => (Array.from(text).length > cap ? `${Array.from(text).slice(0, cap).join('')}…` : text)
  for (const text of texts) {
    for (const cap of [1, 2, 3, 6, 7]) {
      const sent = replayed(text, text, { resultCap: cap, thinkCap: cap })
      const kept = byCodePoints(text, cap)
      assert.equal(sent.result, kept, `the result ${JSON.stringify(text)} under the cap ${cap}`)
      assert.equal(sent.thinking, kept, `the thinking ${JSON.stringify(text)} under the cap ${cap}`)
      assert.equal(sent.counters.truncatedResults, kept === text ? 0 : 1, `the count of the truncated results ${JSON.stringify(text)} under the cap ${cap}`)
      assert.equal(sent.counters.truncatedThinking, kept === text ? 0 : 1, `the count of the truncated thinking ${JSON.stringify(text)} under the cap ${cap}`)
    }
  }
})
