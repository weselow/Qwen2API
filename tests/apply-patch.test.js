const { test, beforeEach, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

// The patcher as a tool, on a small tree in a temporary directory: anchors counted, rehearsal by
// default, --apply writes all of it or none, and no carriage return reaches a file (Qwen2API-6jm,
// the port of the volatile apply-patch.js; the same way tests/mutate-runner.test.js runs its tool).

const tool = path.join(__dirname, '..', 'tools', 'apply-patch.js')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-apply-patch-'))
const tree = path.join(home, 'tree')

const CODE = ['const start = (x) => x + 1', 'module.exports = { start }', ''].join('\n')
const NOTE = '# Заголовок\n\nстрока один.\n'
const CODE_APPLIED = ['const start = (x) => x + 2 /* $& $1 $$ */', 'module.exports = { start }', ''].join('\n')

const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(tree, name)), { recursive: true })
    fs.writeFileSync(path.join(tree, name), text)
}
const read = name => fs.readFileSync(path.join(tree, name), 'utf8')
const patch = (name, body) => {
    const file = path.join(home, name)
    fs.writeFileSync(file, body)
    return file
}
const run = (patchFile, ...args) => {
    const argv = patchFile === undefined ? [tool, tree] : [tool, tree, patchFile, ...args]
    const r = spawnSync(process.execPath, argv, { cwd: home, encoding: 'utf8' })
    return { code: r.status, out: r.stdout, err: r.stderr }
}
// A patch of one hunk over src/a.js.
const hunk = (file, find, replace) => [`@@@FILE ${file}`, '@@@FIND', find, '@@@REPLACE', replace, '@@@END', ''].join('\n')

write('src/a.js', CODE)
write('docs/note.md', NOTE)

beforeEach(() => {
    write('src/a.js', CODE)
    write('docs/note.md', NOTE)
})
after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

test('a rehearsal counts every anchor and writes nothing', () => {
    const { code, out } = run(patch('rehearsal.patch', hunk('src/a.js', 'x + 1', 'x + 2')))
    assert.equal(code, 0)
    assert.ok(out.includes('#1 src/a.js: anchor once (5 -> 5 chars)'), out)
    assert.ok(out.includes('REHEARSAL OK: 1 hunk(s) in 1 file(s)'), out)
    assert.equal(read('src/a.js'), CODE, 'nothing written without --apply')
})

test('--apply writes the replacement; $& and $1 in a REPLACE are kept as written', () => {
    const { code, out } = run(patch('apply.patch', hunk('src/a.js', 'x + 1', 'x + 2 /* $& $1 $$ */')), '--apply')
    assert.equal(code, 0)
    assert.ok(out.includes('APPLIED: 1 hunk(s) in 1 file(s)'), out)
    assert.equal(read('src/a.js'), CODE_APPLIED)
})

test('an anchor found zero times rejects the patch, and nothing is written', () => {
    const { code, err } = run(patch('zero.patch', hunk('src/a.js', 'x + 9', 'x + 2')), '--apply')
    assert.equal(code, 1)
    assert.ok(err.includes('the anchor is found 0 times, not once'), err)
    assert.ok(err.includes('REJECTED: 1 hunk(s) of 1; nothing written'), err)
    assert.equal(read('src/a.js'), CODE)
})

test('an anchor found twice rejects the patch, and nothing is written', () => {
    write('src/a.js', 'const a = (x) => x + 1 + x + 1\n')
    const { code, err } = run(patch('twice.patch', hunk('src/a.js', 'x + 1', 'x + 2')), '--apply')
    assert.equal(code, 1)
    assert.ok(err.includes('the anchor is found 2 times, not once'), err)
    assert.ok(err.includes('REJECTED: 1 hunk(s) of 1; nothing written'), err)
    assert.equal(read('src/a.js'), 'const a = (x) => x + 1 + x + 1\n')
})

test('all of it or none: a bad second hunk leaves the first file alone', () => {
    const body = hunk('docs/note.md', 'строка один.', 'строка два.') + hunk('src/a.js', 'nowhere', 'elsewhere')
    const { code, err } = run(patch('two-files.patch', body), '--apply')
    assert.equal(code, 1)
    assert.ok(err.includes('REJECTED: 1 hunk(s) of 2; nothing written'), err)
    assert.equal(read('src/a.js'), CODE)
    assert.equal(read('docs/note.md'), NOTE)
})

test('a carriage return in what would be written refuses the run, with --apply too', () => {
    // A lone CR inside a line survives the CRLF reading of the patch and must never reach a file.
    const body = hunk('src/a.js', 'x + 1', 'x + 1\r const y = 2')
    const { code, err } = run(patch('cr.patch', body), '--apply')
    assert.equal(code, 1)
    assert.ok(err.includes('a carriage return would be written'), err)
    assert.equal(read('src/a.js'), CODE)
})

test('two hunks in one file, both applied in their order', () => {
    const body = hunk('src/a.js', 'x + 1', 'x + 2') + hunk('src/a.js', 'module.exports', 'module.gives')
    const { code, out } = run(patch('one-file.patch', body), '--apply')
    assert.equal(code, 0)
    assert.ok(out.includes('APPLIED: 2 hunk(s) in 1 file(s)'), out)
    assert.equal(read('src/a.js'), ['const start = (x) => x + 2', 'module.gives = { start }', ''].join('\n'))
})

test('Cyrillic is read and written as UTF-8, exactly as it stands', () => {
    const { code } = run(patch('cyr.patch', hunk('docs/note.md', 'строка один.', 'строка два — готово.')), '--apply')
    assert.equal(code, 0)
    assert.equal(read('docs/note.md'), '# Заголовок\n\nстрока два — готово.\n')
})

test('the command line and the broken patches: exit 2, exit 3, and the rejections of content', () => {
    assert.equal(run().code, 2, 'no patch file')
    assert.equal(run(patch('u.patch', hunk('src/a.js', 'a', 'b')), '--oops').code, 2, 'an unknown flag')
    assert.equal(run(patch('empty.patch', '')).code, 3, 'no hunks in the patch')
    assert.equal(run(patch('open.patch', ['@@@FILE src/a.js', '@@@FIND', 'x + 1', '@@@REPLACE', 'x + 2', ''].join('\n'))).code, 3, 'a hunk not closed with @@@END')
    assert.equal(run(patch('stray.patch', 'строка мимо куска\n')).code, 3, 'a stray line outside a hunk')
    assert.equal(run(patch('nofind.patch', ['@@@FILE src/a.js', '@@@FIND', '@@@REPLACE', 'x + 2', '@@@END', ''].join('\n')), '--apply').code, 1, 'an empty FIND')
    const gone = run(patch('gone.patch', hunk('src/gone.js', 'a', 'b')), '--apply')
    assert.equal(gone.code, 1, 'no such file')
    assert.ok(gone.err.includes('src/gone.js: no such file'), gone.err)
})
