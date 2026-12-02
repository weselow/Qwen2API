const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

// The panel's stand-in /api (tools/mock-panel.js), run as its own process against a scratch dist:
// /verify answers what the route guard waits for; getAllAccounts gives five accounts; accountStats
// carries the statuses with quotaCooldowns and cooldownReason; an unknown path falls back to
// index.html; a static file goes out with its Content-Type; a path that leaves the dist is a 403;
// the rest of /api and /v1 is the shapeless { success: true, data: null }. Nothing here leans on
// the tickings of the marks (the 12 s short one included): the answers are read once, at once.
// (Qwen2API-8p5, the port of the volatile C:\temp\b0d-visual\mock.js.)

const tool = path.join(__dirname, '..', 'tools', 'mock-panel.js')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mock-panel-'))
const dist = path.join(home, 'dist')
const INDEX = '<html><body>panel index page</body></html>'
const APP_JS = 'console.log("the panel script")'
const FAVICON = '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
fs.mkdirSync(path.join(dist, 'assets'), { recursive: true })
fs.writeFileSync(path.join(dist, 'index.html'), INDEX)
fs.writeFileSync(path.join(dist, 'assets', 'app.js'), APP_JS)
fs.writeFileSync(path.join(dist, 'favicon.svg'), FAVICON)

// Poll until the stand-in answers: the child takes a moment to come up.
const until = async (condition, timeoutMs = 15000, what = 'condition') => {
    const deadline = Date.now() + timeoutMs
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`${what} not met in ${timeoutMs} ms`)
        await new Promise(resolve => setTimeout(resolve, 50))
    }
}

const freePort = () => new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
        const { port } = server.address()
        server.close(() => resolve(port))
    })
    server.on('error', reject)
})

// One request, one answer: the code, the Content-Type and the body as text.
const ask = (port, method, where, body = null) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: where }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({
            code: res.statusCode,
            type: res.headers['content-type'] || '',
            text: Buffer.concat(chunks).toString('utf8')
        }))
    })
    req.setTimeout(5000, () => req.destroy(new Error(`the stand-in did not answer in 5 s: ${method} ${where}`)))
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
})

let child = null
let port = null
let said = ''
const start = async () => {
    if (child) return
    port = await freePort()
    child = spawn(process.execPath, [tool, dist, String(port)], { stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', chunk => { said += chunk })
    child.stderr.on('data', chunk => { said += chunk })
    try {
        await until(async () => {
            try { await ask(port, 'GET', '/verify'); return true } catch { return false }
        }, 15000, 'the stand-in to come up')
    } catch (error) {
        // What the child said names the failure: a wrong argument, a port taken, a crash.
        throw new Error(`${error.message}; the stand-in said: ${said.trim() || 'nothing'}`, { cause: error })
    }
}

// The child ends before anything else happens: a polite kill first, SIGKILL if it keeps living,
// and a last-word kill at the exit of the process should a test have died in between.
const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const gone = new Promise(resolve => child.once('exit', resolve))
    child.kill()
    await Promise.race([gone, new Promise(resolve => setTimeout(resolve, 3000))])
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await gone
}
process.on('exit', () => { if (child && child.exitCode === null && child.signalCode === null) child.kill() })
after(async () => {
    await stop()
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 })
})

// The answer of accountStats is read once and shared: the second reading would be a different
// minute of the marks' lives, and nothing here may lean on that.
let statsReading = null
const stats = async () => {
    if (!statsReading) statsReading = ask(port, 'GET', '/api/accountStats').then(r => JSON.parse(r.text))
    return statsReading
}

test('/verify answers exactly what the route guard waits for', async () => {
    await start()
    const answer = await ask(port, 'POST', '/verify')
    assert.equal(answer.code, 200)
    assert.match(answer.type, /^application\/json/)
    assert.deepEqual(JSON.parse(answer.text), { status: 200, isAdmin: true })
})

test('/api/getAllAccounts: a total of five and five accounts with the fields the panel reads', async () => {
    await start()
    const answer = await ask(port, 'GET', '/api/getAllAccounts')
    assert.equal(answer.code, 200)
    const body = JSON.parse(answer.text)
    assert.equal(body.total, 5)
    assert.ok(Array.isArray(body.data), 'the accounts are under data, not beside it')
    assert.equal(body.data.length, 5)
    for (const account of body.data) {
        for (const field of ['email', 'password', 'token', 'expires', 'proxy']) {
            assert.ok(field in account, `the field ${field} of an account is in place`)
        }
    }
    assert.equal(new Set(body.data.map(a => a.email)).size, 5, 'five distinct emails')
})

test('/api/accountStats: the statuses carry quotaCooldowns and cooldownReason', async () => {
    await start()
    const body = await stats()
    assert.equal(body.cliQuotaLimit, 200)
    assert.equal(body.accounts.length, 5)
    const byEmail = Object.fromEntries(body.accounts.map(a => [a.email, a]))
    const cooled = byEmail['two-marks@example.com']
    assert.equal(cooled.status.kind, 'cooldown')
    assert.equal(cooled.status.cooldownReason, 'quota')
    assert.ok(Array.isArray(cooled.status.quotaCooldowns) && cooled.status.quotaCooldowns.length > 0, 'the marks of the quota are in place')
    for (const mark of cooled.status.quotaCooldowns) {
        assert.ok('model' in mark && 'cooldownEndsAt' in mark, 'a mark is a model with a time')
    }
    const failing = byEmail['failures@example.com']
    assert.equal(failing.status.kind, 'cooldown')
    assert.equal(failing.status.cooldownReason, 'failures', 'the cooldown without marks is the failures')
    assert.deepEqual(failing.status.quotaCooldowns, [])
    const active = byEmail['active@example.com']
    assert.equal(active.status.kind, 'active')
    assert.equal(active.status.cooldownReason, null)
})

test('/api/keyClients: every key with its clients since a start, the rejected apart', async () => {
    await start()
    const answer = await ask(port, 'GET', '/api/keyClients')
    assert.equal(answer.code, 200)
    const body = JSON.parse(answer.text)
    assert.equal(typeof body.since, 'number', 'the page says from when it counts')
    assert.ok(Array.isArray(body.keys) && body.keys.length >= 2, 'several keys, used or not')
    for (const entry of body.keys) {
        assert.ok(typeof entry.key === 'string' && entry.key !== '', 'a key of its own')
        assert.equal(typeof entry.isAdmin, 'boolean', 'isAdmin said for every key')
        assert.ok(Array.isArray(entry.clients), `the clients of ${entry.key} are an array, an unused key included`)
        for (const client of entry.clients) {
            for (const field of ['ip', 'requests', 'firstSeen', 'lastSeen']) {
                assert.ok(field in client, `the field ${field} of a client is in place`)
            }
        }
    }
    const admin = body.keys.find(entry => entry.isAdmin === true)
    assert.ok(admin && admin.clients.length > 0, 'the admin key has clients to show')
    assert.ok(body.keys.some(entry => entry.clients.length === 0), 'a key nobody used is in the list too')
    assert.ok(Array.isArray(body.rejected.clients) && body.rejected.clients.length > 0, 'the knocking without a key, apart')
    for (const client of body.rejected.clients) assert.ok('ip' in client && 'requests' in client, 'a rejected client is an address with requests')
})

test('an unknown path falls back to index.html, deep ones included', async () => {
    await start()
    for (const where of ['/some/unknown/route', '/auth/extra/deep']) {
        const answer = await ask(port, 'GET', where)
        assert.equal(answer.code, 200, where)
        assert.match(answer.type, /^text\/html/, where)
        assert.equal(answer.text, INDEX, where)
    }
})

test('a static file goes out with its own Content-Type and its own body', async () => {
    await start()
    const script = await ask(port, 'GET', '/assets/app.js')
    assert.equal(script.code, 200)
    assert.equal(script.type, 'text/javascript; charset=utf-8')
    assert.equal(script.text, APP_JS)
    const icon = await ask(port, 'GET', '/favicon.svg')
    assert.equal(icon.code, 200)
    assert.equal(icon.type, 'image/svg+xml')
    assert.equal(icon.text, FAVICON)
})

test('a path that leaves the dist is refused with 403', async () => {
    await start()
    // The URL keeps %2f and %2e inside one segment as they are, so this reaches the dist as
    // /deep/../../secret.txt; a bare %2e%2e segment the URL itself would have folded away.
    const answer = await ask(port, 'GET', '/deep/%2e%2e%2f%2e%2e/secret.txt')
    assert.equal(answer.code, 403)
})

test('the rest of /api and /v1 is the shapeless success, whatever the path', async () => {
    await start()
    for (const where of ['/api/unknown', '/v1/models']) {
        const answer = await ask(port, 'GET', where)
        assert.equal(answer.code, 200, where)
        assert.deepEqual(JSON.parse(answer.text), { success: true, data: null }, where)
    }
})
