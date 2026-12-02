const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

// Every script of the bd records runs on JSON fixtures, without bd (bd is not in CI): a fake
// runner serves what `bd` would answer and records every call — the property the scripts exist
// for is that a text reaches bd as one argument of spawnSync, no shell. The command line itself
// is run with BD_CMD naming no command at all: any run that reaches for bd by mistake fails
// loudly instead of writing. (Qwen2API-6jm.)

const lib = require('../tools/bd-records/lib')
const append = require('../tools/bd-records/append')
const close = require('../tools/bd-records/close')
const create = require('../tools/bd-records/create')
const dump = require('../tools/bd-records/dump')
const list = require('../tools/bd-records/list')
const remember = require('../tools/bd-records/remember')

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-bd-records-'))
const repo = path.join(home, 'repo')
fs.mkdirSync(repo)

const writeFile = (name, text) => {
    const file = path.join(home, name)
    fs.writeFileSync(file, text)
    return file
}
const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'bd-records', name), 'utf8'))
const script = name => path.join(__dirname, '..', 'tools', 'bd-records', name)

const ISSUE = fixture('show-issue.json')[0]
const ID = ISSUE.id

// The fake bd. The states it mutates are what bd itself would keep: a note appended to the field
// the way bd joins them, a close reason put back, a memory written by the key.
const fakeBd = state => {
    const calls = []
    const run = (args, cwd) => {
        calls.push({ args, cwd })
        const [cmd, a] = args
        if (cmd === 'show') {
            const issue = state.issues[a]
            if (!issue) return { status: 1, stdout: '', stderr: 'not found' }
            return { status: 0, stdout: JSON.stringify(state.showAsObject ? issue : [issue]) }
        }
        if (cmd === 'update') {
            const issue = state.issues[args[1]]
            if (!issue) return { status: 1, stdout: '', stderr: 'not found' }
            issue.notes = state.wrongNotes ? 'что-то совсем другое' : lib.expectedNotes(issue.notes || '', args[3])
            return { status: 0, stdout: `Updated issue ${args[1]}` }
        }
        if (cmd === 'close') {
            const issue = state.issues[args[1]]
            issue.status = 'closed'
            issue.close_reason = state.wrongReason ? String(args[3]).slice(0, 8) : args[3]
            return { status: 0, stdout: `Closed issue ${args[1]}` }
        }
        if (cmd === 'list') return { status: 0, stdout: JSON.stringify(args[2] === 'open' ? state.open : state.busy) }
        if (cmd === 'create') return { status: 0, stdout: state.createNoId ? 'Created issue (task, priority 3)' : 'Created issue Qwen2API-zzz (task, priority 3)' }
        if (cmd === 'memories') return { status: 0, stdout: JSON.stringify(state.memories) }
        if (cmd === 'remember') {
            state.memories[args[3]] = state.wrongMemory ? String(args[1]).slice(0, 9) : args[1]
            return { status: 0, stdout: 'Saved memory' }
        }
        return { status: 1, stdout: '', stderr: `unexpected call: ${args.join(' ')}` }
    }
    return { run, calls }
}

const state = over => ({
    issues: { [ID]: structuredClone(ISSUE) },
    showAsObject: false,
    wrongNotes: false,
    wrongReason: false,
    wrongMemory: false,
    createNoId: false,
    open: fixture('list-open.json'),
    busy: fixture('list-in-progress.json'),
    memories: fixture('memories.json'),
    ...over,
})

after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

// --- append.js ---

const noteWith = body => writeFile('note.md', `DATE, TIME UTC — ${body}`)

test('append: an empty field takes the note as it is, and the note goes to bd as one argument', () => {
    const st = state({ issues: { [ID]: { ...ISSUE, notes: '' } } })
    const fake = fakeBd(st)
    const file = noteWith('первая строка\nвторая\n\n')
    const code = append.core(repo, ID, file, '--apply', fake.run)
    assert.equal(code, 0)
    assert.equal(fake.calls.length, 3, 'show, update, show')
    assert.equal(fake.calls[0].cwd, repo, 'bd runs in the repo')
    const text = fake.calls[1].args[3]
    assert.deepEqual(fake.calls[1].args, ['update', ID, '--append-notes', text])
    assert.match(text, /^\d{2}\.\d{2}\.\d{4}, \d{2}:\d{2} UTC — первая строка\nвторая$/, 'the stamp, then the note with its trailing newlines dropped')
    assert.equal(st.issues[ID].notes, text, 'the empty field holds no leading newline')
})

test('append: a filled field is joined by a newline, and the read-back matches', () => {
    const st = state()
    const fake = fakeBd(st)
    const code = append.core(repo, ID, noteWith('новая заметка.'), '--apply', fake.run)
    assert.equal(code, 0)
    const text = fake.calls[1].args[3]
    assert.equal(st.issues[ID].notes, `${ISSUE.notes}\n${text}`)
})

test('append: a rehearsal reads the field and calls bd for nothing else', () => {
    const st = state()
    const fake = fakeBd(st)
    const code = append.core(repo, ID, noteWith('заметка.'), undefined, fake.run)
    assert.equal(code, 0)
    assert.deepEqual(fake.calls.map(c => c.args[0]), ['show'])
})

test('append: no placeholder at the start — nothing done, bd is not called', () => {
    const fake = fakeBd(state())
    const file = writeFile('wrong.md', '01.12.2026, 08:00 UTC — уже с меткой')
    assert.equal(append.core(repo, ID, file, '--apply', fake.run), 1)
    assert.deepEqual(fake.calls, [])
})

test('append: the placeholder again in the body — the stamp would lie twice, nothing done', () => {
    const fake = fakeBd(state())
    const file = noteWith('первая строка\nDATE, TIME UTC — вторая')
    assert.equal(append.core(repo, ID, file, '--apply', fake.run), 1)
    assert.deepEqual(fake.calls, [])
})

test('append: a field read back other than expected keeps both copies by the note file, and fails', () => {
    const st = state({ wrongNotes: true })
    const fake = fakeBd(st)
    const file = noteWith('заметка.')
    const code = append.core(repo, ID, file, '--apply', fake.run)
    assert.equal(code, 2)
    assert.ok(fs.existsSync(`${file}.bd-before.json`), 'the field before')
    assert.ok(fs.existsSync(`${file}.bd-after.json`), 'the field after')
})

test('append: an issue bd does not know stops the run with the code 3', () => {
    const fake = fakeBd(state())
    assert.equal(append.core(repo, 'Qwen2API-none', noteWith('заметка.'), '--apply', fake.run), 3)
})

// --- close.js ---

const reasonFile = body => writeFile('reason.md', body)

test('close: the reason goes as one argument, whatever newlines it holds, and is read back', () => {
    const st = state()
    const fake = fakeBd(st)
    const reason = reasonFile('Причина закрытия.\nВторая строка.\n\n')
    const code = close.core(repo, ID, reason, '--apply', fake.run)
    assert.equal(code, 0)
    assert.equal(fake.calls.length, 3, 'show, close, show')
    assert.deepEqual(fake.calls[1].args, ['close', ID, '--reason', 'Причина закрытия.\nВторая строка.'], 'the trailing newlines are dropped, the rest is one argument')
    assert.equal(st.issues[ID].status, 'closed')
    assert.equal(st.issues[ID].close_reason, 'Причина закрытия.\nВторая строка.')
})

test('close: an issue already closed is left alone', () => {
    const st = state({ issues: { [ID]: { ...ISSUE, status: 'closed', close_reason: 'было' } } })
    const fake = fakeBd(st)
    const code = close.core(repo, ID, reasonFile('ещё раз'), '--apply', fake.run)
    assert.equal(code, 0)
    assert.deepEqual(fake.calls.map(c => c.args[0]), ['show'])
})

test('close: a draft token in the reason stops the run before bd is called', () => {
    const fake = fakeBd(state())
    assert.equal(close.core(repo, ID, reasonFile('слили @@MERGE@@, готово'), '--apply', fake.run), 1)
    assert.deepEqual(fake.calls, [])
})

test('close: a rehearsal reads the issue and closes nothing', () => {
    const fake = fakeBd(state())
    const code = close.core(repo, ID, reasonFile('причина'), undefined, fake.run)
    assert.equal(code, 0)
    assert.deepEqual(fake.calls.map(c => c.args[0]), ['show'])
})

test('close: a reason read back other than as written fails the run', () => {
    const fake = fakeBd(state({ wrongReason: true }))
    assert.equal(close.core(repo, ID, reasonFile('Причина закрытия.'), '--apply', fake.run), 2)
})

// --- create.js ---

test('create: the title and the body go by file, the body path as it is given, and the id is read out', () => {
    const fake = fakeBd(state())
    const title = writeFile('title.txt', 'Заголовок задачи\n')
    const body = writeFile('body.md', 'Тело задачи.\nПроверка.\n\n')
    const code = create.core(repo, 'task', '3', title, body, '--apply', fake.run)
    assert.equal(code, 0)
    assert.deepEqual(fake.calls[0].args, ['create', '--title', 'Заголовок задачи', '--type', 'task', '--priority', '3', '--body-file', body, '--silent'])
    assert.equal(fake.calls[0].cwd, repo)
})

test('create: a draft token in the title or the body stops the run', () => {
    const fake = fakeBd(state())
    const title = writeFile('title.txt', 'Заголовок с @@CI@@ внутри')
    const body = writeFile('body.md', 'Тело.')
    assert.equal(create.core(repo, 'task', '3', title, body, '--apply', fake.run), 1)
    assert.deepEqual(fake.calls, [])
})

test('create: a rehearsal reads the files and creates nothing', () => {
    const fake = fakeBd(state())
    const title = writeFile('title.txt', 'Заголовок')
    const body = writeFile('body.md', 'Тело.')
    const code = create.core(repo, 'task', '3', title, body, undefined, fake.run)
    assert.equal(code, 0)
    assert.deepEqual(fake.calls, [])
})

test('create: an output without an id in it fails the run', () => {
    const fake = fakeBd(state({ createNoId: true }))
    const title = writeFile('title.txt', 'Заголовок')
    const body = writeFile('body.md', 'Тело.')
    assert.equal(create.core(repo, 'task', '3', title, body, '--apply', fake.run), 1)
})

// --- dump.js ---

test('dump: an issue of the array spelling lands in a UTF-8 file, fields, texts, comments and all', () => {
    const fake = fakeBd(state())
    const outdir = path.join(home, 'dump-array')
    const code = dump.core(repo, outdir, [ID], fake.run)
    assert.equal(code, 0)
    const text = fs.readFileSync(path.join(outdir, `${ID}.md`), 'utf8')
    assert.ok(text.startsWith('id: Qwen2API-fix\n'), text.slice(0, 80))
    assert.ok(text.includes('title: Пример задачи: сводка записей\n'), text)
    assert.ok(text.includes(`===== notes (${ISSUE.notes.length} chars) =====\n${ISSUE.notes}\n`), text)
    assert.ok(text.includes('===== comments (2) ====='), text)
    assert.ok(text.includes('Первый комментарий.'), text)
    assert.ok(text.includes('===== other keys =====\nid, title, description'), text)
})

test('dump: an issue served as one object is read the same way', () => {
    const fake = fakeBd(state({ showAsObject: true }))
    const outdir = path.join(home, 'dump-object')
    const code = dump.core(repo, outdir, [ID], fake.run)
    assert.equal(code, 0)
    const text = fs.readFileSync(path.join(outdir, `${ID}.md`), 'utf8')
    assert.ok(text.includes('===== comments (2) ====='), text)
})

test('dump: an issue bd does not know fails the run, the rest is written still', () => {
    const fake = fakeBd(state())
    const outdir = path.join(home, 'dump-partial')
    const code = dump.core(repo, outdir, [ID, 'Qwen2API-none'], fake.run)
    assert.equal(code, 1)
    assert.ok(fs.existsSync(path.join(outdir, `${ID}.md`)))
    assert.ok(!fs.existsSync(path.join(outdir, 'Qwen2API-none.md')))
})

test('dump: an output that is not JSON fails the run', () => {
    const st = state()
    const fake = fakeBd(st)
    const raw = fake.run
    const broken = args => (args[0] === 'show' ? { status: 0, stdout: 'not json at all' } : raw(args))
    assert.equal(dump.core(repo, path.join(home, 'dump-broken'), [ID], broken), 1)
})

// --- list.js ---

test('list: open and in_progress merged by id, sorted, as a UTF-8 table', () => {
    const fake = fakeBd(state())
    const out = path.join(home, 'open-table.md')
    const code = list.core(repo, out, fake.run)
    assert.equal(code, 0)
    assert.deepEqual(fake.calls.map(c => c.args), [['list', '--status', 'open', '--json'], ['list', '--status', 'in_progress', '--json']])
    const text = fs.readFileSync(out, 'utf8')
    assert.ok(text.startsWith('open + in_progress: 3\n'), text.slice(0, 60))
    assert.ok(text.includes('\n- Qwen2API-aaa | open | P2 | bug | assignee: — | updated 2026-12-01T15:45 | comments 3\n'), text)
    assert.ok(text.includes('\n- Qwen2API-bbb | open | P4 | task | assignee: — | updated 2026-12-02T07:10 | comments ?\n'), text)
    assert.ok(text.includes('\n- Qwen2API-ccc | in_progress | P3 | task | assignee: — | updated 2026-12-02T06:00 | comments 0\n'), text)
    assert.ok(text.includes('    Открытая задача Б: без комментария и исполнителя'), text)
})

test('list: a listing bd does not give fails the run', () => {
    const st = state()
    const fake = fakeBd(st)
    const raw = fake.run
    const broken = args => (args[2] === 'in_progress' ? { status: 1, stdout: '', stderr: 'boom' } : raw(args))
    assert.equal(list.core(repo, path.join(home, 'no-table.md'), broken), 1)
})

// --- remember.js ---

test('remember: the value of a memory as the JSON holds it, object and list spellings', () => {
    assert.equal(remember.memoryValue({ schema_version: 1, key: 'текст' }, 'key'), 'текст')
    assert.equal(remember.memoryValue([{ text: 'а' }, { memory: 'б' }], 'key'), 'а\nб')
    assert.equal(remember.memoryValue({ schema_version: 1 }, 'key'), undefined)
    assert.equal(remember.memoryValue(null, 'key'), undefined)
})

test('remember: a new key takes the text as one argument and is read back as written', () => {
    const st = state({ memories: { schema_version: 1 } })
    const fake = fakeBd(st)
    const file = writeFile('memory.txt', 'текст памяти с кириллицей.\n')
    const code = remember.core(repo, 'a-new-key', file, '--apply', fake.run)
    assert.equal(code, 0)
    assert.deepEqual(fake.calls[1].args, ['remember', 'текст памяти с кириллицей.', '--key', 'a-new-key'])
    assert.equal(st.memories['a-new-key'], 'текст памяти с кириллицей.')
})

test('remember: a key that holds a text is told as it is, and a rehearsal writes nothing', () => {
    const fake = fakeBd(state())
    const code = remember.core(repo, 'bd-dolt-push-broken', writeFile('memory.txt', 'новый текст'), undefined, fake.run)
    assert.equal(code, 0)
    assert.deepEqual(fake.calls.map(c => c.args[0]), ['memories'])
})

test('remember: a draft token in the text stops the run', () => {
    const fake = fakeBd(state())
    assert.equal(remember.core(repo, 'a-key', writeFile('memory.txt', 'текст @@MERGE@@'), '--apply', fake.run), 1)
    assert.deepEqual(fake.calls, [])
})

test('remember: a text read back other than as written fails the run', () => {
    const fake = fakeBd(state({ wrongMemory: true }))
    assert.equal(remember.core(repo, 'bd-dolt-push-broken', writeFile('memory.txt', 'новый текст целиком'), '--apply', fake.run), 2)
})

// --- the command line ---

// The scripts of the command line, with BD_CMD naming no command: anything that would reach bd
// fails loudly, so these runs pin the exits that come before bd, and the safety of a dead bd.
const cli = (name, args) => {
    const r = spawnSync(process.execPath, [script(name), ...args], {
        cwd: home, encoding: 'utf8',
        env: { ...process.env, BD_CMD: 'definitely-not-bd-6jm' },
    })
    return { code: r.status, err: r.stderr }
}

test('the command line: a usage that is short, or a flag that is none, is refused with the code 2', () => {
    assert.equal(cli('append.js', []).code, 2)
    assert.equal(cli('close.js', [repo, ID]).code, 2)
    assert.equal(cli('close.js', [repo, ID, reasonFile('причина'), '--aply']).code, 2)
    assert.equal(cli('create.js', [repo, 'task', '3']).code, 2)
    assert.equal(cli('dump.js', [repo, path.join(home, 'd')]).code, 2)
    assert.equal(cli('list.js', [repo]).code, 2)
    assert.equal(cli('remember.js', [repo, 'key', writeFile('memory.txt', 'текст'), '--show']).code, 2)
    const refused = cli('close.js', [repo, ID])
    assert.match(refused.err, /usage: node tools\/bd-records\/close\.js/)
})

test('the command line: a bd that cannot start at all stops the run with the code 3, nothing written', () => {
    assert.equal(cli('close.js', [repo, ID, reasonFile('причина')]).code, 3, 'the rehearsal fails first, at the reading')
    assert.equal(cli('append.js', [repo, ID, noteWith('заметка.')]).code, 3)
})
