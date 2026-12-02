'use strict'

/*
 * A guard for probes that drive the signin worker's browser path. net-guard
 * (tools/net-guard.js) keeps the node processes of a probe on the loopback,
 * but it does not reach the worker's children — and the worker's child is a
 * browser: a probe without the belts below started a real headless Chromium
 * through Playwright, and that browser went to the network on its own (the
 * incident of 2026-12-02). Three layers, all of them acting before anything
 * runs:
 *
 *   belt 1 — the real signer cannot even load: signin-worker/server.js takes
 *            `overrides.signer || require('./lib/browser-signin')`, and this
 *            puts a module in the require cache in its place whose every
 *            export throws;
 *   belt 2 — PLAYWRIGHT_BROWSERS_PATH names a directory that does not exist:
 *            Playwright looks for its browsers there (the registry directory
 *            is the variable when it is set), and executablePathOrDie throws
 *            "Executable doesn't exist at …" before a launch. The worker
 *            passes no executablePath of its own (browser-signin.js:
 *            require('playwright'), chromium.launchPersistentContext), so
 *            this is the only knob there is — Playwright 1.65.1 has no
 *            PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
 *   check  — every context the worker opened must be the fake browser's own
 *            (fakeOnly wraps a fake signer's openContext): a context from
 *            anywhere else stops the probe.
 *
 * workerProbeGuard(tree) arms the two belts against the tree at hand and
 * returns { stub, noBrowsers, fakeOnly }; selfTest() proves all three layers
 * hold where this process runs, on a synthetic tree of its own. Nothing is
 * ever restored: the belts of a probe stay on for the process's whole life.
 */

const path = require('node:path')
const fs = require('node:fs')
const Module = require('node:module')

const NO_BROWSERS = path.join(__dirname, 'no-browsers-here')

function workerProbeGuard(tree) {
    if (fs.existsSync(NO_BROWSERS)) throw new Error(`probe guard: ${NO_BROWSERS} exists — the second belt is off`)
    process.env.PLAYWRIGHT_BROWSERS_PATH = NO_BROWSERS

    const realPath = require.resolve(path.join(tree, 'signin-worker/lib/browser-signin.js'))
    if (require.cache[realPath] && !require.cache[realPath].exports?.__probeStub) {
        throw new Error('probe guard: the real browser-signin was loaded before the guard')
    }
    const refuse = name => () => { throw new Error(`probe guard: the real browser-signin.${name} must never run`) }
    const stub = new Module(realPath, null)
    stub.filename = realPath
    stub.loaded = true
    stub.exports = { __probeStub: true, openContext: refuse('openContext'), renew: refuse('renew'), signin: refuse('signin') }
    require.cache[realPath] = stub
    return {
        stub: stub.exports,
        noBrowsers: NO_BROWSERS,
        /** Wraps the fake signer's openContext so that a context from anywhere else stops the probe. */
        fakeOnly(signer) {
            const open = signer.openContext
            signer.openContext = async options => {
                const context = await open(options)
                if (!context || signer.contexts[signer.contexts.length - 1] !== context) {
                    throw new Error('probe guard: the context did not come from the fake browser')
                }
                return context
            }
            return signer
        }
    }
}

/*
 * Proves the three layers hold where this process runs. A synthetic tree of
 * its own is made in the system's temporary directory — browser-signin.js
 * with real-looking exports — and the guard is run on it: the belts arm, the
 * stub refuses under every name and presents itself as the loaded module,
 * fakeOnly passes the fake browser's own context and stops a foreign or a
 * missing one. No browser, no worker, no network. Throws when anything is
 * not as it must be.
 */
async function selfTest() {
    const os = require('node:os')
    const assert = require('node:assert/strict')
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-probe-guard-selftest-'))
    const signerPath = path.join(tree, 'signin-worker', 'lib', 'browser-signin.js')
    fs.mkdirSync(path.dirname(signerPath), { recursive: true })
    fs.writeFileSync(signerPath, "module.exports = { openContext: async () => ({ from: 'real' }), renew: async () => 'real', signin: async () => 'real' }\n")
    const fakeSigner = () => {
        const contexts = []
        return {
            contexts,
            openContext: async () => { const context = { from: 'fake' }; contexts.push(context); return context },
            renew: async () => 'fake-token'
        }
    }
    try {
        const guard = workerProbeGuard(tree)
        assert.equal(process.env.PLAYWRIGHT_BROWSERS_PATH, guard.noBrowsers, 'belt 2: the variable is the guard\'s own directory')
        assert.ok(!fs.existsSync(guard.noBrowsers), 'belt 2: the directory does not exist')
        assert.equal(require(signerPath), guard.stub, 'belt 1: the worker resolves its browser-signin to the stub')
        assert.equal(guard.stub.__probeStub, true, 'belt 1: the stub marks itself')
        for (const name of ['openContext', 'renew', 'signin']) {
            assert.throws(() => guard.stub[name](),
                error => error.message === `probe guard: the real browser-signin.${name} must never run`,
                `belt 1: ${name} refuses`)
        }
        const entry = require.cache[require.resolve(signerPath)]
        assert.equal(entry.filename, signerPath, 'belt 1: the cache entry is at the real path')
        assert.equal(entry.loaded, true, 'belt 1: the cache entry says it is a loaded module')

        const own = guard.fakeOnly(fakeSigner())
        const context = await own.openContext({})
        assert.equal(context, own.contexts[own.contexts.length - 1], 'check: the fake browser\'s own context passes')
        const foreign = fakeSigner()
        const open = foreign.openContext
        foreign.openContext = async options => { await open(options); return { from: 'foreign' } }
        guard.fakeOnly(foreign)
        await assert.rejects(() => foreign.openContext({}), /did not come from the fake browser/,
            'check: a foreign context stops the probe')
        const missing = fakeSigner()
        missing.openContext = async () => {}
        guard.fakeOnly(missing)
        await assert.rejects(() => missing.openContext({}), /did not come from the fake browser/,
            'check: a missing context stops the probe')
        return { noBrowsers: guard.noBrowsers, steps: 4 }
    } finally {
        fs.rmSync(tree, { recursive: true, force: true })
    }
}

module.exports = { workerProbeGuard, selfTest }
