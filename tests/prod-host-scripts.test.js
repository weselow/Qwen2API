const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.join(__dirname, '..')
const scripts = path.join(root, 'tools', 'prod-host')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
// The shell the scripts are written for. On Windows the first `bash` of the PATH may be another system's
// (the Linux subsystem's): it would not read these paths, and is not taken for the one.
const probe = spawnSync('bash', ['-c', 'uname -s'], { encoding: 'utf8' })
const bashHere = probe.status === 0 && !(process.platform === 'win32' && /linux/i.test(probe.stdout))

test('every script of tools/prod-host parses', { skip: bashHere ? false : 'no bash here to parse them' }, () => {
    const names = fs.readdirSync(scripts).filter(name => name.endsWith('.sh'))
    assert.ok(names.length >= 12, `${names.length} scripts`)
    for (const name of names) {
        const run = spawnSync('bash', ['-n', path.join(scripts, name)], { encoding: 'utf8' })
        assert.equal(run.status, 0, `${name}: ${run.stderr}`)
    }
})

// Since Qwen2API-skb (2026-11-28): the counter of "requests to /v1/" in v2-verify.sh read lines carrying `/v1/chat`,
// which the app does not write — on 27.11 it said 0 while 63 chat requests had come in an hour (Qwen2API-eaa,
// 27.11, 14:20 UTC). The app says a chat request with `发送聊天请求` (src/utils/request.js); a failed request's
// ERROR line begins with the same words, and is counted too.

test('v2-verify.sh counts the chat requests by a line the app writes', () => {
    // The commands only: the header's comment says what the counter used to read.
    const script = read('tools/prod-host/v2-verify.sh').split('\n').filter(line => !line.startsWith('#')).join('\n')
    assert.match(script, /requests to \/v1\/ \$\(docker logs "\$Q" 2>&1 \| grep -a -c '发送聊天请求'\)/)
    // The counter beside it takes -a too: without, a byte that is not UTF-8 makes grep say "Binary file … matches" for the number.
    assert.match(script, /creation failures \$\(docker logs "\$Q" 2>&1 \| grep -a -c 'Qwen chat creation failed'\)/)
    assert.doesNotMatch(script, /\/v1\/chat/)
    assert.ok(read('src/utils/request.js').includes("logger.network(`发送聊天请求`, 'REQUEST')"), 'reworded: the app\'s line')
})

// Qwen2API-ztm (found by a reading review on 28.11.2026): `del-during <account#> [delay s, 5]` read its delay from the
// fourth argument, which the mode never has — a delay given to it was ignored, and the wait was the 2 s of renew-during.
// The parsing is cut out of the file and run by bash as the script runs it: the preamble’s assignments and the lines
// of a mode up to its first step that is not about arguments.

// The lines of a script from the one that begins with `from` up to the one that begins with `to`.
function cut(lines, from, to) {
    const first = lines.findIndex(line => line.startsWith(from))
    const last = lines.findIndex((line, i) => i > first && line.startsWith(to))
    assert.ok(first >= 0 && last > first, `${from} … ${to}`)
    return lines.slice(first, last).join('\n')
}

test('v2-stream.sh reads the delay of del-during from the third argument — a number, else 5 s — and renew-during as before', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-stream-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const source = read('tools/prod-host/v2-stream.sh')
    const lines = source.split('\n')
    const preamble = cut(lines, 'MODE=${1:?mode}', 'LAST=')
    const script = path.join(dir, 'args.sh').replace(/\\/g, '/')
    const delayOf = (mode, args, echo = '"$DELAY"') => {
        fs.writeFileSync(script, ['set -u', preamble, 'case "$MODE" in', cut(lines, `  ${mode})`, '    barrier'), 'esac', `echo ${echo}`].join('\n') + '\n')
        const run = spawnSync('bash', [script, mode, ...args], { encoding: 'utf8', env: { ...process.env, CONFIRM: 'delete' } })
        assert.equal(run.status, 0, `${mode} ${args.join(' ')}: ${run.stderr}`)
        return run.stdout.trim()
    }
    const delays = (mode, calls, echo) => calls.map(args => [args.join(' ') || '(none)', delayOf(mode, args, echo)])
    // What the usage in the header promises: `del-during <account#> [delay s, 5]`.
    assert.match(source, /v2-stream\.sh del-during <account#> \[delay s, 5\]/)
    assert.deepEqual(delays('del-during', [['1', '7'], ['1'], ['1', 'x'], ['1', ''], ['2', '12']]),
        [['1 7', '7'], ['1', '5'], ['1 x', '5'], ['1 ', '5'], ['2 12', '12']])
    // renew-during <account#> [story|img] [delay s, 2]: the kind is the third argument there and the delay the fourth,
    // and they stay so.
    assert.deepEqual(delays('renew-during', [['1', 'story', '4'], ['1', 'img', '9'], ['1', 'img'], ['1', 'img', 'x'], ['1']], '"$DELAY $KIND"'),
        [['1 story 4', '4 story'], ['1 img 9', '9 img'], ['1 img', '2 img'], ['1 img x', '3 img'], ['1', '2 story']])
    // The delay a mode reads is the one it sleeps by: in the lines of the mode there is one sleep, and it is of "$DELAY".
    for (const mode of ['del-during', 'renew-during']) {
        assert.deepEqual([...cut(lines, `  ${mode})`, '    ;;').matchAll(/\bsleep ([^;\n]+)/g)].map(match => match[1].trim()), ['"$DELAY"'], `${mode}: the sleep`)
    }
})

// Since Qwen2API-skb (2026-11-28), after a reading review: the runbook says of every script here that addresses are masked,
// and four of them masked JWTs only (v2-media.sh, v2-abort.sh, v2-pong.sh) or nothing (v2-verify.sh) — a line of the app's
// `v2 会话已续期` came out with the account whole. A script that reads a container's log carries the rule, in its form that
// takes a local part of one or two characters too; and a line of it that prints the app's log passes the rule, or a mask
// that has it, or counts only, or writes the file the masks are made from.
// Since Qwen2API-9gu, item 4: no script here carries the rule of three at all — the proxy probes masked with it, over
// what they print themselves.

test('every script that reads a container’s log masks account addresses, and a line that prints the app’s log goes through the mask', () => {
    // The rule as the scripts spell it, in sed and in JavaScript.
    const rule = /\(\[A-Za-z0-9\._%\+-\]\{1,3\}\)\[A-Za-z0-9\._%\+-\]\*@\(\[A-Za-z0-9\.-\]\+\)/
    const ruleOfThree = /\(\[A-Za-z0-9\._%\+-\]\{3\}\)\[A-Za-z0-9\._%\+-\]\*@\(\[A-Za-z0-9\.-\]\+\)/
    const masked = line => rule.test(line) || line.includes('| mask') || /grep -a? -c /.test(line) || line.includes('> "$OUT/')
    let readers = 0
    for (const name of fs.readdirSync(scripts).filter(name => name.endsWith('.sh'))) {
        const script = fs.readFileSync(path.join(scripts, name), 'utf8')
        assert.doesNotMatch(script, ruleOfThree, `${name}: the rule that left a local part of one or two characters whole`)
        if (!script.includes('docker logs')) continue
        readers++
        assert.match(script, rule, `${name}: the rule`)
        // A named mask is one that has the rule: the function `mask() { … }` — on one line, or up to the line that closes it.
        const lines = script.split('\n')
        const at = lines.findIndex(line => line.startsWith('mask() {'))
        const maskFunction = at < 0 ? '' : lines[at].trimEnd().endsWith('}')
            ? lines[at]
            : lines.slice(at, lines.findIndex((line, i) => i > at && line === '}') + 1).join('\n')
        for (const line of lines.filter(line => /docker logs .*"\$Q"/.test(line))) {
            assert.ok(masked(line), `${name}: a line that prints the app's log goes through no mask: ${line.slice(0, 80)}`)
            if (line.includes('| mask')) assert.ok(maskFunction && rule.test(maskFunction), `${name}: mask() has not the rule`)
        }
    }
    assert.ok(readers >= 10, `${readers} scripts read a container's log`)
})

// Qwen2API-9gu, item 5 (2026-11-28): v2-pong.sh live was the one live mode of the host without the common minute
// barrier. Every copy that sends a request into the app sends one run at a time, 65 s apart by the prod host's own
// clock: the mark in /root/.v2-media-last, as v2-media.sh has it. The barrier is told by its parts — the mark’s
// file, a line that reads it, a line that writes it, the refusal —, and, where it is a function, by as many lines
// that call it as the script starts clients; where it stands in the script’s own way, by its place before the request.

const SENDERS = ['v2-abort-media.sh', 'v2-abort.sh', 'v2-media.sh', 'v2-pong.sh', 'v2-stream.sh']

test('every script that sends a request into the app carries the common minute barrier', () => {
    const senders = []
    for (const name of fs.readdirSync(scripts).filter(name => name.endsWith('.sh'))) {
        const commands = fs.readFileSync(path.join(scripts, name), 'utf8').split('\n').filter(line => !line.startsWith('#'))
        // A request into the app is told by its route, be it one of those the scripts send today or another.
        if (!commands.some(line => /\/v1\/[a-z]/.test(line))) continue
        senders.push(name)
        const what = commands.join('\n')
        const first = pattern => commands.findIndex(text => pattern.test(text))
        const last = pattern => commands.findLastIndex(text => pattern.test(text))
        assert.match(what, /^LAST=\/root\/\.v2-media-last$/m, `${name}: the mark’s file`)
        assert.ok(first(/cat "\$LAST"/) >= 0, `${name}: the mark is read`)
        assert.match(what, /> "\$LAST"/, `${name}: the mark is written`)
        // The refusal ends the script with 3 — on the same line, or up to two lines later: a script may take its
        // temporary file away in between.
        assert.match(what, /REFUSED: \$left s are left of the minute between two live requests(?:[^\n]*\n){0,2}[^\n;]*;?\s*exit 3/, `${name}: the refusal`)
        if (what.includes('barrier() {')) {
            // The barrier is a function here: it is called once for every line that starts a client — one call less,
            // and that mode sends free of it. (The function’s own line has it followed by a bracket, not a space.)
            const calls = commands.filter(text => /^\s*barrier$/.test(text)).length
            const starts = commands.filter(text => /(^|[\s;])start_client /.test(text)).length
            assert.ok(calls > 0, `${name}: the barrier is called`)
            assert.equal(calls, starts, `${name}: ${calls} calls of the barrier for ${starts} clients started`)
        } else {
            // The barrier stands in the script’s own way: the mark is read before the last line that asks for the
            // client — the live request’s.
            assert.ok(first(/cat "\$LAST"/) < last(/docker exec -e MODE=/), `${name}: the mark is read before the request is asked for`)
        }
    }
    assert.deepEqual(senders.sort(), SENDERS, 'the scripts that send a request into the app — a new one carries the barrier too')
})

test('v2-pong.sh: dry does not touch the barrier; live passes it and marks the minute — a second live run inside it is refused and sends nothing', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-pong-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const here = name => path.join(dir, name).replace(/\\/g, '/')
    const lines = read('tools/prod-host/v2-pong.sh').split('\n')
    // The script as it is, with lines put in after two of its own: docker writes down what it is asked instead of
    // running; cat — which only the barrier calls — writes down what it reads, and reads it; and the mark goes to
    // this directory, not to /root. An anchor that is not in the script any more stops the test before it runs.
    const inject = (into, anchor, extra) => {
        assert.equal(into.filter(line => line === anchor).length, 1, `one line «${anchor}» in v2-pong.sh`)
        return into.flatMap(line => line === anchor ? [line, ...extra] : [line])
    }
    const script = here('pong.sh')
    fs.writeFileSync(script, inject(inject(lines, 'set -u', [
        `docker() { printf '%s\\n' "$*" >> "${here('calls')}"; }`,
        `cat() { printf 'cat %s\\n' "$*" >> "${here('calls')}"; command cat "$@"; }`
    ]), 'LAST=/root/.v2-media-last', [`LAST=${here('last')}`]).join('\n'))
    const run = mode => spawnSync('bash', [script, mode], { encoding: 'utf8' })
    const calls = () => fs.existsSync(here('calls')) ? fs.readFileSync(here('calls'), 'utf8') : ''
    // What docker was asked for begins a line of the record: the client is `exec -e MODE=…`, once a run that sent it.
    const sent = () => calls().split('\n').filter(line => line.startsWith('exec -e MODE=')).length
    const markAgo = seconds => fs.writeFileSync(here('last'), `${Math.floor(Date.now() / 1000) - seconds}\n`)
    const refused = output => /REFUSED: \d+ s are left of the minute between two live requests/.test(output)

    const dry = run('dry')
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(calls(), /exec -e MODE=dry/)
    assert.equal(fs.existsSync(here('last')), false, 'dry leaves no mark')
    assert.doesNotMatch(calls(), /^cat /m, 'and does not read one')
    const before = sent()

    assert.equal(run('live').status, 0, 'the first live request goes')
    assert.equal(sent(), before + 1)
    assert.ok(Math.abs(Number(fs.readFileSync(here('last'), 'utf8')) - Date.now() / 1000) < 60, 'the mark is the time of the request')

    const second = run('live')
    assert.equal(second.status, 3, second.stdout)
    assert.ok(refused(second.stdout), second.stdout)
    assert.equal(sent(), before + 1, 'the second live request inside the minute was not sent')

    markAgo(30)
    const soon = run('live')
    assert.equal(soon.status, 3, soon.stdout)
    assert.equal(sent(), before + 1, 'the mark of half a minute ago still holds the request')

    markAgo(100)
    assert.equal(run('live').status, 0, 'the mark of 100 s ago does not')
    assert.equal(sent(), before + 2)

    // A mode that is not dry is the live request for this script, a mistyped one too: it is behind the barrier as well.
    const mistyped = run('liev')
    assert.equal(mistyped.status, 3, mistyped.stdout)
    assert.equal(sent(), before + 2, 'a mistyped mode sends nothing inside the minute')
})

// Since Qwen2API-9gu (2026-11-28): the scripts carry JavaScript — in heredocs and in one `bun -e` argument —, and
// bash -n does not read it: a slip there comes out on the host, at the live check. Every piece is given to node as
// an ES module — top-level await is allowed there, as under bun —, to be checked for syntax.

test('the JavaScript inside every script of tools/prod-host parses', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-js-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    let pieces = 0
    for (const name of fs.readdirSync(scripts).filter(name => name.endsWith('.sh')).sort()) {
        const lines = fs.readFileSync(path.join(scripts, name), 'utf8').split('\n')
        // A heredoc opened by a line ending in <<'JS' ends at the line JS; the argument of `bun -e` at the line '.
        const openings = lines.flatMap((line, at) => [
            [/<<'JS'\s*$/.exec(line), 'JS'],
            [/bun -e '\s*$/.exec(line), "'"]
        ].filter(([opened]) => opened).map(([, closing]) => ({ at, closing })))
        for (const { at, closing } of openings) {
            const end = lines.indexOf(closing, at + 1)
            assert.ok(end > at, `${name}:${at + 1}: the piece is closed`)
            const file = path.join(dir, `${name}.${at + 1}.mjs`)
            fs.writeFileSync(file, lines.slice(at + 1, end).join('\n'))
            const run = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
            assert.equal(run.status, 0, `${name}:${at + 2}: ${run.stderr.split('\n')[0]}`)
            pieces++
        }
    }
    assert.equal(pieces, 22, 'the pieces of JavaScript the scripts carry')
})

// Since Qwen2API-94h (2026-11-29): the reading modes of the live checks of wave 5, in the repository as v2-read.sh.
// The script as it is, with docker replaced by a record of what it is asked and a fixed answer; the stack's
// containers are named as the prod ones are. What is read is the logs and the worker's health — and nothing else.

// Since Qwen2API-k21 (2026-12-03): the doc and picmsg bodies take the model from MODEL, qwen3.7-plus as
// they always did — the daily-limit notice is the word of qwen3.8-max, and the k21 probe needs it (a model
// line in each of the two bodies, one line each, and the exec line carrying MODEL to the body builder).
test('v2-media.sh doc and picmsg take the model from MODEL, qwen3.7-plus as the default', t => {
    const script = read('tools/prod-host/v2-media.sh')
    const line = 'model: process.env.MODEL || ' + '"qwen3.7-plus"' + ', stream: false,'
    assert.equal(script.split(line).length - 1, 2, 'one model line with the override in each of the two bodies')
    assert.match(script, /-e MODEL="\$\{MODEL:-\}"/, 'the exec line carries MODEL to the body builder')
    assert.match(script, /MODEL=<model> in the environment, qwen3\.7-plus as it always was \(Qwen2API-k21\)/, 'the comment over the model lines')
})

test('v2-read.sh reads and sends nothing: count and window ask docker for its list, the logs of the two containers and the worker’s health — and for no request of any kind', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-read-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const here = name => path.join(dir, name).replace(/\\/g, '/')
    const lines = read('tools/prod-host/v2-read.sh').split('\n')
    const anchor = 'set -u'
    assert.equal(lines.filter(line => line === anchor).length, 1, `one line «${anchor}» in v2-read.sh`)
    const stack = 'm04skwsg8kck8ckwkc04ssss'
    const names = [`qwen2api-${stack}-abc123`, `signin-worker-${stack}-abc123`, `dnsproxy-${stack}-abc123`]
    const [app, worker] = names
    const calls = here('calls')
    // The record is written by docker itself, one line a call; an anchor that is not in the script any more stops
    // the test before it runs.
    const script = here('read.sh')
    fs.writeFileSync(script, lines.flatMap(line => line === anchor ? [line, ...[
        'docker() {',
        `  printf '%s\\n' "\${*//$'\\n'/ }" >> "${calls}"`,
        '  case "$1" in',
        `    ps) printf '%s\\n' ${names.map(name => `"${name}"`).join(' ')} ;;`,
        "    logs) printf '%s\\n' '2026-11-29T10:00:00.000Z request POST /egress -> 200 5ms' '2026-11-29T10:00:03.000Z signin-step form filled (812 ms) — proxy G' '2026-11-29 10:00:01 [INFO] [REQUEST] 发送聊天请求' '2026-11-29 10:00:02 [WARN] [V2SESSION] ✅ v2 会话已续期 (ab@example.com, 触发原因: timer)' ;;",
        "    exec) printf '%s\\n' 'pages 3/20, sessions 3, queue [], grace 60000' ;;",
        '  esac',
        '}'
    ]] : [line]).join('\n'))
    const run = args => spawnSync('bash', [script, ...args], { encoding: 'utf8' })
    const asked = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []

    const count = run(['count'])
    assert.equal(count.status, 0, count.stderr)
    assert.match(count.stdout, /app requests since its start: 1 \| usage lines: 0/)
    assert.match(count.stdout, /quiet at \d\d:\d\d:\d\d\.\d{3}Z: no stream of the last 10 min is in flight/)
    assert.match(count.stdout, /health: pages 3\/20, sessions 3, queue \[\], grace 60000/)
    assert.deepEqual(asked().slice(0, 5), ['ps --format {{.Names}}', 'ps --format {{.Names}}', `logs ${app}`, `logs ${app}`, `logs --since 10m ${worker}`])
    assert.ok(asked()[5].startsWith(`exec ${app} bun -e const r = await fetch("http://signin-worker:3100/health")`), asked()[5])
    // No request of any kind: the words of the routes that change anything are on no line docker was asked.
    assert.doesNotMatch(asked().join('\n'), /POST|\/egress|\/renew|\/forget|\/v1\//, 'what docker was asked')

    fs.rmSync(calls)
    const window = run(['window', '2026-11-29T10:00:00Z', '5', '7'])
    assert.equal(window.status, 0, window.stderr)
    assert.match(window.stdout, /=== worker log since 2026-11-29T10:00:00Z\n.*request POST \/egress -> 200 5ms/)
    // The steps of a password sign-in the filter lets through (Qwen2API-zps, 2026-12-01; the copy on the host goes
    // by a separate word).
    assert.match(window.stdout, /signin-step form filled \(812 ms\) — proxy G/)
    assert.match(window.stdout, /=== app log since 2026-11-29T10:00:00Z\n.*发送聊天请求/)
    // What it prints of the logs is masked: the account comes with its local part cut.
    assert.match(window.stdout, /ab\*\*\*@example\.com/)
    assert.doesNotMatch(window.stdout, /ab@example/)
    assert.deepEqual(asked(), ['ps --format {{.Names}}', 'ps --format {{.Names}}', `logs --since 2026-11-29T10:00:00Z ${worker}`, `logs --since 2026-11-29T10:00:00Z ${app}`])

    // Without the time the mode says so, and a mode that is not one says so too: the logs are not read then.
    fs.rmSync(calls)
    assert.notEqual(run(['window']).status, 0)
    assert.deepEqual(asked(), ['ps --format {{.Names}}', 'ps --format {{.Names}}'])
    fs.rmSync(calls)
    assert.equal(run(['liek']).status, 2)
    assert.deepEqual(asked(), ['ps --format {{.Names}}', 'ps --format {{.Names}}'])
    // A mode that is not one is told what the modes are — the third of them included.
    const unknown = spawnSync('bash', [script, 'liek'], { encoding: 'utf8' })
    assert.match(unknown.stdout, /unknown mode liek — count \| window <since ISO> \[n worker\] \[n app\] \| retry \[since ISO\]/)
})

// Since Qwen2API-056 (2026-11-30): the third reading mode of v2-read.sh, `retry` — the whole retries begun and
// delivered, the daily limit, and the refusals that reached the client — taken from the volatile live-6qx.sh of
// 29.11. As the other two it reads the logs of the two containers and sends nothing; with a time, the logs are asked
// for since it. What it counts are lines the app and the worker write (src/utils/whole-answer-retry.js,
// src/utils/upstream-error.js, src/utils/account-rotator.js, src/controllers/anthropic.js, src/utils/request.js,
// signin-worker/server.js).

test('v2-read.sh retry reads the logs of both containers — since the time where one is given — and sends nothing: retries, the daily limit and refusals are counted off the lines the app and the worker write, masked', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-retry-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const here = name => path.join(dir, name).replace(/\\/g, '/')
    const lines = read('tools/prod-host/v2-read.sh').split('\n')
    const anchor = 'set -u'
    assert.equal(lines.filter(line => line === anchor).length, 1, `one line «${anchor}» in v2-read.sh`)
    // Since Qwen2API-056 (2026-12-01): in this mode the worker is only counted — its log is never
    // printed —, so the rule above (a line that prints the app's log goes through the mask) never
    // sees the worker's readings: this is what holds the mask on every one of them, in this branch.
    const from = lines.findIndex(line => line.startsWith('  retry)'))
    const till = lines.findIndex((line, at) => at > from && line === '  ;;')
    assert.equal(lines.slice(from, till).filter(line => /docker logs .*"\$W"/.test(line) && !line.includes('| mask')).length, 0,
        'every reading of the worker log in the retry branch goes through the mask')
    const stack = 'm04skwsg8kck8ckwkc04ssss'
    const names = [`qwen2api-${stack}-abc123`, `signin-worker-${stack}-abc123`, `dnsproxy-${stack}-abc123`]
    const [app, worker] = names
    const calls = here('calls')
    // What the two containers wrote, as the logger prints it on the console. The app's log has its colors.
    const appLine = (second, level, module, message) => `2026-11-30 10:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')} [${level}] [${module}] ${message}`
    const appLog = [
        appLine(0, 'INFO', 'REQUEST', '🌐 发送聊天请求'),
        // A 5xx on the head of completions, taken by the whole retry and delivered (src/utils/request.js).
        appLine(1, 'ERROR', 'REQUEST', '❌ 发送聊天请求失败'), 'Request failed with status code 502',
        appLine(1, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: upstream_5xx, 502)'),
        appLine(5, 'INFO', 'REQUEST', '📝 流式整体重试成功 (原因: upstream_5xx, 502)'),
        appLine(60, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: chats_new_timeout)'),
        appLine(64, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: chats_new_timeout)'),
        // The daily limit (Qwen2API-0mj): the notice, the rotator's two marks, every account out, and the three ways
        // the request is asked again — of the whole retry every switch is a begun line, and the delivered line says
        // how many there were (Qwen2API-jy9).
        appLine(120, 'WARN', 'UPSTREAM', '⚠️ Qwen 日限额通知 (daily_limit_notice)：账户 ab@example.com 的模型 qwen3.8-max 今日额度已用尽，该模型暂停轮询 60 分钟'),
        appLine(120, 'WARN', 'ACCOUNT', '⚠️ 账户 ab@example.com 模型 qwen3.8-max 额度已耗尽，该模型暂停轮询 60 分钟'),
        appLine(180, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: daily_limit_notice)'),
        appLine(181, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: daily_limit_notice)'),
        appLine(182, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: daily_limit_notice, 2 switches)'),
        // And as the logs have it from before Qwen2API-jy9: one switch, and a delivered line that does not say.
        appLine(185, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: daily_limit_notice)'),
        appLine(186, 'INFO', 'REQUEST', '📝 流式整体重试成功 (原因: daily_limit_notice)'),
        appLine(240, 'WARN', 'ANTHROPIC', '⚠️ Anthropic 流式日限额静默重试 (daily_limit_retry)：换一个该模型可用的账户重发本轮'),
        appLine(243, 'INFO', 'ANTHROPIC', '📝 Anthropic 流式日限额静默重试成功 (daily_limit_retry_ok)：另一账户答复了本轮，客户端未见限额通知'),
        appLine(300, 'WARN', 'AGENT', '⚠️ Agent attempt 1/3: insufficient_quota (daily_limit_retry); retrying with a different healthy account'),
        // The quota said by an error frame (Qwen2API-cqe): the notice by another word — its recognition, the rotator's mark,
        // the switch of the whole retry made for it on the road without a stream, and the delivery.
        appLine(330, 'WARN', 'UPSTREAM', '⚠️ Qwen 以错误帧报告额度耗尽 (quota_frame)：账户 ef@example.com 的模型 qwen3.7-plus，code quota_limit'),
        appLine(330, 'WARN', 'ACCOUNT', '⚠️ 账户 ef@example.com 模型 qwen3.7-plus 额度已耗尽，该模型暂停轮询 60 分钟'),
        appLine(331, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: quota_frame)'),
        appLine(333, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: quota_frame, 1 switch)'),
        appLine(360, 'WARN', 'ACCOUNT', '⚠️ 账户 cd@example.com 额度已耗尽，暂停轮询 60 分钟'),
        appLine(420, 'WARN', 'REQUEST', '⚠️ 模型 qwen3.8-max 的额度在所有可用账户上已用尽，最早 3599 秒后恢复'),
        // Refusals: a chats/new the worker did not carry, and a request that failed under the app.
        appLine(480, 'ERROR', 'CHAT', '❌ CHAT_CREATION_TRANSPORT=browser: chats/new через signin-worker не прошёл (egress_timeout): signin-worker egress: egress_timeout'),
        appLine(480, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_transport_error, status=503'),
        appLine(540, 'ERROR', 'ANTHROPIC', '❌ Anthropic Messages 处理错误'),
        // More error lines than the mode prints: of them, the last twenty.
        ...Array.from({ length: 25 }, (_, at) => appLine(600 + at, 'ERROR', 'CHAT', `❌ 聊天处理错误 number ${at} of the app's own (ab@example.com)`))
    ]
    const workerLog = [
        '2026-11-30T10:00:01.000Z request POST /egress -> 200 850ms',
        '2026-11-30T10:00:02.000Z request POST /egress -> 504 30001ms',
        '2026-11-30T10:00:03.000Z egress /api/v2/chats/new -> 502 (1/16 pages)',
        '2026-11-30T10:00:04.000Z egress-stream /api/v2/chat/completions -> 200 (900 ms, 1/16 pages)',
        '2026-11-30T10:00:05.000Z egress-stream /api/v2/chat/completions -> 503 (900 ms, 1/16 pages)',
        '2026-11-30T10:00:06.000Z egress-stream /api/v2/chat/completions -> 502 (900 ms, 1/16 pages)',
        '2026-11-30T10:00:07.000Z egress-stream /api/v2/chat/completions end (5200 ms)',
        '2026-11-30T10:00:08.000Z egress-stream /api/v2/chat/completions cancelled (100 ms)',
        '2026-11-30T10:00:09.000Z request POST /renew -> 500 12ms',
        '2026-11-30T10:00:10.000Z token-refresh failed (refused, 300 ms)'
    ]
    fs.writeFileSync(here('app.log'), appLog.join('\n') + '\n')
    fs.writeFileSync(here('worker.log'), workerLog.join('\n') + '\n')
    // docker writes down what it is asked, and answers from the two files by the container it is asked about — told
    // by `case`, as the scripts tell a name: in the bash of the development machine (5.3) `[ string = pattern ]`
    // matches no pattern.
    const script = here('read.sh')
    fs.writeFileSync(script, lines.flatMap(line => line === anchor ? [line, ...[
        'docker() {',
        `  printf '%s\\n' "\${*//$'\\n'/ }" >> "${calls}"`,
        '  case "$1" in',
        `    ps) printf '%s\\n' ${names.map(name => `"${name}"`).join(' ')} ;;`,
        `    logs) case "$*" in *"${worker}") cat "${here('worker.log')}" ;; *) cat "${here('app.log')}" ;; esac ;;`,
        '  esac',
        '}'
    ]] : [line]).join('\n'))
    const run = args => spawnSync('bash', [script, ...args], { encoding: 'utf8' })
    const asked = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []
    const list = ['ps --format {{.Names}}', 'ps --format {{.Names}}']
    const logsAsked = { withTime: [`logs --since 2026-11-30T10:00:00Z ${app}`, `logs --since 2026-11-30T10:00:00Z ${worker}`], whole: [`logs ${app}`, `logs ${worker}`] }
    // Without a time the logs are read from their start; with one, since it — and nothing else is asked: no health
    // call, no request of any kind.
    for (const [args, logs] of [[['retry'], logsAsked.whole], [['retry', '2026-11-30T10:00:00Z'], logsAsked.withTime]]) {
        fs.rmSync(calls, { force: true })
        const { status, stdout, stderr } = run(args)
        assert.equal(status, 0, `${args.join(' ')}: ${stderr}`)
        assert.deepEqual(asked(), [...list, ...logs], args.join(' '))
        assert.doesNotMatch(asked().join('\n'), /exec|POST|\/egress|\/renew|\/forget|\/v1\//, 'what docker was asked')
        assert.match(stdout, args.length === 2 ? /since 2026-11-30T10:00:00Z, read at \d\d:\d\d:\d\d\.\d{3}Z/ : /since the start of the logs, read at \d\d:\d\d:\d\d\.\d{3}Z/)
        // The retries, with and without a stream — begun and delivered — and their lines, in the order of the log;
        // of the notice's whole retry every switch is a begun line (Qwen2API-jy9), and since Qwen2API-cqe so is every
        // switch made for the quota said by an error frame.
        assert.match(stdout, /stream begun 2 \| stream delivered 2 \| no-stream begun 4 \| no-stream delivered 3\n/)
        // The counts line, the lines of the eleven in the order of the log, and the next section's title.
        const retries = stdout.split('--- whole retries in the app log (Qwen2API-jk9, Qwen2API-6qx)\n')[1].split('\n').slice(0, 13)
        assert.deepEqual(retries.map(line => line.replace(/^.*\] /, '')), [
            'stream begun 2 | stream delivered 2 | no-stream begun 4 | no-stream delivered 3',
            '⚠️ 流式整体重试 (原因: upstream_5xx, 502)', '📝 流式整体重试成功 (原因: upstream_5xx, 502)',
            '⚠️ 非流式整体重试 (原因: chats_new_timeout)', '📝 非流式整体重试成功 (原因: chats_new_timeout)',
            '⚠️ 非流式整体重试 (原因: daily_limit_notice)', '⚠️ 非流式整体重试 (原因: daily_limit_notice)',
            '📝 非流式整体重试成功 (原因: daily_limit_notice, 2 switches)',
            '⚠️ 流式整体重试 (原因: daily_limit_notice)', '📝 流式整体重试成功 (原因: daily_limit_notice)',
            '⚠️ 非流式整体重试 (原因: quota_frame)', '📝 非流式整体重试成功 (原因: quota_frame, 1 switch)',
            '--- daily limit (Qwen2API-0mj)'
        ])
        // The daily limit, by the counter's patterns (tools/egress-log-watch.js): the notice, the rotator's two marks —
        // one does not count as the other —, every account out, and the three ways of asking again; the delivered
        // line of the whole retry read with the count of the switches and without it. The frame's mark of a model is
        // counted with the notice's: the counter's line of marks is one (app.quotaMarked.model).
        assert.match(stdout, /notices 1 \| a model marked 2 \| an account marked 1 \| every account out for the model 1\n/)
        assert.match(stdout, /in the Anthropic stream 1 \| delivered 1 \| in an agent's turn 1 \| the request's whole retry: begun 3 \(a switch each\) \| delivered 2\n/)
        // The quota said by an error frame (Qwen2API-cqe): apart from the notice's, as its delivery is — the same wall by
        // another word, but what came of which is the question the reading answers.
        assert.match(stdout, /quota by an error frame \(Qwen2API-cqe\): answered with it 1 \| the request's whole retry: begun 1 \(a switch each\) \| delivered 1\n/)
        // The refusals, as the sample counted them; a failed request's line begins with the words of a request, and is
        // counted with them — the line says so.
        assert.match(stdout, /app: chat requests 2 \(a failed one begins with the same words, and is counted too\) \| request failed 1 \| chat creation failed 1 \| the worker did not carry 1 \| ERROR 29 \| WARN 14\n/)
        assert.match(stdout, /worker: egress calls 2 \| egress 504 1 \| chatsNew 502 1 \| stream heads 200 1 \| heads 5xx 2 \| heads 503 1 \| ended 1 \| cancelled 1 \| renew 500 1 \| token-refresh failed 1\n/)
        // Of the error lines — 29 in all — the last twenty: they are the app's own lines, the last of them last.
        const printed = stdout.split('--- error lines of the app (masked, last 20)\n')[1].split('\n').filter(Boolean)
        assert.equal(printed.length, 20, 'the last twenty')
        assert.match(printed[0], /number 5 of the app's own/)
        assert.match(printed[19], /number 24 of the app's own/)
        // What it prints of the logs is masked: the account comes with its local part cut, in the counts' lines no less.
        assert.match(stdout, /ab\*\*\*@example\.com/)
        assert.doesNotMatch(stdout, /ab@example|cd@example|ef@example/)
    }

    // Since Qwen2API-056 (2026-12-01): the lines of the retries are under a ceiling — the first
    // V2_READ_RETRY_LINES printed, and a word of how many stood behind it.
    fs.rmSync(calls, { force: true })
    const ceiling = spawnSync('bash', [script, 'retry'], { encoding: 'utf8', env: { ...process.env, V2_READ_RETRY_LINES: '3' } })
    assert.equal(ceiling.status, 0, ceiling.stderr)
    const shown = ceiling.stdout.split('--- whole retries in the app log (Qwen2API-jk9, Qwen2API-6qx)\n')[1].split('\n').slice(0, 6)
    assert.deepEqual(shown.map(line => line.replace(/^.*\] /, '')), [
        'stream begun 2 | stream delivered 2 | no-stream begun 4 | no-stream delivered 3',
        '⚠️ 流式整体重试 (原因: upstream_5xx, 502)', '📝 流式整体重试成功 (原因: upstream_5xx, 502)',
        '⚠️ 非流式整体重试 (原因: chats_new_timeout)',
        '(the ceiling: 11 retry lines matched, the first 3 printed — V2_READ_RETRY_LINES raises it)',
        '--- daily limit (Qwen2API-0mj)'
    ])

    // And a docker logs that refuses is not passed over in silence: its error used to hide in the
    // «app lines 1» of the first line, with the counts at zero and the code 0. Now the word stands
    // before the counts, and the mode ends with 3.
    const failing = here('read-refused.sh')
    fs.writeFileSync(failing, lines.flatMap(line => line === anchor ? [line, ...[
        'docker() {',
        '  case "$1" in',
        `    ps) printf '%s\\n' ${names.map(name => `"${name}"`).join(' ')} ;;`,
        `    logs) case "$*" in *"${worker}") cat "${here('no-such.log')}" ;; *) cat "${here('app.log')}" ;; esac ;;`,
        '  esac',
        '}'
    ]] : [line]).join('\n'))
    const refused = spawnSync('bash', [failing, 'retry'], { encoding: 'utf8' })
    assert.equal(refused.status, 3, `the code of a refused docker logs: ${refused.stderr}`)
    assert.match(refused.stdout, /DOCKER LOGS REFUSED \(app rc 0, worker rc 1\) — the counts and the lines below are not to be trusted/)
})

// Since Qwen2API-jva (2026-12-02): `cut -c` counts bytes, not characters — on the host, in the retry mode,
// the first line of the app log was cut inside a Chinese character and came out as mojibake (Qwen2API-z96,
// 02.12). Every cut of v2-read.sh goes through cutc — characters, by a UTF-8 locale, in GNU sed, which is
// the same on the host and in Git Bash. The mutator does not take .sh files: these two tests stand in for
// its mutation run here.

test('v2-read.sh cuts by characters: cutc under a UTF-8 locale is the only cut of the script, and no cut -c is left outside the comments', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const source = read('tools/prod-host/v2-read.sh')
    // The definition is one line: the locale is the sed of the cut's alone; the four cuts of the script are
    // the first and the last line of the app log (60), the retries (170), the error lines (230), the health
    // line (200).
    const definition = source.split('\n').find(line => line.startsWith('cutc() {'))
    assert.equal(definition, 'cutc() { LC_ALL=C.UTF-8 sed -E "s/^(.{${1}}).*/\\1/"; }')
    for (const n of ['60', '170', '230', '200']) assert.ok(source.includes(`| cutc ${n}`), `cutc ${n} is used`)
    assert.ok(!source.split('\n').filter(line => !line.startsWith('#')).join('\n').includes('cut -c'), 'no cut -c outside the comments')
    // The function as the script defines it, on a line of the test's own: thirty Chinese characters and an
    // English tail. The cut to forty keeps every character whole; the byte cut of the same line breaks the
    // fortieth character — what the script used to print.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-cutc-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const helper = path.join(dir, 'cutc.sh').replace(/\\/g, '/')
    fs.writeFileSync(helper, definition + '\ncutc "$1"\n')
    const line = '中'.repeat(30) + ' the english tail after the chinese words of this line'
    const run = n => spawnSync('bash', [helper, String(n)], { encoding: 'utf8', input: line + '\n' })
    const byCharacters = run(40)
    assert.equal(byCharacters.status, 0, byCharacters.stderr)
    assert.equal(byCharacters.stdout, [...line].slice(0, 40).join('') + '\n')
    assert.ok(!byCharacters.stdout.includes('\uFFFD'), 'no character is broken')
    const byBytes = spawnSync('cut', ['-c1-40'], { encoding: 'utf8', input: line + '\n' })
    assert.equal(byBytes.status, 0)
    assert.notEqual(byBytes.stdout, byCharacters.stdout)
    assert.ok(byBytes.stdout.includes('\uFFFD'), 'the byte cut breaks the fortieth character')
    // A line shorter than the cut is printed whole, as cut -c printed it.
    assert.equal(run(500).stdout, line + '\n')
})

test('v2-read.sh retry: the first line of the app log is cut by characters — a Chinese character over the byte 60 survives whole', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-retry-cutc-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const here = name => path.join(dir, name).replace(/\\/g, '/')
    const lines = read('tools/prod-host/v2-read.sh').split('\n')
    const anchor = 'set -u'
    assert.equal(lines.filter(line => line === anchor).length, 1, `one line «${anchor}» in v2-read.sh`)
    const stack = 'm04skwsg8kck8ckwkc04ssss'
    const names = [`qwen2api-${stack}-abc123`, `signin-worker-${stack}-abc123`]
    const [app, worker] = names
    // The first line of the app's log, as the logger prints it — and made so that the byte 60 stands
    // inside a Chinese character, where cut -c cut it in half. The test holds the line to that straddle:
    // a word moved in it would take the point away, and the test would say so.
    const first = '2026-12-02 09:00:01 [INFO] [V2SESSION] ✅ v2 会话已续期 (ab***@example.com, 触发原因: timer)'
    const bytes = Buffer.from(first, 'utf8')
    assert.notEqual((bytes[58] & 0xC0), 0x80, 'the byte 59 begins a character')
    assert.equal((bytes[59] & 0xC0), 0x80, 'the byte 60 continues it')
    assert.equal((bytes[60] & 0xC0), 0x80, 'and the byte 61 ends it')
    assert.ok([...first].length > 60, 'the line is longer than the cut')
    fs.writeFileSync(here('app.log'), [
        first,
        '2026-12-02 09:00:02 [INFO] [REQUEST] usage source=free'
    ].join('\n') + '\n')
    fs.writeFileSync(here('worker.log'), '2026-12-02T09:00:00.000Z request POST /egress -> 200 5ms\n')
    const script = here('read.sh')
    fs.writeFileSync(script, lines.flatMap(line => line === anchor ? [line, ...[
        'docker() {',
        '  case "$1" in',
        `    ps) printf '%s\\n' ${names.map(name => `"${name}"`).join(' ')} ;;`,
        `    logs) case "$*" in *"${worker}") cat "${here('worker.log')}" ;; *"${app}") cat "${here('app.log')}" ;; esac ;;`,
        '  esac',
        '}'
    ]] : [line]).join('\n'))
    const retry = spawnSync('bash', [script, 'retry'], { encoding: 'utf8' })
    assert.equal(retry.status, 0, retry.stderr)
    // The cut is by characters: the first sixty of the line, the character over the byte 60 whole.
    const expected = [...first].slice(0, 60).join('')
    assert.ok(retry.stdout.includes(`first: ${expected}`), 'the first sixty characters')
    assert.ok(!retry.stdout.includes('\uFFFD'), 'no character is broken in what the mode printed')
    // A line shorter than the cut is printed whole.
    assert.ok(retry.stdout.includes('last: 2026-12-02 09:00:02 [INFO] [REQUEST] usage source=free'), 'the last line whole')
})

// Since Qwen2API-c8x (2026-12-02): the cuts of v2-abort.sh (230, 250), v2-abort-media.sh (360, 400) and
// v2-acc.sh (360, 600) counted bytes — a Cyrillic letter or a Chinese character over the byte of the cut came
// out as half of itself, as in v2-read.sh before Qwen2API-jva. Each of the three carries the cutc of v2-read.sh
// — characters, by a UTF-8 locale, in GNU sed —; what is cut, and how many characters are kept, is as it was.
// The mutator has node --check for .js, .cjs and .mjs only: a mutant of a .sh is judged by its tests and
// nothing else, and these stand behind the six lines. The scripts themselves are not run here — they work on
// the host, in /root and in docker —; their functions are, on lines of the test's own, with docker a function
// that prints a file of the test's.
// Since Qwen2API-fsp (2026-12-03): the cuts that were left counted bytes too — in the three scripts above the
// worker's health line and the client's output of v2-abort.sh, and the worker's health of the del mode of
// v2-acc.sh; and in the other scripts of the directory every cut of a line of text: the worker's and the app's
// logs, the worker's health, the client's output, the answer of the measurement and the page of the probe, the
// lines of the deployment's log. They go through cutc the same way, a copy of the definition in
// each script. The cuts of what is ASCII by construction stay by bytes — the date of stat, the sum of sha256sum,
// the line of docker ps, the tag of an image —, each with a comment of one line above it. Five of the six tests
// of Qwen2API-c8x grew by their tables and their lines; no test was added, and the gate's count is as it was.

// Every cut by characters of the scripts here but v2-read.sh, which has its own two tests: the script, the
// number of characters it keeps, and how many lines of the script use it — one, where nothing is said.
const CHAR_CUTS = [
    ['v2-abort.sh', 230], ['v2-abort.sh', 250], ['v2-abort.sh', 200], ['v2-abort.sh', 400],
    ['v2-abort-media.sh', 360], ['v2-abort-media.sh', 400],
    ['v2-acc.sh', 360], ['v2-acc.sh', 600], ['v2-acc.sh', 400],
    ['v2-media.sh', 230], ['v2-media.sh', 250], ['v2-media.sh', 200], ['v2-media.sh', 330],
    ['v2-pong.sh', 200], ['v2-pong.sh', 220],
    ['v2-stream.sh', 380], ['v2-stream.sh', 420],
    ['v2-step2.sh', 400],
    ['v2-proxy-speed.sh', 400],
    ['v2-proxy-probe.sh', 400],
    ['v2-verify.sh', 90], ['v2-verify.sh', 160],
    ['v2-forget-stale.sh', 300], ['v2-forget-stale.sh', 200],
    ['v2-add-account.sh', 330], ['v2-add-account.sh', 300],
    ['deploy-watch.sh', 170],
    ['v2-save-logs.sh', 60, 2], ['v2-save-logs.sh', 40, 2]
]
const CHAR_CUT_SCRIPTS = [...new Set(CHAR_CUTS.map(([name]) => name))]
// The byte cuts that stay: what each reads is ASCII by construction. [the script, the cut, how many lines carry it]
// — on every one of them a comment of one line above says so. carry.sh and fetch-logs.sh are not of this table:
// every cut of theirs is `cut -c1-64`, the sum of sha256sum.
const BYTE_CUTS = [
    ['v2-acc.sh', 'cut -c1-16', 1], // the date of stat
    ['v2-forget-stale.sh', 'cut -c1-32', 1], // the sum of sha256sum
    ['v2-forget-stale.sh', 'cut -c1-16', 1], // the date of stat
    ['v2-verify.sh', 'cut -c1-130', 1], // the line of docker ps: a container, its image, its status
    ['v2-save-logs.sh', 'cut -c1-7', 1], // the tag of an image, twice on the line
    ['v2-save-logs.sh', 'cut -c1-16,65-', 1] // the sum of sha256sum and the names of the two files
]
const SUM_ONLY_SCRIPTS = ['carry.sh', 'fetch-logs.sh']
// The environment says bytes: only the locale of the cut's own makes it one of characters — what the gate's
// container has by default; Git Bash says UTF-8 there.
const BYTE_LOCALE = { ...process.env, LC_ALL: 'C', LANG: 'C' }
// A line of ASCII before the sign — words of four letters, no address, JWT or long run in them, so that no
// mask of the scripts changes it —, with `sign` over the byte `width`: so many bytes before it that it begins
// at or before that byte and ends after it. A Cyrillic letter, two bytes long, has its first byte there; a
// Chinese character, three, and an emoji, four, have their second byte on it.
function overTheByte(width, sign, head = '') {
    const headBytes = Buffer.byteLength(head, 'utf8'), signBytes = Buffer.byteLength(sign, 'utf8')
    const before = width - (signBytes === 2 ? 1 : 2) - headBytes
    assert.ok(before >= 0, 'the head leaves room for the sign')
    const line = head + 'abcd '.repeat(Math.ceil(before / 5)).slice(0, before) + sign + ' the rest of the line after the sign'
    assert.ok(headBytes + before < width && headBytes + before + signBytes > width, 'the sign is over the byte of the cut')
    return line
}
// What a cut by characters keeps of a line, as bytes: its first `width` characters and the line break.
const firstCharacters = (line, width) => Buffer.from([...line].slice(0, width).join('') + '\n', 'utf8')
// The function of a script as it stands in it: the one line of it, or from `name() {` up to the line that
// closes it.
function funcOf(name, func) {
    const lines = read(`tools/prod-host/${name}`).split('\n')
    const first = lines.findIndex(line => line.startsWith(`${func}() {`))
    assert.ok(first >= 0, `${name}: ${func}() {`)
    if (lines[first].trimEnd().endsWith('}')) return lines[first]
    const last = lines.findIndex((line, i) => i > first && line === '}')
    assert.ok(last > first, `${name}: the line that closes ${func}()`)
    return lines.slice(first, last + 1).join('\n')
}
// The same text with its cuts put back to bytes: what the scripts had before.
const asBytes = text => text.replace(/\| cutc (\d+)/g, '| cut -c1-$1')
// The line of a script's own body that begins with `from` — with the lines that continue it, up to the one that
// begins with `till` —, as they stand in the script. Neither names the cut: a cut put back to bytes is met
// here as what it prints, not as an anchor that is gone. An anchor that is not in the script stops the test.
function bodyOf(name, from, till) {
    const lines = read(`tools/prod-host/${name}`).split('\n')
    const firsts = lines.flatMap((line, at) => line.startsWith(from) ? [at] : [])
    assert.equal(firsts.length, 1, `${name}: one line begins with «${from}»`)
    const last = till ? lines.findIndex((line, at) => at >= firsts[0] && line.startsWith(till)) : firsts[0]
    assert.ok(last >= firsts[0], `${name}: after it, a line that begins with «${till}»`)
    return lines.slice(firsts[0], last + 1)
}

// What the cut of the scripts other than the three above stands in, run as it stands there: with docker a function
// of the test's that prints the fixture, and a sign over the byte of the cut on the line of it that is cut. Of the
// fixture, a pair is [what stands before the sign, the sign] — the line is made of them, the sign over the byte
// of the cut —, and a string is a line of the test's own, printed as it is.
//   funcs, call  the functions the cut is in — its own cutc among them — and the call that runs them.
//   body, till  the line of the script's own body, put into the harness as it stands — with the lines that
//                continue it, up to the one that begins with `till`.
//   vars, files  what the line reads besides docker: variables — `$DIR` is the directory of the test's —, and
//                the files of it, each with the lines of the fixture it holds.
//   stdin       the function reads the fixture from its input, not from docker.
//   printed     what the script prints of the lines that were kept; `broken` is how many lines the byte cut
//                leaves a half sign on, where it is not one a line with a sign.
const HEALTH_HEAD = '200 {"residentPages":2,"maxResidentPages":5,"sessions":3,"pageLoadQueue":[],"forgetGraceMs":0,"note":"'
const CUT_SITES = [
    // v2-media.sh: the worker's and the app's log lines through mask, grep and tail; the worker's health; the client's output.
    { in: 'v2-media.sh', width: 230, fixture: [['2026-12-02T09:00:00.000Z egress-stream page-1 session renewed ', 'Ж']], funcs: ['cutc', 'mask', 'worker_log'], call: 'worker_log 3m', printed: lines => `--- worker log (3m)\n${lines[0]}\n` },
    { in: 'v2-media.sh', width: 250, fixture: [['2026-12-02 09:00:01 [ERROR] upstream_transport_error 图片/视频 mid_stream_ ', '中']], funcs: ['cutc', 'mask', 'app_log'], call: 'app_log 3m', printed: lines => `--- app log (3m)\n${lines[0]}\n` },
    { in: 'v2-media.sh', width: 200, fixture: [[HEALTH_HEAD, 'Ж']], body: '  echo "worker: ', printed: lines => `worker: ${lines[0]}\n` },
    { in: 'v2-media.sh', width: 330, fixture: [['+0.52s status 200 | content-type: application/json | ответ приложения: ', '中']], body: `sed -E 's/(key=|eyJ)`, vars: ['OUT=$DIR/fixture'], printed: lines => `${lines[0]}\n` },
    // v2-pong.sh: the worker's and the app's log lines.
    { in: 'v2-pong.sh', width: 200, fixture: [['2026-12-02T09:00:00.000Z request POST /egress -> 200 850ms ', 'Ж']], body: 'docker logs --since 6m "$W" 2>&1', printed: lines => `${lines[0]}\n` },
    { in: 'v2-pong.sh', width: 220, fixture: [['2026-12-02 09:00:01 [WARN] chat challenge upstream_ ', '中']], body: 'docker logs --since 6m "$Q" 2>&1', printed: lines => `${lines[0]}\n` },
    // v2-stream.sh: the end of the mask; the worker's health.
    { in: 'v2-stream.sh', width: 380, fixture: [['2026-12-02T09:00:00.000Z egress-stream page-1 ', 'Ж']], funcs: ['cutc', 'mask'], call: 'mask', stdin: true, printed: lines => `${lines[0]}\n` },
    { in: 'v2-stream.sh', width: 420, fixture: [[HEALTH_HEAD, '中']], body: '  echo "--- worker health: $(docker exec', printed: lines => `--- worker health: ${lines[0]}\n` },
    // v2-step2.sh: the end of the mask, on the worker's whole health.
    { in: 'v2-step2.sh', width: 400, fixture: [[HEALTH_HEAD, 'Ж']], funcs: ['cutc', 'mask'], body: `docker exec "$Q" bun -e 'fetch("http://signin-worker:3100/health").then(async r=>console.log(r.status, JSON.stringify(await r.json())))' 2>&1`, printed: lines => `${lines[0]}\n` },
    // v2-proxy-speed.sh and v2-proxy-probe.sh: what node prints of the measurement and of the page, after the masks.
    { in: 'v2-proxy-speed.sh', width: 400, fixture: [['proxy 3 | socks5 proxy.example.invalid:1080 | exit address: 203.0.113.7 (proxy 120 ms, tls 300 ms, total 420 ms) | download 195 KiB: 900 ms = 222 KiB/s (HTTP/1.1 200 OK) ', 'Ж']], body: `  printf '%s\\n' "$l" | docker exec -i -e BYTES=`, till: `    | sed -E 's#(://`, vars: ['l=proxy', 'BYTES=200000', 'JS=x'], printed: lines => `${lines[0]}\n` },
    { in: 'v2-proxy-probe.sh', width: 400, fixture: [['+1.2s goto /auth: status 200 | email input visible: true | waited 300 ms | title: ', '中']], body: `printf '%s\\n' "$LINE" | docker exec -i -e NODE_PATH=`, till: `  | sed -E 's/([A-Za-z0-9._%+-]{1,3})`, vars: ['LINE=proxy', 'JS=x'], printed: lines => `${lines[0]}\n` },
    // v2-verify.sh: the two lines of the app's log — the transport lines after the start record, the session lines.
    { in: 'v2-verify.sh', width: 90, fixture: ['2026-12-02 09:00:00 [INFO] 服务器启动成功 (port 3000)', ['2026-12-02 09:00:01 [INFO] v2SessionMode ', 'Ж']], body: 'echo "--- app: start record, transport lines"; docker logs', printed: lines => `--- app: start record, transport lines\n${lines[1]}\n` },
    { in: 'v2-verify.sh', width: 160, fixture: [['2026-12-02 09:00:01 [INFO] [V2SESSION] ✅ v2 会话已续期 (ab***@example.com, ', '中']], body: 'echo "--- app: session restore and errors since the start"; docker logs', printed: lines => `--- app: session restore and errors since the start\n${lines[0]}\n` },
    // v2-forget-stale.sh: the end of the mask; the worker's health.
    { in: 'v2-forget-stale.sh', width: 300, fixture: [['2026-12-02T09:00:00.000Z resident-close account-0 ошибка воркера: ', 'Ж']], funcs: ['cutc', 'mask'], call: 'mask', stdin: true, printed: lines => `${lines[0]}\n` },
    { in: 'v2-forget-stale.sh', width: 200, fixture: [[HEALTH_HEAD, '中']], body: '  echo "--- worker health: $(docker exec', printed: lines => `--- worker health: ${lines[0]}\n` },
    // v2-add-account.sh: the end of the mask; the worker's health.
    { in: 'v2-add-account.sh', width: 330, fixture: [['2026-12-02 09:00:01 [WARN] ACCOUNT #3 ab***@example.com вход в аккаунт: ', 'Ж']], funcs: ['cutc', 'mask'], call: 'mask', stdin: true, vars: [`SECRETS='s/N0passw0rd/<pass>/g;'`], printed: lines => `${lines[0]}\n` },
    { in: 'v2-add-account.sh', width: 300, fixture: [[HEALTH_HEAD, '中']], body: '    echo "worker: $(docker exec', printed: lines => `worker: ${lines[0]}\n` },
    // deploy-watch.sh: a phase line of the deployment's log, after a short one.
    { in: 'deploy-watch.sh', width: 170, fixture: ['2026-12-02 10:00:00 ARG declarations', ['2026-12-02 10:00:01 Pulling & building ', 'Ж']], body: '  if [ "$total" -gt "$shown" ]; then tail -n +', vars: ['OUT=$DIR', 'total=2', 'shown=0'], files: [['phases.txt', [0, 1]]], printed: lines => `${lines[0]}\n${lines[1]}\n` },
    // v2-save-logs.sh: the first and the last line of each log — two cuts of the width on one line, each on a sign.
    { in: 'v2-save-logs.sh', width: 60, fixture: [['2026-12-02T09:00:00.000Z request POST /egress ', 'Ж'], ['2026-12-02T09:00:02.000Z egress-stream ', '中']], body: 'echo "first worker line: $(head -n 1 "$OUT/worker.log"', vars: ['OUT=$DIR'], files: [['worker.log', [0, 1]]], printed: lines => `first worker line: ${lines[0]} | last: ${lines[1]}\n`, broken: 1 },
    { in: 'v2-save-logs.sh', width: 40, fixture: [['2026-12-02 09:00:01 [WARN] ', 'Ж'], ['2026-12-02 09:00:02 [ERROR] ', '中']], body: 'echo "first app line: $(head -n 1 "$OUT/app.log"', vars: ['OUT=$DIR'], files: [['app.log', [0, 1]]], printed: lines => `first app line: ${lines[0]} | last: ${lines[1]}\n`, broken: 1 }
]

test('the host scripts cut by characters: each of the scripts of the table defines the cutc of v2-read.sh once, its cuts go through it — as many uses as each has —, and the byte cuts they replace are gone from the commands; a byte cut stays only where the table of them says it does, with a comment of one line above it', () => {
    const definition = 'cutc() { LC_ALL=C.UTF-8 sed -E "s/^(.{${1}}).*/\\1/"; }'
    assert.ok(read('tools/prod-host/v2-read.sh').split('\n').includes(definition), 'the definition is the one of v2-read.sh')
    for (const name of CHAR_CUT_SCRIPTS) {
        const lines = read(`tools/prod-host/${name}`).split('\n')
        assert.deepEqual(lines.filter(line => line.startsWith('cutc() {')), [definition], `${name}: cutc is defined once, as v2-read.sh has it`)
        const commands = lines.filter(line => !line.startsWith('#')).join('\n')
        for (const [script, width, uses = 1] of CHAR_CUTS) {
            if (script !== name) continue
            assert.equal([...commands.matchAll(new RegExp(`\\| cutc ${width}(?!\\d)`, 'g'))].length, uses, `${name}: cutc ${width} is used ${uses === 1 ? 'once' : `${uses} times`}`)
            assert.ok(!new RegExp(`cut -c1-${width}(?![0-9,-])`).test(commands), `${name}: the byte cut of ${width} is gone`)
        }
    }
    // Outside the comments of every script of the directory, a byte cut stands only where the table of them says
    // it does — with a comment of one line above it —, or in carry.sh and fetch-logs.sh, where every one is the
    // sum of sha256sum. A new cut of a line of text that counts bytes fails here.
    const byteCut = /cut -c[0-9][0-9,-]*/g
    let kept = 0
    for (const name of fs.readdirSync(scripts).filter(name => name.endsWith('.sh')).sort()) {
        const lines = read(`tools/prod-host/${name}`).split('\n')
        lines.forEach((line, at) => {
            if (line.startsWith('#')) return
            const cuts = new Set([...line.matchAll(byteCut)].map(match => match[0]))
            if (cuts.size === 0) return
            if (SUM_ONLY_SCRIPTS.includes(name)) {
                assert.ok([...cuts].every(cut => cut === 'cut -c1-64') && /sha256sum|\[0-9a-f\]\{64\}/.test(line), `${name}:${at + 1}: a byte cut that is not the sum of sha256sum: ${line.trim().slice(0, 80)}`)
                return
            }
            const said = BYTE_CUTS.filter(([script, cut]) => script === name && cuts.has(cut))
            assert.equal(said.length, cuts.size, `${name}:${at + 1}: a byte cut the table of them does not have: ${line.trim().slice(0, 80)}`)
            assert.match(lines[at - 1] ?? '', /^\s*#.*ASCII/, `${name}:${at + 1}: no comment of one line above the byte cut, to say what it reads is ASCII`)
            kept += said.length
        })
    }
    assert.equal(kept, BYTE_CUTS.reduce((sum, [, , onLines]) => sum + onLines, 0), 'every byte cut of the table is a line of its script')
})

test('every character cut keeps a Cyrillic letter, a Chinese character and an emoji over the byte of its width whole — cutc as each script defines it, run where the environment says bytes; the byte cut of the same width cuts each of them in half —; and in the other scripts a sign over the byte comes out whole through the function or the line the cut stands in, and as half of itself with the cut put back to bytes', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-char-cuts-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const input = line => Buffer.from(line + '\n', 'utf8')
    for (const [name, width] of CHAR_CUTS) {
        const definition = read(`tools/prod-host/${name}`).split('\n').find(line => line.startsWith('cutc() {'))
        assert.equal(definition, 'cutc() { LC_ALL=C.UTF-8 sed -E "s/^(.{${1}}).*/\\1/"; }', `${name}: cutc`)
        const helper = path.join(dir, `${name}.cutc.sh`).replace(/\\/g, '/')
        fs.writeFileSync(helper, definition + '\ncutc "$1"\n')
        for (const [what, sign] of [['a Cyrillic letter', 'Ж'], ['a Chinese character', '中'], ['an emoji', '😀']]) {
            const line = overTheByte(width, sign)
            const byCharacters = spawnSync('bash', [helper, String(width)], { input: input(line), env: BYTE_LOCALE })
            assert.equal(byCharacters.status, 0, `${name}, ${width}: ${byCharacters.stderr}`)
            assert.deepEqual(byCharacters.stdout, firstCharacters(line, width), `${name}, ${width}: the first ${width} characters, ${what} whole`)
            const byBytes = spawnSync('cut', [`-c1-${width}`], { input: input(line), env: BYTE_LOCALE })
            assert.equal(byBytes.status, 0, byBytes.stderr)
            assert.notDeepEqual(byBytes.stdout, byCharacters.stdout, `${name}, ${width}: the byte cut is not the cut by characters`)
            assert.ok(byBytes.stdout.toString('utf8').includes('\uFFFD'), `${name}, ${width}: the byte cut cuts ${what} in half`)
        }
    }

    // The other scripts: the function or the line the cut stands in, as it stands in the script — docker a
    // function of the test's. The three scripts above are in the three tests that follow.
    const spot = dir.replace(/\\/g, '/')
    const here = name => path.join(dir, name).replace(/\\/g, '/')
    for (const site of CUT_SITES) {
        const where = `${site.in}, ${site.width}`
        // The fixture: for every [head, sign] a line with its sign over the byte of the cut; a string as it is.
        const fixture = site.fixture.map(item => typeof item === 'string' ? item : overTheByte(site.width, item[1], item[0]))
        const signs = site.fixture.filter(item => typeof item !== 'string').length
        // What the script keeps of each line: its first `width` characters, or the whole of a shorter one.
        const kept = fixture.map(line => [...line].length > site.width ? [...line].slice(0, site.width).join('') : line)
        fs.writeFileSync(here('fixture'), fixture.join('\n') + '\n')
        for (const [name, ofLines] of site.files ?? []) fs.writeFileSync(here(name), ofLines.map(at => fixture[at]).join('\n') + '\n')
        const body = site.body ? bodyOf(site.in, site.body, site.till) : []
        const funcs = (site.funcs ?? ['cutc']).map(name => funcOf(site.in, name))
        // With `put` the cuts are put back to bytes — the script as it was.
        const write = (file, put = text => text) => fs.writeFileSync(here(file), [
            'docker() { cat "$FIXTURE"; }',
            ...funcs.map(put),
            'Q=app; W=worker',
            ...(site.vars ?? []).map(line => line.replace('$DIR', spot)),
            'FIXTURE=$1',
            ...(site.call ? [site.call] : body.map(put))
        ].join('\n') + '\n')
        const run = file => spawnSync('bash', [here(file), here('fixture')], {
            encoding: 'utf8', ...(site.stdin ? { input: fixture.join('\n') + '\n' } : {})
        })
        write('characters.sh')
        const printed = run('characters.sh')
        assert.equal(printed.status, 0, `${where}: ${printed.stderr}`)
        assert.equal(printed.stdout, site.printed(kept), `${where}: through the script's own line, the first ${site.width} characters`)
        assert.ok(!printed.stdout.includes('\uFFFD'), `${where}: no sign is cut in half`)
        // The same with the cuts by bytes: half of the sign on every line that was cut — what the script
        // printed before, and the lines are held to it.
        write('bytes.sh', asBytes)
        const before = run('bytes.sh')
        assert.equal(before.status, 0, `${where}: ${before.stderr}`)
        assert.notEqual(before.stdout, printed.stdout, `${where}: the byte cut prints something else`)
        assert.equal(before.stdout.split('\n').filter(line => line.includes('\uFFFD')).length, site.broken ?? signs, `${where}: the byte cut cuts the sign in half`)
    }
})

test('on ASCII every character cut is the byte cut it replaces, byte for byte — lines shorter than the width, of it and longer, control characters, an empty input —, one byte apart on a last line without a line break: GNU cut ends it with one, GNU sed prints it as it is', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-ascii-cuts-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    // The last input has no line break at its end: cut -c prints one there, cutc does not — the one byte by
    // which the two differ on ASCII, the same in Git Bash and in the gate's container. It takes a last line
    // that its writer left without a line break, one that reaches a cut straight from docker exec or from the
    // client's file: after grep, which ends every line with a line break, and inside $(...), which takes the
    // line breaks away, the two print the same.
    const inputs = width => [
        Buffer.alloc(0),
        Buffer.from('\n'),
        Buffer.from([
            '', 'short line',
            'a'.repeat(width - 1), 'a'.repeat(width), 'a'.repeat(width + 1),
            `x${'b'.repeat(width)}\t\r\x00\x1b[31m\x07\x7f\x01`,
            'c'.repeat(width * 3)
        ].join('\n') + '\n', 'latin1'),
        Buffer.from('a'.repeat(width * 2), 'latin1')
    ]
    for (const [name, width] of CHAR_CUTS) {
        const definition = read(`tools/prod-host/${name}`).split('\n').find(line => line.startsWith('cutc() {'))
        assert.equal(definition, 'cutc() { LC_ALL=C.UTF-8 sed -E "s/^(.{${1}}).*/\\1/"; }', `${name}: cutc`)
        const helper = path.join(dir, `${name}.cutc.sh`).replace(/\\/g, '/')
        fs.writeFileSync(helper, definition + '\ncutc "$1"\n')
        for (const input of inputs(width)) {
            const byCharacters = spawnSync('bash', [helper, String(width)], { input, env: BYTE_LOCALE })
            const byBytes = spawnSync('cut', [`-c1-${width}`], { input, env: BYTE_LOCALE })
            assert.equal(byCharacters.status, 0, `${name}, ${width}: ${byCharacters.stderr}`)
            assert.equal(byBytes.status, 0, byBytes.stderr)
            const noLineBreak = input.length > 0 && input[input.length - 1] !== 0x0A
            // What the byte cut prints, without the line break it added to a last line that had none.
            const expected = noLineBreak ? byBytes.stdout.subarray(0, byBytes.stdout.length - 1) : byBytes.stdout
            assert.deepEqual(byCharacters.stdout, expected, `${name}, ${width}: ${input.length} bytes in, as the byte cut prints them`)
            if (noLineBreak) assert.equal(byBytes.stdout[byBytes.stdout.length - 1], 0x0A, 'the byte cut ends the last line with a line break')
        }
    }
})

test('v2-abort.sh: the lines of the worker and of the app are cut by characters through the functions of the script, and the worker’s health and the client’s output through the lines of its own body — a Cyrillic letter over the byte 230, a Chinese character over the byte 250, a Cyrillic letter over the byte 200 and a Chinese character over the byte 400 come out whole', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-abort-cut-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const here = name => path.join(dir, name).replace(/\\/g, '/')
    const worker = overTheByte(230, 'Ж', '2026-12-02T09:00:00.000Z egress-stream page-1 session renewed ')
    const app = overTheByte(250, '中', '2026-12-02 09:00:01 [ERROR] 聊天处理错误 mid_stream_ ')
    const short = '2026-12-02T09:00:02.000Z egress-stream page-2 ended'
    // Since Qwen2API-fsp: the worker's health, of the function flags, and the client's output, of the body.
    const health = overTheByte(200, 'Ж', HEALTH_HEAD)
    const client = overTheByte(400, '中', '+0.52s status 200 | content-type: application/json | ответ приложения: ')
    fs.writeFileSync(here('worker.log'), [short, worker, 'a line of neither pattern'].join('\n') + '\n')
    fs.writeFileSync(here('app.log'), [app, 'a line of neither pattern', short].join('\n') + '\n')
    fs.writeFileSync(here('health.log'), health + '\n')
    fs.writeFileSync(here('client.out'), client + '\n')
    // The functions of the script as they stand in it, docker a function of the test's own; with `put` the
    // cuts are put back to bytes — the script as it was. The line of the worker's health is of the function
    // flags, the one of the client's output of the script's own body: the cuts of 200 and of 400 are on them.
    const write = (file, put = text => text) => fs.writeFileSync(here(file), [
        'docker() { cat "$FIXTURE"; }',
        ...['cutc', 'mask', 'worker_log', 'app_log'].map(name => put(funcOf('v2-abort.sh', name))),
        'W=worker; Q=app',
        'FIXTURE=$1; worker_log 3m',
        'FIXTURE=$2; app_log 3m',
        'FIXTURE=$3',
        ...bodyOf('v2-abort.sh', '  echo "worker: ').map(put),
        'OUT=$4',
        ...bodyOf('v2-abort.sh', `sed -E 's/(key=|eyJ)`).map(put)
    ].join('\n') + '\n')
    const run = file => spawnSync('bash', [here(file), here('worker.log'), here('app.log'), here('health.log'), here('client.out')], { encoding: 'utf8' })
    write('characters.sh')
    const printed = run('characters.sh')
    assert.equal(printed.status, 0, printed.stderr)
    assert.equal(printed.stdout, [
        '--- worker log (3m)', short, [...worker].slice(0, 230).join(''),
        '--- app log (3m)', [...app].slice(0, 250).join(''),
        `worker: ${[...health].slice(0, 200).join('')}`,
        [...client].slice(0, 400).join('')
    ].join('\n') + '\n')
    assert.ok(!printed.stdout.includes('\uFFFD'), 'no sign is cut in half')
    // The same functions and lines with the cuts by bytes print half of the letter, half of the character,
    // half of the letter and half of the character: what the script printed before, and the lines are held to it.
    write('bytes.sh', asBytes)
    const before = run('bytes.sh')
    assert.equal(before.status, 0, before.stderr)
    assert.notEqual(before.stdout, printed.stdout)
    assert.equal(before.stdout.split('\n').filter(line => line.includes('\uFFFD')).length, 4, 'the byte cuts cut the letter, the character, the letter and the character in half')
})

test('v2-abort-media.sh: the lines of the worker and of the app — through mask — and the line of the worker’s health are cut by characters — a Cyrillic letter over the byte 360, a Chinese character over the byte 360 and a Cyrillic letter over the byte 400 come out whole', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-abort-media-cut-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const here = name => path.join(dir, name).replace(/\\/g, '/')
    const worker = overTheByte(360, 'Ж', '2026-12-02T09:00:00.000Z resident page-load egress-stream ')
    const app = overTheByte(360, '中', '2026-12-02 09:00:01 [ERROR] 聊天处理错误 mid_stream_ ')
    const health = overTheByte(400, 'Ж', '200 {"residentPages":2,"maxResidentPages":5,"sessions":3,"pageLoadQueue":[],"forgetGraceMs":0,"note":"')
    fs.writeFileSync(here('worker.log'), [worker, 'a line of neither pattern'].join('\n') + '\n')
    fs.writeFileSync(here('app.log'), ['a line of neither pattern', app].join('\n') + '\n')
    fs.writeFileSync(here('health.log'), health + '\n')
    // The line of the worker's health is of the script's own body: the cut of 400 is on it.
    const lines = read('tools/prod-host/v2-abort-media.sh').split('\n')
    const healthLine = lines.find(line => line.startsWith('echo "worker health: '))
    assert.ok(healthLine, 'the line of the worker’s health')
    const write = (file, put = text => text) => fs.writeFileSync(here(file), [
        'docker() { cat "$FIXTURE"; }',
        ...['cutc', 'mask', 'worker_log', 'app_log'].map(name => put(funcOf('v2-abort-media.sh', name))),
        'W=worker; Q=app',
        'FIXTURE=$1; worker_log 4m',
        'FIXTURE=$2; app_log 4m',
        'FIXTURE=$3',
        put(healthLine)
    ].join('\n') + '\n')
    const files = [here('worker.log'), here('app.log'), here('health.log')]
    const run = file => spawnSync('bash', [here(file), ...files], { encoding: 'utf8' })
    write('characters.sh')
    const printed = run('characters.sh')
    assert.equal(printed.status, 0, printed.stderr)
    assert.equal(printed.stdout, [
        '--- worker log (4m)', [...worker].slice(0, 360).join(''),
        '--- app log (4m)', [...app].slice(0, 360).join(''),
        `worker health: ${[...health].slice(0, 400).join('')}`
    ].join('\n') + '\n')
    assert.ok(!printed.stdout.includes('\uFFFD'), 'no sign is cut in half')
    // The same with the cuts by bytes: half of the letter, half of the character and half of the letter —
    // what the script printed before, and the lines are held to it.
    write('bytes.sh', asBytes)
    const before = run('bytes.sh')
    assert.equal(before.status, 0, before.stderr)
    assert.notEqual(before.stdout, printed.stdout)
    assert.equal(before.stdout.split('\n').filter(line => line.includes('\uFFFD')).length, 3, 'the byte cuts cut the letter, the character and the letter in half')
})

test('v2-acc.sh: the lines of the worker and of the app — through mask, in log_lines — and the lines of the health mode and of the del mode are cut by characters — a Cyrillic letter over the byte 360, a Chinese character over the byte 360, a Chinese character over the byte 600 and a Cyrillic letter over the byte 400 come out whole', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-acc-cut-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const here = name => path.join(dir, name).replace(/\\/g, '/')
    const worker = overTheByte(360, 'Ж', '2026-12-02T09:00:00.000Z token-refresh page-load egress ')
    const app = overTheByte(360, '中', '2026-12-02 09:00:01 [ERROR] 账户 V2SESSION ')
    const health = overTheByte(600, '中', '200 {"residentPages":2,"maxResidentPages":5,"sessions":3,"pageLoadQueue":[],"forgetGraceMs":0,"note":"')
    // Since Qwen2API-fsp: the worker's health that the del mode prints after the account is gone.
    const healthNow = overTheByte(400, 'Ж', HEALTH_HEAD)
    fs.writeFileSync(here('logs'), [worker, 'a line of neither pattern', app].join('\n') + '\n')
    fs.writeFileSync(here('health.log'), health + '\n')
    fs.writeFileSync(here('health-now.log'), healthNow + '\n')
    // The lines of the health mode and of the del mode are of the script's own body: the cuts of 600 and of 400 are on them.
    const lines = read('tools/prod-host/v2-acc.sh').split('\n')
    const at = lines.indexOf('  health)')
    assert.ok(at >= 0, 'the health mode')
    const healthLine = lines[at + 1]
    const write = (file, put = text => text) => fs.writeFileSync(here(file), [
        'docker() { cat "$FIXTURE"; }',
        ...['cutc', 'mask', 'log_lines'].map(name => put(funcOf('v2-acc.sh', name))),
        'W=worker; Q=app',
        'FIXTURE=$1; log_lines 3m',
        'FIXTURE=$2',
        put(healthLine),
        'FIXTURE=$3',
        ...bodyOf('v2-acc.sh', '    echo "--- worker health now: ').map(put)
    ].join('\n') + '\n')
    const run = file => spawnSync('bash', [here(file), here('logs'), here('health.log'), here('health-now.log')], { encoding: 'utf8' })
    write('characters.sh')
    const printed = run('characters.sh')
    assert.equal(printed.status, 0, printed.stderr)
    assert.equal(printed.stdout, [
        '--- worker log (3m)', [...worker].slice(0, 360).join(''),
        '--- app log (3m)', [...app].slice(0, 360).join(''),
        [...health].slice(0, 600).join(''),
        `--- worker health now: ${[...healthNow].slice(0, 400).join('')}`
    ].join('\n') + '\n')
    assert.ok(!printed.stdout.includes('\uFFFD'), 'no sign is cut in half')
    // The same with the cuts by bytes: half of the letter, half of the character, half of the character and
    // half of the letter — what the script printed before, and the lines are held to it.
    write('bytes.sh', asBytes)
    const before = run('bytes.sh')
    assert.equal(before.status, 0, before.stderr)
    assert.notEqual(before.stdout, printed.stdout)
    assert.equal(before.stdout.split('\n').filter(line => line.includes('\uFFFD')).length, 4, 'the byte cuts cut the letter, the character, the character and the letter in half')
})

// Since Qwen2API-z76 (2026-11-29): the carrying of the host scripts, tools/prod-host/carry.sh. Here its ssh and scp
// are functions: ssh runs the script it is given on this machine with /root/ made a directory of the test's, and scp
// copies into it. The repository is a scratch one with two commits — the base the "host" was carried from, and the
// new copy.

test('carry.sh: check reads only; carry keeps the previous copies, puts the new one and a new file in place in one step, and verify sees them — a host that is not as expected stops it before anything is sent', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-carry-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const here = name => path.join(dir, name).replace(/\\/g, '/')
    const repo = here('repo'), host = here('host'), backup = path.join(host, 'v2-backup-20261129-test')
    const copy = path.join(repo, 'tools', 'prod-host')
    fs.mkdirSync(copy, { recursive: true })
    fs.mkdirSync(host)
    const git = (...args) => {
        const run = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' })
        assert.equal(run.status, 0, run.stderr)
        return run.stdout.trim()
    }
    const put = (name, text) => fs.writeFileSync(path.join(copy, name), text)
    // a.sh, d.sh and e.sh: carried before, changed since. b.sh: carried before, not changed.
    put('a.sh', 'echo v1\n'); put('b.sh', 'echo other v1\n'); put('d.sh', 'echo d v1\n'); put('e.sh', 'echo e v1\n')
    git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'base')
    const base = git('rev-parse', 'HEAD')
    // The host as the base commit left it — but d.sh is not what it was left as.
    for (const name of ['a.sh', 'b.sh', 'd.sh', 'e.sh']) fs.copyFileSync(path.join(copy, name), path.join(host, name))
    put('a.sh', 'echo v2\n'); put('c.sh', 'echo new\n'); put('d.sh', 'echo d v2\n'); put('e.sh', 'echo e v2\n')
    git('add', '-A'); git('commit', '-q', '-m', 'new')
    fs.writeFileSync(path.join(host, 'd.sh'), 'echo tampered\n')
    const fake = here('fake.sh')
    fs.writeFileSync(fake, [
        `FAKE_ROOT=${host}`,
        'ssh() { sed "s#/root/#$FAKE_ROOT/#g" | bash -s; }',
        'scp() { local src dst; src=${*: -2:1}; dst=${*: -1}; dst=${dst#*:}; dst=$(printf \'%s\' "$dst" | sed "s#^/root/#$FAKE_ROOT/#"); printf \'%s\\n\' "$src" >> "${FAKE_ROOT}.scp"; cp -f "$src" "$dst" || return $?; [ "$(cat "${FAKE_ROOT}.corrupt" 2> /dev/null)" = "$(basename "$src")" ] && printf \'garbage\' >> "$dst"; return 0; }'
    ].join('\n') + '\n')
    const lines = read('tools/prod-host/carry.sh').split('\n')
    // Its remote scripts begin with `set -u` too: the first line of the script itself is the anchor.
    const anchor = 'REPO=${1:?repo dir}'
    assert.equal(lines.filter(line => line === anchor).length, 1, `one line «${anchor}» in carry.sh`)
    const script = here('carry.sh')
    fs.writeFileSync(script, lines.flatMap(line => line === anchor ? [line, `source ${fake}`] : [line]).join('\n'))
    const run = (step, ...files) => spawnSync('bash', [script, repo, step, base, 'v2-backup-20261129-test', ...files], { encoding: 'utf8', env: { ...process.env, PROD_HOST: 'fake' } })
    const readHost = name => fs.readFileSync(path.join(host, name), 'utf8')
    const incoming = () => fs.readdirSync(host).filter(name => name.endsWith('.incoming'))
    const sent = () => fs.existsSync(`${host}.scp`) ? fs.readFileSync(`${host}.scp`, 'utf8').split('\n').filter(Boolean) : []

    // check: the host is as expected, and is not written to — no backup yet, the old copies in place, nothing sent.
    const check = run('check', 'a.sh', 'c.sh')
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`)
    assert.match(check.stdout, new RegExp(`ok   a\\.sh: the copy of ${base} \\([0-9a-f]{12}…\\); to be kept in `))
    assert.match(check.stdout, /ok {3}c\.sh: not on the host — new/)
    assert.equal(readHost('a.sh'), 'echo v1\n')
    assert.equal(fs.existsSync(backup), false, 'check keeps nothing')
    assert.deepEqual(sent(), [])

    // carry: the previous copy is kept, the new one and the new file are in place, and nothing of the transfer stays.
    const carry = run('carry', 'a.sh', 'c.sh')
    assert.equal(carry.status, 0, `${carry.stdout}\n${carry.stderr}`)
    assert.equal(readHost('a.sh'), 'echo v2\n')
    assert.equal(readHost('c.sh'), 'echo new\n')
    assert.equal(fs.readFileSync(path.join(backup, 'a.sh'), 'utf8'), 'echo v1\n')
    assert.deepEqual(incoming(), [])
    assert.match(carry.stdout, /ok {3}a\.sh: the previous copy \([0-9a-f]{12}…\) kept in /)
    assert.match(carry.stdout, /ok {3}c\.sh: new on the host/)
    assert.match(carry.stdout, /ok {3}a\.sh: carried {2}[0-9a-f]{12}…/)
    assert.equal(sent().length, 2, 'two files were sent')

    // verify: the sums, the modes and the empty leftover — the sums on every machine; the mode 700 only where a
    // mode can be set: under MSYS chmod leaves a file at the mode the system gives it, and the step says NO.
    const verify = run('verify', 'a.sh', 'c.sh')
    assert.match(verify.stdout, /v2-backup-20261129-test — 1 files/)
    assert.match(verify.stdout, /left of a transfer: 0/)
    if (process.platform !== 'win32') {
        assert.equal(verify.status, 0, `${verify.stdout}\n${verify.stderr}`)
        assert.match(verify.stdout, /ok {3}a\.sh {2}[0-9a-f]{12}… {2}mode 700/)
        assert.match(verify.stdout, /ok {3}c\.sh {2}[0-9a-f]{12}… {2}mode 700/)
    }

    // What came is checked by its sum before anything is kept or moved: a file that came other than it was sent
    // stops the carry — the host's file stays, nothing is kept of it, and nothing of the transfer stays behind.
    fs.writeFileSync(`${host}.corrupt`, 'e.sh')
    const corrupt = run('carry', 'e.sh')
    fs.rmSync(`${host}.corrupt`)
    assert.equal(corrupt.status, 4, corrupt.stdout)
    assert.match(corrupt.stdout, /NO {3}e\.sh: what came is not what was sent \([0-9a-f]{12}…\)/)
    assert.equal(readHost('e.sh'), 'echo e v1\n')
    assert.equal(fs.existsSync(path.join(backup, 'e.sh')), false, 'nothing is kept of a file that was not carried')
    assert.deepEqual(incoming(), [])
    assert.equal(sent().length, 3, 'one more file was sent')

    // A file the host has as neither the base copy nor the new one: carry stops before anything is sent.
    const stop = run('carry', 'd.sh')
    assert.equal(stop.status, 3, stop.stdout)
    assert.match(stop.stdout, /STOP d\.sh: on the host it is neither the copy of [0-9a-f]+ nor the new one/)
    assert.equal(readHost('d.sh'), 'echo tampered\n')
    assert.equal(sent().length, 3, 'nothing more was sent')
    assert.deepEqual(incoming(), [])

    // A copy that is what the base has is not carried: nothing to carry, and the host is not asked.
    const same = run('check', 'b.sh')
    assert.equal(same.status, 1, same.stdout)
    assert.match(same.stdout, /b\.sh: what [0-9a-f]+ has — nothing to carry for it/)
    assert.match(same.stdout, /NO {3}nothing to carry: every file is what [0-9a-f]+ has/)
    assert.doesNotMatch(same.stdout, /host:/)

    // The list by default is every v2-*.sh, most of them as the base has them: the ones to carry are counted
    // out of all, and the others are named with a line.
    const all = run('check', 'a.sh', 'b.sh', 'c.sh', 'd.sh')
    assert.equal(all.status, 3, all.stdout)
    assert.match(all.stdout, /here: 3 of 4 files to carry/)
    assert.match(all.stdout, /b\.sh: what [0-9a-f]+ has — nothing to carry for it/)
    assert.match(all.stdout, /STOP d\.sh: on the host it is neither the copy of [0-9a-f]+ nor the new one/)
})

// Since Qwen2API-z76 (2026-11-29): v2-acc.sh printed the address of an account's proxy in state and profiles. The
// rules of the sessions name as unprintable the addresses of accounts, JWTs, the app's key and the worker's token;
// a proxy's address was not named — it is not printed all the same: a proxy is a letter of its own.

test('v2-acc.sh names a proxy by a letter of its own — the address of a proxy is not what it prints', () => {
    const script = read('tools/prod-host/v2-acc.sh')
    assert.match(script, /return "proxy " \+ proxies\.get\(host\)/, 'a letter of its own')
    // The host of a proxy's URL is looked up once — to tell proxies apart — and is not returned by anything.
    assert.doesNotMatch(script, /return a\.proxy \? new URL\(a\.proxy\)\.host/)
    assert.equal([...script.matchAll(/new URL\(a\.proxy\)\.host/g)].length, 1, 'looked up once, to tell proxies apart')
})
