const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

// The gate wrapper on fixtures, with a fake docker: what is called and in what order — the gate
// with bless and the control inside one call, then the worker's files on node24 and node20 —
// a failed phase in the exit, and the usage refused. The fake travels as an exported bash
// function (BASH_FUNC_fakedocker%%), the way the tests of tools/prod-host fake their commands:
// a script by a path would not survive every user name. Where the real docker would be reached
// (DOCKER_CMD not honored), a function named `docker` that fails loudly stands in its place, so
// such a run cannot pass quietly. (Qwen2API-a7p, the port of the volatile run-gate.sh.)

// The shell the wrapper is written for. On Windows the first `bash` of the PATH may be another
// system's (the Linux subsystem's): it would not read these paths, and is not taken for the one.
const probe = spawnSync('bash', ['-c', 'uname -s'], { encoding: 'utf8' })
const bashHere = probe.status === 0 && !(process.platform === 'win32' && /linux/i.test(probe.stdout))

const GATE = path.join(__dirname, '..', 'tools', 'gate-image', 'run-gate.sh')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-run-gate-'))
const wt = path.join(home, 'tree')
const out = path.join(home, 'out')
fs.mkdirSync(wt)
fs.writeFileSync(path.join(wt, 'file.txt'), 'дерево\n')

// The fake docker: every call is one line of \x1f-separated arguments in $DOCKER_FAKE_CALLS (a
// name relative to the working directory — the test reads it there); the calls numbered in
// $DOCKER_FAKE_FAIL_AT (comma-separated) end with $DOCKER_FAKE_FAIL_CODE.
const FAKE = '() { '
    + 'n=$(grep -c \'\' "$DOCKER_FAKE_CALLS" 2>/dev/null); n=$(( ${n:-0} + 1 )); '
    + '{ printf \'%s\' "$1"; shift; for a in "$@"; do printf \'\\037%s\' "$a"; done; printf \'\\n\'; } >> "$DOCKER_FAKE_CALLS"; '
    + 'case ",${DOCKER_FAKE_FAIL_AT:-}," in *",${n},"*) echo "fake docker: call $n fails" >&2; return "${DOCKER_FAKE_FAIL_CODE:-42}" ;; esac; '
    + 'return 0; }'
// Where `docker` itself is named, this one fails the run at once instead of running anything.
const SHIM = '() { echo "the real docker was reached: DOCKER_CMD is not honored" >&2; return 99; }'
const callsFile = path.join(home, 'docker.calls')

const run = (args, over = {}) => {
    fs.writeFileSync(callsFile, '')
    const env = {
        ...process.env,
        DOCKER_CMD: 'fakedocker',
        DOCKER_FAKE_CALLS: 'docker.calls',
        'BASH_FUNC_fakedocker%%': FAKE,
        'BASH_FUNC_docker%%': SHIM,
        ...over,
    }
    const r = spawnSync('bash', [GATE, ...args], { cwd: home, encoding: 'utf8', env })
    let log = ''
    try { log = fs.readFileSync(path.join(out, 'run.log'), 'utf8') } catch { /* no run yet */ }
    return { code: r.status, out: r.stdout, err: r.stderr, log }
}
const calls = () => fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(line => line.split('\x1f'))
const STAMP = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z'

after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

test('a green run: the gate with bless then the control in one call, the worker files on both nodes after', { skip: bashHere ? false : 'no bash here to run the wrapper' }, () => {
    fs.mkdirSync(out, { recursive: true })
    // The stale blessed counts, to be removed by the wrapper before the run.
    fs.writeFileSync(path.join(out, 'expected-counts.json'), '{"tests": 0}\n')
    const done = run([wt, out])
    assert.equal(done.code, 0, `${done.err}\n${done.log}`)
    // The stale counts went before the run; the fake recreates nothing.
    assert.equal(fs.existsSync(path.join(out, 'expected-counts.json')), false, 'stale counts removed')

    const all = calls()
    assert.equal(all.length, 3, 'one gate call, two worker calls')
    const [gate, node24, node20] = all

    // The gate call: the copy of the tree by tar without .beads, bless, the counts out, the control.
    const INNER = 'mkdir -p /src && cd /work && tar cf - --exclude=.beads . | tar xf - -C /src && cd /src'
        + ' && node tools/test-gate.js --bless && cp tests/expected-counts.json /out/ && node tools/test-gate.js'
    assert.deepEqual(gate.slice(0, 2), ['run', '--rm'])
    assert.deepEqual(gate.slice(2, 6), ['-v', `${wt}:/work:ro`, '-v', `${out}:/out`])
    assert.deepEqual(gate.slice(6, 22), [
        '-e', 'API_KEY=ci-test-key', '-e', 'DATA_SAVE_MODE=none', '-e', 'ACCOUNTS=', '-e', 'ENABLE_CLI=false',
        '-e', 'ENABLE_FILE_LOG=false', '-e', 'CACHE_MODE=default', '-e', 'SEARCH_INFO_MODE=text',
        '-e', 'TEST_GATE_TIMEOUT_MS=900000',
    ])
    assert.deepEqual(gate.slice(22), ['qwen2api-gate-node24', 'bash', '-c', INNER])
    assert.ok(INNER.indexOf('--bless') < INNER.indexOf('cp tests/expected-counts.json /out/'), 'the counts copied after the bless')
    assert.ok(INNER.endsWith('&& node tools/test-gate.js'), 'the control run after the copy')

    // The worker calls: the wrapper of the worker's files, node24 first, node20 second.
    assert.deepEqual(node24, ['run', '--rm', '-v', `${wt}:/work:ro`, '-w', '/work', 'qwen2api-gate-node24', 'node', 'tools/gate-image/run-worker-tests.js'])
    assert.deepEqual(node20, ['run', '--rm', '-v', `${wt}:/work:ro`, '-w', '/work', 'qwen2api-gate-node20', 'node', 'tools/gate-image/run-worker-tests.js'])

    // The log: the phases in their order, the exits told, the run closed.
    const lines = done.log.trim().split('\n')
    assert.equal(lines.length, 5, done.log)
    assert.match(lines[0], new RegExp(`^gate start ${STAMP}$`))
    assert.match(lines[1], new RegExp(`^gate exit=0 ${STAMP}$`))
    assert.match(lines[2], new RegExp(`^worker tests on qwen2api-gate-node24 exit=0 ${STAMP}$`))
    assert.match(lines[3], new RegExp(`^worker tests on qwen2api-gate-node20 exit=0 ${STAMP}$`))
    assert.match(lines[4], new RegExp(`^ALL DONE ${STAMP}$`))
})

test('a failed phase is the exit of the run, the phases after it still run', { skip: bashHere ? false : 'no bash here to run the wrapper' }, () => {
    // The gate fails: the exit is its code, the workers are still tried and told.
    const gateDown = run([wt, out], { DOCKER_FAKE_FAIL_AT: '1', DOCKER_FAKE_FAIL_CODE: '42' })
    assert.equal(gateDown.code, 42, gateDown.log)
    assert.match(gateDown.log, /^gate exit=42/m)
    assert.match(gateDown.log, /^worker tests on qwen2api-gate-node24 exit=0/m, 'the workers ran after the failed gate')
    assert.match(gateDown.log, /^ALL DONE/m)
    assert.equal(calls().length, 3)

    // The last worker fails: the exit is its code.
    const node20Down = run([wt, out], { DOCKER_FAKE_FAIL_AT: '3', DOCKER_FAKE_FAIL_CODE: '7' })
    assert.equal(node20Down.code, 7, node20Down.log)
    assert.match(node20Down.log, /^worker tests on qwen2api-gate-node20 exit=7/m)
})

test('the usage: not two arguments, or a flag among them — the code 2, nothing called', { skip: bashHere ? false : 'no bash here to run the wrapper' }, () => {
    const refused = run([])
    assert.equal(refused.code, 2, 'no arguments')
    assert.match(refused.err, /^usage: bash tools\/gate-image\/run-gate\.sh/)
    assert.equal(run([wt]).code, 2, 'one argument')
    assert.equal(run(['--help', out]).code, 2, 'a flag where the worktree is expected')
    assert.equal(fs.readFileSync(callsFile, 'utf8'), '', 'the fake docker was never called')
})

test('without DOCKER_CMD the real docker is named — and the loud one stands in its place, failing the run at once', { skip: bashHere ? false : 'no bash here to run the wrapper' }, () => {
    const reached = run([wt, out], { DOCKER_CMD: '', 'BASH_FUNC_fakedocker%%': undefined })
    assert.equal(reached.code, 99, reached.log)
    // The wrapper redirects the docker's stderr into the log: the loud telling is read there.
    assert.match(reached.log, /the real docker was reached: DOCKER_CMD is not honored/, reached.log)
    assert.equal(fs.readFileSync(callsFile, 'utf8'), '', 'the fake was not called: the default is docker, not the fake')
})
