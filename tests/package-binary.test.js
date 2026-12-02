const test = require('node:test')
const assert = require('node:assert/strict')
const { execFile, execFileSync } = require('node:child_process')
const { promisify } = require('node:util')
const { createHash } = require('node:crypto')
const { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')

// The packaging step must not die over its own cleanup (Qwen2API-1xr).
//
// 2026-12-02, CI "Binary and container (windows-x64)": Bun 1.3.14 answered
// EFAULT on the bare `rm` of the staging directory 2 ms after the archive was
// written — the job red three runs of one PR in a row, with every check
// before it green. Since then tools/package-binary.mjs takes the staging
// directory away through tools/remove-directory.js#discardTemporaryDirectory,
// the way the three smokes do: whatever becomes of the directory, the run is
// told of it in the log and the step stays green.
//
// The script is a straight-line program without a seam for a failing `rm`,
// so the stubborn-cleanup run below swaps the fixture's copy of the wrapper
// for one modelling the outcome the real wrapper guarantees; the wrapper's
// own side of that contract (EFAULT waited out, a left-over warned of) is
// pinned by tests/remove-directory.test.js. `tar` must be on PATH — it is in
// the gate image, as it is in CI.
const NAME = 'qwen2api-fixture'
const PLATFORM = 'linux-x64'
const ARCHIVE = `${NAME}-v1.2.3-${PLATFORM}.tar.gz`

const fixtureRoots = []

// A minimal project the real script accepts: its projectRoot is the fixture,
// derived from the copied script's own location.
async function makeFixture(wrapperSource) {
    const root = await mkdtemp(path.join(tmpdir(), 'qwen-package-binary-'))
    fixtureRoots.push(root)
    await mkdir(path.join(root, 'tools'), { recursive: true })
    await mkdir(path.join(root, 'pkg_dist'))
    await cp(path.join(__dirname, '../tools/package-binary.mjs'), path.join(root, 'tools/package-binary.mjs'))
    await cp(path.join(__dirname, '../tools/release-metadata.cjs'), path.join(root, 'tools/release-metadata.cjs'))
    await writeFile(path.join(root, 'tools/remove-directory.js'), wrapperSource)
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: NAME, version: '1.2.3' }))
    await writeFile(path.join(root, 'pkg_dist', `${NAME}-${PLATFORM}`), 'binary bytes\n')
    await writeFile(path.join(root, '.env.example'), 'API_KEY=\n')
    return root
}

const runPackager = root => promisify(execFile)(
    process.execPath,
    [path.join(root, 'tools', 'package-binary.mjs'), '--platform', PLATFORM],
    { cwd: root, maxBuffer: 4 * 1024 * 1024 }
)

const readChecksum = async releases => {
    const archive = await readFile(path.join(releases, ARCHIVE))
    const digest = createHash('sha256').update(archive).digest('hex')
    return readFile(path.join(releases, `${ARCHIVE}.sha256`), 'utf8')
        .then(written => assert.equal(written, `${digest}  ${ARCHIVE}\n`, 'the checksum file names the archive and its digest'))
}

const stagingLeft = async root =>
    (await readdir(path.join(root, 'pkg_dist', 'releases'))).filter(name => name.startsWith('.staging-'))

// The one environment wrinkle: GNU tar reads `-f C:\…` as a remote tape device
// ("Cannot connect to C:"), so a host run on Windows whose tar is Git Bash's
// cannot drive the script's tar call; bsdtar — CI's windows-2022 has it in
// System32 — and every POSIX tar take the path as it is. Where tar cannot
// pack a Windows path, these tests say so and skip themselves; the gate runs
// them in the node24 image, where tar is POSIX and present (the gate fails
// NOT_ALL_RAN on a skipped test — a missing tool must not pass for a passed
// test; tests/release-workflow.test.js, Qwen2API-288, is the precedent).
const hostTarPacksWindowsPaths = () => {
    if (process.platform !== 'win32') return true
    try {
        return !/GNU tar/.test(execFileSync('tar', ['--version'], { encoding: 'utf8' }))
    } catch { return false }
}

const skipWithoutTar = t => {
    if (!hostTarPacksWindowsPaths()) {
        t.diagnostic('SKIP: the host tar is GNU tar on Windows — it reads -f C:\\… as a remote device. The gate runs this in the node24 image.')
        t.skip('the host tar cannot take a Windows path')
        return true
    }
    return false
}

test('a packaging whose cleanup succeeds: archive and checksum, nothing said, nothing left', async t => {
    if (skipWithoutTar(t)) return
    const root = await makeFixture(
        await readFile(path.join(__dirname, '../tools/remove-directory.js'), 'utf8'))
    const { stdout, stderr } = await runPackager(root)
    assert.match(stdout, new RegExp(`Packaged .*${ARCHIVE.replace(/\./g, '\\.')}`))
    assert.equal(stderr, '', 'a clean packaging says nothing on the warning channel')
    const releases = path.join(root, 'pkg_dist', 'releases')
    assert.deepEqual((await readdir(releases)).sort(), [ARCHIVE, `${ARCHIVE}.sha256`], 'no .staging-* is left behind')
    await readChecksum(releases)
})

test('a packaging whose cleanup never succeeds still exits 0, says why, and the archive stands (Qwen2API-1xr)', async t => {
    if (skipWithoutTar(t)) return
    const root = await makeFixture(`'use strict'

// The fixture's wrapper: models the outcome tools/remove-directory.js
// guarantees — a directory that never goes is warned of, not thrown.
const { readdir } = require('node:fs/promises')
async function discardTemporaryDirectory(directory) {
    const left = await readdir(directory).then(names => names.join(', ') || 'nothing', () => 'not readable')
    console.warn(\`The temporary directory is left in place — still there after 10 attempts (EFAULT); in it now: \${left}: \${directory}\`)
    return { removed: false, attempts: 10, error: Object.assign(new Error(\`EFAULT: bad address in system call argument, rm '\${directory}'\`), { code: 'EFAULT' }) }
}
module.exports = { removeDirectory: discardTemporaryDirectory, discardTemporaryDirectory }
`)
    const { stdout, stderr } = await runPackager(root)
    assert.match(stdout, new RegExp(`Packaged .*${ARCHIVE.replace(/\./g, '\\.')}`), 'the archive is packaged before the cleanup runs')
    assert.match(stderr, /left in place .*EFAULT/, 'what stayed behind is named in the log')
    const releases = path.join(root, 'pkg_dist', 'releases')
    await readChecksum(releases)
    assert.equal((await stagingLeft(root)).length, 1, 'the staging directory is left in place, and that is not a failure')
})

test.after(() => Promise.all(fixtureRoots.map(root => rm(root, { recursive: true, force: true }))))
