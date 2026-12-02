const test = require('node:test')
const assert = require('node:assert/strict')
const { after } = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const TREE = path.join(__dirname, '..')
const GUARD = path.join(TREE, 'tools', 'worker-probe-guard.js')
const PLAYWRIGHT = path.join(TREE, 'node_modules', 'playwright')
const { workerProbeGuard } = require(GUARD)

// A tree of the worker's shape, small enough to be made per test: the signer
// at the path the guard resolves, with exports a real module would carry.
const trees = []
const makeTree = () => {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-probe-guard-test-'))
    const signerPath = path.join(tree, 'signin-worker', 'lib', 'browser-signin.js')
    fs.mkdirSync(path.dirname(signerPath), { recursive: true })
    fs.writeFileSync(signerPath,
        "module.exports = { openContext: async () => ({ from: 'real' }), renew: async () => 'real', signin: async () => 'real' }\n")
    trees.push(tree)
    return tree
}
after(() => { for (const tree of trees) fs.rmSync(tree, { recursive: true, force: true }) })

// A fake signer of the probe's shape: openContext hands out a context and
// keeps it in `contexts`, as the guard's check expects of the fake browser.
const fakeSigner = () => {
    const contexts = []
    return {
        contexts,
        openContext: async () => { const context = { marker: 'from-fake' }; contexts.push(context); return context },
        renew: async () => 'fake-token'
    }
}

// Belt 2 is probed in a process of its own: the file shares the gate's
// process with every other one under --test-isolation=none, and the probe
// must not leave the variable set or a child-process ban behind it. The
// child forbids every way to start a process BEFORE Playwright is loaded, so
// that whatever the code under test does — the guard as written, or a
// mutated one with a belt taken off — no browser can ever start there.
const CHILD = `'use strict'
const cp = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
let spawnCalls = 0
const forbid = name => { spawnCalls++; throw Object.assign(new Error('a child process was attempted: ' + name), { code: 'ENOFORK' }) }
for (const name of ['spawn', 'spawnSync', 'fork', 'exec', 'execFile', 'execFileSync']) {
    if (typeof cp[name] === 'function') cp[name] = forbid.bind(null, name)
}
delete process.env.PLAYWRIGHT_BROWSERS_PATH
const { workerProbeGuard } = require(${JSON.stringify(GUARD)})
const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-probe-guard-belt2-'))
const signerPath = path.join(tree, 'signin-worker', 'lib', 'browser-signin.js')
fs.mkdirSync(path.dirname(signerPath), { recursive: true })
fs.writeFileSync(signerPath, 'module.exports = {}\\n')
const guard = workerProbeGuard(tree)
;(async () => {
    const { chromium } = require(${JSON.stringify(PLAYWRIGHT)})
    // The registry reads the variable when computing the executable's path.
    const execPath = chromium.executablePath()
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-probe-guard-launch-'))
    const t0 = Date.now()
    let refused = null
    try {
        await chromium.launchPersistentContext(dataDir, { timeout: 15000 })
    } catch (error) {
        refused = String(error.message).split('\\n')[0]
    }
    const out = {
        execPath,
        refused,
        noBrowsers: guard.noBrowsers,
        ms: Date.now() - t0,
        spawnCalls,
        profileWritten: fs.existsSync(path.join(dataDir, 'Default'))
    }
    console.log(JSON.stringify(out))
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(tree, { recursive: true, force: true })
    const held = refused && refused.includes('Executable doesn\\'t exist at') && refused.includes(guard.noBrowsers)
        && execPath.startsWith(guard.noBrowsers) && spawnCalls === 0 && !out.profileWritten
    process.exit(held ? 0 : 1)
})().catch(error => { console.error(String(error && error.stack || error)); process.exit(2) })
`

test('belt 2: Playwright refuses a launch before any process, naming the guard\'s own directory', () => {
    assert.equal(JSON.parse(fs.readFileSync(path.join(PLAYWRIGHT, 'package.json'), 'utf8')).version, '1.65.1',
        'the belt\'s premise — the registry reads PLAYWRIGHT_BROWSERS_PATH, no per-browser override — is pinned to this version')
    const child = spawnSync(process.execPath, ['--no-warnings', '-e', CHILD], { encoding: 'utf8', timeout: 120000 })
    assert.equal(child.status, 0, child.stderr || child.stdout || 'the belt did not hold')
    const out = JSON.parse(child.stdout)
    assert.match(out.execPath, /no-browsers-here/, 'the registry looks for its browsers inside the belt directory')
    assert.match(out.refused, /Executable doesn't exist at/)
    assert.ok(out.refused.includes(out.noBrowsers), 'the refusal names the directory that does not exist')
    assert.equal(out.spawnCalls, 0, 'nothing tried to start a process')
    assert.equal(out.profileWritten, false, 'no profile was written: no browser started')
    assert.ok(out.ms < 15000, 'the refusal is immediate, not a timeout')
})

test('belt 1: the worker resolves its browser-signin to a stub that refuses under every name', () => {
    const tree = makeTree()
    const guard = workerProbeGuard(tree)
    const signerPath = require.resolve(path.join(tree, 'signin-worker/lib/browser-signin.js'))
    const stub = require(signerPath)
    assert.equal(stub, guard.stub)
    assert.equal(stub.__probeStub, true)
    for (const name of ['openContext', 'renew', 'signin']) {
        assert.throws(() => stub[name](), error =>
            error.message === `probe guard: the real browser-signin.${name} must never run`)
    }
    const entry = require.cache[signerPath]
    assert.equal(entry.filename, signerPath, 'the cache entry presents itself as the module at the real path')
    assert.equal(entry.loaded, true, 'and as a loaded module')
})

test('the guard refuses a tree whose real browser-signin was loaded before the guard', () => {
    const tree = makeTree()
    const real = require(path.join(tree, 'signin-worker/lib/browser-signin.js'))
    assert.equal(typeof real.openContext, 'function', 'the real module did load')
    assert.throws(() => workerProbeGuard(tree), /loaded before the guard/)
})

test('without belt 2 there is no guard: an existing belt directory stops it', () => {
    const tree = makeTree()
    const belt = path.join(TREE, 'tools', 'no-browsers-here')
    fs.mkdirSync(belt)
    try {
        assert.throws(() => workerProbeGuard(tree), /the second belt is off/)
    } finally {
        fs.rmSync(belt, { recursive: true, force: true })
    }
})

test('fakeOnly passes the fake browser\'s own context and stops a foreign or a missing one', async () => {
    const guard = workerProbeGuard(makeTree())
    const own = guard.fakeOnly(fakeSigner())
    const context = await own.openContext({})
    assert.equal(context, own.contexts[own.contexts.length - 1], 'its own context passes')
    assert.equal(context.marker, 'from-fake')

    const foreign = fakeSigner()
    const open = foreign.openContext
    foreign.openContext = async options => { await open(options); return { marker: 'foreign' } }
    guard.fakeOnly(foreign)
    await assert.rejects(() => foreign.openContext({}), /did not come from the fake browser/)

    const missing = fakeSigner()
    missing.openContext = async () => {}
    guard.fakeOnly(missing)
    await assert.rejects(() => missing.openContext({}), /did not come from the fake browser/)
})

test('a second guard on the same tree changes nothing: the stub stays the stub', () => {
    const tree = makeTree()
    const first = workerProbeGuard(tree)
    const second = workerProbeGuard(tree)
    assert.equal(second.stub.__probeStub, true)
    const signerPath = require.resolve(path.join(tree, 'signin-worker/lib/browser-signin.js'))
    assert.equal(require(signerPath), second.stub, 'the worker gets the latest stub')
    assert.notEqual(first.stub, second.stub, 'each guard installs its own stub over the previous one')
})

test('the guard names no real host: nothing in it can point anywhere', () => {
    const source = fs.readFileSync(GUARD, 'utf8')
    assert.doesNotMatch(source, /qwen/i)
    assert.doesNotMatch(source, /https?:\/\//)
})
