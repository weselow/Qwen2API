const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

// The filler of the draft tokens on fixtures in a temporary directory: a token found once is
// substituted; a token found zero times, or twice, refuses the run with nothing written; a
// token of the @@WORD@@ form left after the substitutions refuses too. The core is run with an
// injected io as well — the seam the tests of the command line do not need but the callers
// might. (Qwen2API-a7p, the port of the volatile fill.js; the way tests/apply-patch.test.js
// runs its tool.)

const { fill } = require('../tools/fill')
const tool = path.join(__dirname, '..', 'tools', 'fill.js')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-fill-'))

const write = (name, text) => {
    const file = path.join(home, name)
    fs.writeFileSync(file, text)
    return file
}
const read = name => fs.readFileSync(path.join(home, name), 'utf8')
const run = (...args) => {
    const r = spawnSync(process.execPath, [tool, ...args], { cwd: home, encoding: 'utf8' })
    return { code: r.status, out: r.stdout, err: r.stderr }
}
const DRAFT = [
    '# REPORT — сессия',
    '',
    'PR: https://github.com/weselow/Qwen2API/pull/@@MERGE@@',
    'CI: @@CI@@',
    '',
].join('\r\n')
const FILLED = [
    '# REPORT — сессия',
    '',
    'PR: https://github.com/weselow/Qwen2API/pull/abc1234',
    'CI: pass',
    '',
].join('\n')

after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

test('the found tokens are substituted: CRLF read as LF, Cyrillic kept, the value lands as it is written', () => {
    const from = write('draft.md', DRAFT)
    const done = run(from, path.join(home, 'final.md'), 'MERGE=abc1234', 'CI=pass')
    assert.equal(done.code, 0, done.err)
    assert.equal(read('final.md'), FILLED, 'CRLF in, LF out, both tokens in place')
    assert.equal(done.out, `${path.join(home, 'final.md')}: ${FILLED.length} chars, MERGE abc1234, CI pass\n`, done.out)
    // $& in a value is kept as written, not read as the match.
    const shell = write('shell.md', 'см. @@MERGE@@ и дальше')
    assert.equal(run(shell, path.join(home, 'shell.out'), 'MERGE=a $& $1 $$ b').code, 0)
    assert.equal(read('shell.out'), 'см. a $& $1 $$ b и дальше')
})

test('a token not in the text refuses the run, and nothing is written', () => {
    const from = write('no-ci.md', 'PR: @@MERGE@@ только.')
    const refused = run(from, path.join(home, 'no-ci.out'), 'MERGE=x', 'CI=pass')
    assert.equal(refused.code, 1)
    assert.match(refused.err, /the token @@CI@@ is not in the text — nothing written/, refused.err)
    assert.equal(fs.existsSync(path.join(home, 'no-ci.out')), false, 'no out file')
    // A file that holds no token at all is refused the same way: the fill is not a copy.
    const plain = write('plain.md', 'ни одного токена')
    assert.equal(run(plain, path.join(home, 'plain.out'), 'MERGE=x').code, 1)
    assert.equal(fs.existsSync(path.join(home, 'plain.out')), false)
})

test('a token found twice refuses the run, and nothing is written', () => {
    const from = write('twice.md', 'первый @@MERGE@@, второй @@MERGE@@')
    const refused = run(from, path.join(home, 'twice.out'), 'MERGE=x')
    assert.equal(refused.code, 1)
    assert.match(refused.err, /the token @@MERGE@@ is found 2 times — nothing written/, refused.err)
    assert.equal(fs.existsSync(path.join(home, 'twice.out')), false, 'no out file')
})

test('a token left after the substitutions refuses the run, and nothing is written', () => {
    // A token the pairs do not name.
    const from = write('extra.md', '@@MERGE@@ и @@EXTRA@@')
    const refused = run(from, path.join(home, 'extra.out'), 'MERGE=x')
    assert.equal(refused.code, 1)
    assert.match(refused.err, /a token is left: @@EXTRA@@/, refused.err)
    assert.equal(fs.existsSync(path.join(home, 'extra.out')), false, 'no out file')
    // A value that itself carries a token would plant one — caught by the same check.
    const planter = write('planter.md', 'один токен: @@MERGE@@')
    assert.match(run(planter, path.join(home, 'planter.out'), 'MERGE=@@CI@@').err, /a token is left: @@CI@@/)
    assert.equal(fs.existsSync(path.join(home, 'planter.out')), false)
})

test('the command line: missing arguments, no pairs, or a flag that is none — the code 2 with the usage', () => {
    const from = write('draft2.md', '@@MERGE@@')
    assert.equal(run().code, 2, 'no arguments at all')
    assert.equal(run(from).code, 2, 'no out file, no pairs')
    assert.equal(run(from, path.join(home, 'x.out')).code, 2, 'no pairs')
    assert.equal(run(from, path.join(home, 'x.out'), '--apply').code, 2, 'a flag where a pair is expected')
    assert.equal(run(from, path.join(home, 'x.out'), 'merge=x').code, 2, 'the name is not of the @@WORD@@ form')
    assert.match(run().err, /^usage: node tools\/fill\.js /, run().err)
})

test('the core with an injected io: the code returned, the write and the telling where they are told', () => {
    const kept = {}
    const said = []
    const code = fill('вход.md', 'выход.md', [['MERGE', 'решено']], {
        read: () => 'итог: @@MERGE@@\n',
        write: (file, text) => { kept[file] = text },
        log: said.push.bind(said),
        error: said.push.bind(said),
    })
    assert.equal(code, 0)
    assert.equal(kept['выход.md'], 'итог: решено\n')
    assert.deepEqual(said, ['выход.md: 13 chars, MERGE решено'])
    // The refusals return their code before any write, with the io given.
    const refused = fill('вход.md', 'выход.md', [['CI', 'pass']], {
        read: () => 'итог: @@MERGE@@\n', write: (file, text) => { kept[file] = text }, error: said.push.bind(said),
    })
    assert.equal(refused, 1)
    assert.equal(kept['выход.md'], 'итог: решено\n', 'the refusal wrote nothing')
})
