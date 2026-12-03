const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

// The window reader of tools/prod-host (Qwen2API-jva, 02.12.2026), taken line for line from the volatile
// reader the rollout session of 01.12.2026 wrote for its window. It reads the masked copies of a window —
// what fetch-logs.sh keeps — and says what they hold. Here it reads the synthetic masked logs of
// tests/fixtures/window-look, and what is pinned is what made the reader worth keeping: the pairing of a
// cancelled stream with its head line by the stream's own start (a line's time less the milliseconds it
// names, ±20 ms — the order of the lines of a pair proves nothing), the tails «— proxy <letter>» by letter,
// the steps of a sign-in by time, and the app's lines of the batches recognized while they are fresh.
// This file is also what the mutation run of the reader turns red (Qwen2API-jva).

const tool = path.join(__dirname, '..', 'tools', 'prod-host', 'window-look.js')
const fixtures = path.join(__dirname, '..', 'tests', 'fixtures', 'window-look')

const look = t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-look-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    // The fixtures are the masked copies of a window, under the names fetch-logs.sh keeps them by —
    // the .log of the tree are ignored, so here they stand as .txt and are copied into place.
    for (const name of ['worker.masked.log', 'app.masked.log']) fs.copyFileSync(path.join(fixtures, name.replace(/\.log$/, '.txt')), path.join(dir, name))
    const out = path.join(dir, 'look.txt')
    const result = spawnSync(process.execPath, [tool, dir, out], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return fs.readFileSync(out, 'utf8')
}

test('window-look.js: without a directory and an out file it says its usage and ends with 2', () => {
    const result = spawnSync(process.execPath, [tool], { encoding: 'utf8' })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /usage: node window-look\.js <dir with worker\.masked\.log and app\.masked\.log> <out file>/)
})

test('window-look.js: the window of the two logs, the calls by hours, and the totals', t => {
    const out = look(t)
    assert.ok(out.includes('window: worker 09:00:00 .. 10:03:00 (25 lines) | app 09:00:00 .. 10:11:00 (23 lines)'), out.split('\n')[0])
    // The start flags are continuation lines of the app's block: no time of their own, all three named.
    assert.ok(out.includes('--- app start flags: 3 (first null, last null)'), 'the start flags')
    assert.ok(out.includes('      completionsTransport: stream'), 'a flag line as it stands')
    assert.ok(out.includes('--- worker start: 1 (first 09:00:00, last 09:00:00)'), 'the worker start')
    assert.ok(out.includes('--- pages opened (resident-open ok): the counts of pages named: 2 (first null, last null)\n  3/16\n  4/16'), 'the counts of pages named')
    // Two hours; the row is the twelve worker columns and the seven app ones, in the order of the header.
    assert.ok(out.includes('=== per hour, UTC: hour | chats/new 200 | chats/new refused | head 200 | head 5xx | ended | cancelled | failed | token ok | token failed | road failures | session acquired | signin-step | usage lines | whole retry begun | whole retry delivered | daily notice | exhausted (429 way) | ERROR lines | WARN lines'), 'the header of the hours')
    assert.match(out, /^09 \| 2 \| 1 \| 2 \| 1 \| 1 \| 3 \| 1 \| 1 \| 1 \| 2 \| 0 \| 4 \| 1 \| 1 \| 1 \| 0 \| 0 \| 0 \| 2$/m)
    assert.match(out, /^10 \| 1 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \| 0 \| 1 \| 0 \| 0 \| 0 \| 0 \| 1 \| 1 \| 5 \| 8$/m)
    assert.ok(out.includes('=== totals: chats/new 200 3 | chats/new refused 1 | head 200 2 | head 5xx 1 | ended 1 | cancelled 3 | failed 1 | token ok 1 | token failed 1 | road failures 2 | session acquired 1 | signin-step 4 | usage lines 1 | whole retry begun 1 | whole retry delivered 1 | daily notice 1 | exhausted (429 way) 1 | ERROR lines 5 | WARN lines 10'), 'the totals')
})

// Qwen2API-byl: the worker names the proxy of a line by a letter in its tail «— proxy <letter>». The letter
// is read with the comma form too («— proxy G, retried»), and the line is classed by its own words: a token
// refresh that succeeded, a failure, the rest.

test('window-look.js: the tails «— proxy <letter>» by shape and by letter, and the steps of a sign-in by time (byl)', t => {
    const out = look(t)
    assert.ok(out.includes('--- WORKER lines with a tail "— proxy …" (by shape): 8 lines, 8 shapes'), 'the tails by shape')
    const byLetter = JSON.parse(/--- tails by proxy letter: (.+)/.exec(out)[1])
    assert.deepEqual(byLetter, {
        'G (token ok)': 1,   // the token refresh that succeeded
        'A (a failure)': 1,  // token-refresh failed
        'B (a failure)': 2,  // egress_failed, and the browser's net::ERR_
        'G (other)': 2,      // two signin-step lines, one with the comma form of the tail
        'A (other)': 1,
        'B (other)': 1
    })
    assert.ok(out.includes('--- sign-in steps: name | count | ms min / median / max\n  open page | 3 | 650 / 812 / 1000\n  form filled | 1 | 420 / 420 / 420'), 'the steps by time')
})

// Qwen2API-3bo: a stream's lines share one start — the time of a line less the milliseconds it names. A
// cancelled line whose start matches a head line's («-> <status>») within 20 ms is a stream that had a head;
// one that matches none is a stream cancelled before any head was written. The order of the lines proves
// nothing: in the fixture the paired cancelled line stands before its head line, where a search backwards
// finds nothing. What the fixture guarantees — and the test holds it to, so the ±20 stays honest: the pair
// differs by 12 ms (not by 0: «within 0» would still pair it), the one without a head by 21 ms, and the
// stream begun in the window's first second is not «begun inside the window».

test('window-look.js: cancelled streams with a head line of the same start and without one — by the start of the stream, ±20 ms (3bo)', t => {
    const out = look(t)
    // What the fixture guarantees, from the fixture itself: the starts and their distances, as the reader
    // derives them — a line's time less the milliseconds it names.
    const workerLines = fs.readFileSync(path.join(fixtures, 'worker.masked.txt'), 'utf8').split('\n').filter(Boolean)
    const stamp = line => { const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})Z/.exec(line); return m ? Date.parse(m[1] + 'Z') : NaN; }
    const msOf = line => { const m = /\((\d+) ms/.exec(line); return m ? Number(m[1]) : NaN; }
    const headAt = stamp(workerLines.find(l => l.includes('09:07:05.100'))) - msOf(workerLines.find(l => l.includes('09:07:05.100')))
    const pairedAt = stamp(workerLines.find(l => l.includes('09:07:04.362'))) - msOf(workerLines.find(l => l.includes('09:07:04.362')))
    const apartAt = stamp(workerLines.find(l => l.includes('09:08:04.279'))) - msOf(workerLines.find(l => l.includes('09:08:04.279')))
    const earlyAt = stamp(workerLines.find(l => l.includes('09:00:00.500'))) - msOf(workerLines.find(l => l.includes('09:00:00.500')))
    assert.equal(Math.abs(headAt - pairedAt), 12, 'the pair converges within the ±20 ms')
    const ownHeadAt = stamp(workerLines.find(l => l.includes('09:08:05.100'))) - msOf(workerLines.find(l => l.includes('09:08:05.100')))
    assert.equal(Math.abs(ownHeadAt - apartAt), 21, 'the headless one diverges by one millisecond past it')
    assert.equal(earlyAt, stamp(workerLines[0]), 'the early one began at the window\'s first stamp')
    // The counts: the pair paired — by the start, though the cancelled line stands before its head in the
    // file —, the 21 ms one and the window's first second's without a head; of them, one begun inside.
    assert.ok(out.includes('=== cancelled streams: with a head line of the same start 1 | without one 2 (of them begun inside the window: 1)'), 'the counts')
    // The headless one begun inside is listed with the request line that follows it in the log.
    assert.ok(out.includes('--- the cancelled lines without a head: begun inside the window, time | stream lasted ms | the request line that follows\n  09:08:04 | 100 | request POST /egress -> 200 5ms'), 'the listing')
    // The milliseconds of all the headless ones — the window's first second's included.
    assert.ok(out.includes('--- the cancelled lines without a head: ms min / median / max 100 / 500 / 500'), 'the ms')
})

test('window-look.js: the app\'s lines of the batches, and the shapes of the ERROR/WARN lines', t => {
    const out = look(t)
    // The whole retries, by reason. The reason is read as [a-z_]+: a reason with a digit comes out cut
    // (upstream_5xx as upstream_) — as the reader reads it, kept as it is.
    assert.ok(out.includes('--- whole retries by reason: {"upstream_":1,"upstream_ (成功)":1,"client_left (不需要)":1}'), 'the reasons')
    // The four batches of the rollout and the roads of 01.12, each by its own lines.
    assert.ok(out.includes('--- APP chats/new road: chats/new через signin-worker не прошёл: 1 (first 10:08:00, last 10:08:00)'), 'the chats/new road')
    assert.ok(out.includes('--- APP switch nowhere (three lines): 3 (first 10:09:00, last 10:09:02)'), 'the switch that had nowhere to start')
    assert.ok(out.includes('--- APP mid_stream lines: 2 (first 10:06:00, last 10:07:00)'), 'mid_stream')
    assert.ok(out.includes('--- APP deliver_error lines: 1 (first 10:07:00, last 10:07:00)'), 'deliver_error')
    assert.ok(out.includes('--- APP lines naming insufficient_quota or a 429: 1 (first 10:05:00, last 10:05:00)'), 'insufficient_quota')
    assert.ok(out.includes('--- APP session refused (mark, retry): 1 (first 10:03:00, last 10:03:00)'), 'the refused session')
    // The shapes: numbers as N, a masked address as <account>; the two 聊天处理错误 lines that differ in
    // their number alone are one shape.
    assert.ok(out.includes('  2x N:N:N [ERROR] [CHAT] ❌ 聊天处理错误 number N (<account>)'), 'the ERROR shape')
    const warnOther = out.split('--- APP WARN line heads other than the known (numbers as N)')[1].split('--- WORKER lines with a failure word')[0]
    assert.ok(warnOther.includes('  1x N:N:N [WARN] [MODEL] has no MODEL_MAP entry for qwenN.N'), 'an unknown WARN shape is listed')
    assert.ok(warnOther.includes('mid_stream_quota'), 'a mid_stream line is a shape there too')
    assert.ok(!warnOther.includes('会话连续'), 'the known WARN is not in the other')
})

// Qwen2API-r0b (2026-12-03): the whole-retry lines are counted and timed — the header line of show() — and
// their lines are not printed: the tail is 0, and show() returns before its rows. They were cut to 60 by code
// units on the way, and never printed; the slice is out, and what the tool prints is as it was.
test('window-look.js: the whole retries are counted and timed, and none of their lines is printed under the header (Qwen2API-r0b)', t => {
  const out = look(t)
  // Three lines of the fixture (09:06:00, 09:06:04, 09:07:00) carry a whole retry by reason.
  assert.ok(
    out.includes('--- APP whole retries by reason (shapes): 3 (first 09:06:00, last 09:07:00)\n--- whole retries by reason: '),
    `the count and the times, and the next header right after them — no line of theirs between\n${out}`
  )
})
