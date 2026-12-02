// The addresses of the clients of every API key (Qwen2API-34s, 2026-12-02): the counter of
// src/utils/key-clients.js; the address as Express reads it with one proxy step trusted; GET /api/keyClients on
// a real server with the real middlewares and the real routers. The clock is the test's from before the first
// require: the counter is loaded under it and counts from `since`. This file pulls in data-persistence and the
// redis client (through the settings router): run it through `npm test` (--test-force-exit), never standalone.
const test = require('node:test')
const assert = require('node:assert/strict')
const { mock } = require('node:test')
const fs = require('node:fs')
const Module = require('node:module')

const T0 = Date.UTC(2026, 11, 2, 12, 0, 0)
mock.timers.enable({ apis: ['Date'], now: T0 })

process.env.API_KEY = 'kc-admin,kc-regular'
process.env.DATA_SAVE_MODE = 'none'

// The models-map.js stub goes into require.cache before the settings router is loaded (settings.js destructures
// getLatestModels at its first require), as tests/settings-route.test.js does.
const modelsMapPath = require.resolve('../src/models/models-map.js')
const modelsMapStub = new Module(modelsMapPath)
modelsMapStub.filename = modelsMapPath
modelsMapStub.loaded = true
modelsMapStub.exports = { getLatestModels: async () => [] }
require.cache[modelsMapPath] = modelsMapStub

const express = require('express')
const config = require('../src/config/index.js')
const counter = require('../src/utils/key-clients')
const { apiKeyVerify, registerHeavyEndpointLimit } = require('../src/middlewares/authorization')
const verifyRouter = require('../src/routes/verify')
const settingsRouter = require('../src/routes/settings')

const ADMIN = 'kc-admin'
const REGULAR = 'kc-regular'
const KEY_LIST = { keys: config.apiKeys, adminKey: config.adminKey }
const DAY = counter.STALE_AFTER_MS
const request = ip => ({ ip })
const client = (ip, requests, firstSeen, lastSeen) => ({ ip, requests, firstSeen, lastSeen })
const clientsOf = (snapshot, key) => snapshot.keys.find(entry => entry.key === key)?.clients

// The fake time, as the test moved it.
let clock
const advance = (ms) => { mock.timers.tick(ms); clock += ms }
const rows = () => counter.keyClientsSnapshot(KEY_LIST)

const sinceAtLoad = counter.keyClientsSnapshot(KEY_LIST).since

test.beforeEach(() => {
    counter.resetKeyClients()
    clock = Date.now()
})

test('the count starts when the counter is loaded, and again at a reset', () => {
    assert.equal(sinceAtLoad, T0)
    advance(60 * 1000)
    counter.resetKeyClients()
    assert.equal(rows().since, clock)
})

test('an address is a client of its key: two keys are two tables, and every request of its address is counted', () => {
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    counter.recordKeyClient(request('192.0.2.1'), REGULAR)
    const snapshot = rows()
    assert.deepEqual(snapshot.keys.map(entry => [entry.key, entry.isAdmin]), [[ADMIN, true], [REGULAR, false]])
    assert.deepEqual(clientsOf(snapshot, ADMIN), [client('192.0.2.1', 2, clock, clock)])
    assert.deepEqual(clientsOf(snapshot, REGULAR), [client('192.0.2.1', 1, clock, clock)])
})

test('one request is counted once however many times its key is checked on the way of it', () => {
    const req = request('192.0.2.1')
    counter.recordKeyClient(req, ADMIN)
    counter.recordKeyClient(req, ADMIN)
    counter.recordRejectedKey(req)
    assert.deepEqual(clientsOf(rows(), ADMIN), [client('192.0.2.1', 1, clock, clock)])
    assert.deepEqual(rows().rejected.clients, [])
    // A request is the object: the next one from the same address is counted.
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    assert.equal(clientsOf(rows(), ADMIN)[0].requests, 2)
    // And the other way round: one refused for its key is not a client of a key either.
    const refused = request('192.0.2.1')
    counter.recordRejectedKey(refused)
    counter.recordRejectedKey(refused)
    counter.recordKeyClient(refused, ADMIN)
    assert.deepEqual(rows().rejected.clients, [client('192.0.2.1', 1, clock, clock)])
    assert.equal(clientsOf(rows(), ADMIN)[0].requests, 2)
})

test('the first and the last time an address came are kept apart', () => {
    const first = clock
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    advance(5 * 60 * 1000)
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    assert.deepEqual(clientsOf(rows(), ADMIN), [client('192.0.2.1', 2, first, clock)])
})

test('the latest come first, and an address that comes again goes back to the top', () => {
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    advance(1000)
    counter.recordKeyClient(request('192.0.2.2'), ADMIN)
    advance(1000)
    counter.recordKeyClient(request('192.0.2.3'), ADMIN)
    assert.deepEqual(clientsOf(rows(), ADMIN).map(seen => seen.ip), ['192.0.2.3', '192.0.2.2', '192.0.2.1'])
    advance(1000)
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    assert.deepEqual(clientsOf(rows(), ADMIN).map(seen => seen.ip), ['192.0.2.1', '192.0.2.3', '192.0.2.2'])
})

test('the IPv4 client of a dual-stack socket is kept as IPv4, and an address in one writing only', () => {
    counter.recordKeyClient(request('::ffff:192.0.2.1'), ADMIN)
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    counter.recordKeyClient(request('::FFFF:192.0.2.1'), ADMIN)
    advance(1000)
    counter.recordKeyClient(request('2001:DB8::1'), ADMIN)
    counter.recordKeyClient(request('2001:db8::1'), ADMIN)
    // The latest first.
    assert.deepEqual(clientsOf(rows(), ADMIN).map(seen => [seen.ip, seen.requests, seen.lastSeen]), [
        ['2001:db8::1', 2, clock],
        ['192.0.2.1', 3, clock - 1000]
    ])
})

test('what is not an IP address is not kept', () => {
    for (const ip of [undefined, null, '', 'unknown', '192.0.2.256', '192.0.2.1:8080', '<script>']) {
        counter.recordKeyClient(request(ip), ADMIN)
        counter.recordRejectedKey(request(ip))
    }
    counter.recordKeyClient(undefined, ADMIN)
    counter.recordRejectedKey(undefined)
    const snapshot = rows()
    assert.deepEqual(clientsOf(snapshot, ADMIN), [])
    assert.deepEqual(snapshot.rejected.clients, [])
})

test('no key, and no empty key, is a client of anything', () => {
    for (const key of ['', undefined, null, 42]) {
        counter.recordKeyClient(request('192.0.2.1'), key)
    }
    counter.recordKeyClient(request('192.0.2.1'), 'kc-removed')
    assert.deepEqual(rows().keys.map(entry => entry.key), [ADMIN, REGULAR, 'kc-removed'])
    assert.deepEqual(clientsOf(rows(), ADMIN), [])
})

test(`no more than ${counter.MAX_CLIENTS_PER_KEY} addresses per key: the client seen longest ago makes room`, () => {
    const cap = counter.MAX_CLIENTS_PER_KEY
    assert.equal(cap, 200)
    const address = (index) => `10.0.${Math.floor(index / 256)}.${index % 256}`
    for (let index = 0; index < cap; index++) counter.recordKeyClient(request(address(index)), ADMIN)
    // The first that came is the last that was seen: it is not the one to go.
    advance(1000)
    counter.recordKeyClient(request(address(0)), ADMIN)
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    const clients = clientsOf(rows(), ADMIN)
    assert.equal(clients.length, cap)
    assert.equal(clients.some(seen => seen.ip === address(1)), false, 'the second that came went')
    assert.equal(clients.some(seen => seen.ip === '192.0.2.1'), true)
    assert.equal(clients.find(seen => seen.ip === address(0)).requests, 2)
    // Another key has a table of its own.
    assert.deepEqual(clientsOf(rows(), REGULAR), [])
})

test('an address not seen for more than a day is gone at the next touch of its table; at the day itself it is still there', () => {
    assert.equal(counter.STALE_AFTER_MS, 24 * 60 * 60 * 1000)
    const first = clock
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    counter.recordRejectedKey(request('192.0.2.2'))
    // The day itself: read or touched, it is the same row.
    advance(DAY)
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    assert.deepEqual(clientsOf(rows(), ADMIN), [client('192.0.2.1', 2, first, clock)])
    assert.deepEqual(rows().rejected.clients, [client('192.0.2.2', 1, first, first)])
    advance(1)
    // A day and a millisecond: gone at the next reading. A key of the list stays, with no one behind it.
    assert.deepEqual(rows().rejected.clients, [])
    assert.deepEqual(clientsOf(rows(), ADMIN), [client('192.0.2.1', 2, first, clock - 1)])
    advance(DAY + 1)
    assert.deepEqual(clientsOf(rows(), ADMIN), [])
})

test('seen again after more than a day, an address is a new row — though no one read the table in between', () => {
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    counter.recordRejectedKey(request('192.0.2.2'))
    advance(DAY + 1)
    // The first thing after the day is its own return: the old row does not come back with it.
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    counter.recordRejectedKey(request('192.0.2.2'))
    assert.deepEqual(clientsOf(rows(), ADMIN), [client('192.0.2.1', 1, clock, clock)])
    assert.deepEqual(rows().rejected.clients, [client('192.0.2.2', 1, clock, clock)])
})

test('the stale go before the room is looked for, and a table grows no further than its cap of the live', () => {
    const cap = counter.MAX_CLIENTS_PER_KEY
    for (let index = 0; index < cap; index++) counter.recordRejectedKey(request(`203.0.113.${index}`))
    advance(DAY + 1)
    // Every one of them is stale: the new address takes none of the live's room — there is no live.
    counter.recordRejectedKey(request('192.0.2.1'))
    assert.deepEqual(rows().rejected.clients, [client('192.0.2.1', 1, clock, clock)])
    // The live keep the room: a table of the live at its cap gives the new address the oldest of them.
    for (let index = 0; index < cap; index++) counter.recordKeyClient(request(`198.51.100.${index}`), REGULAR)
    advance(1000)
    counter.recordKeyClient(request(`198.51.100.0`), REGULAR)
    counter.recordKeyClient(request('192.0.2.2'), REGULAR)
    const clients = clientsOf(rows(), REGULAR)
    assert.equal(clients.length, cap)
    assert.equal(clients.some(seen => seen.ip === '198.51.100.1'), false)
    assert.equal(clients.some(seen => seen.ip === '192.0.2.2'), true)
})

test('requests with no known key are counted apart — the addresses and their numbers — and no key of theirs is kept', () => {
    counter.recordRejectedKey(request('192.0.2.5'))
    counter.recordRejectedKey(request('192.0.2.5'))
    counter.recordRejectedKey(request('192.0.2.6'))
    const snapshot = rows()
    assert.deepEqual(Object.keys(snapshot.rejected), ['clients'])
    assert.deepEqual(snapshot.rejected.clients, [client('192.0.2.5', 2, clock, clock), client('192.0.2.6', 1, clock, clock)])
    // The known keys have no client of theirs.
    assert.deepEqual(snapshot.keys.map(entry => entry.key), [ADMIN, REGULAR])
})

test('every key of the list is in the snapshot, used or not; a key gone from the list stays with its clients until a day passes', () => {
    // Configured in the order of the list, the administrator's first; neither has been used.
    assert.deepEqual(rows().keys, [
        { key: ADMIN, isAdmin: true, clients: [] },
        { key: REGULAR, isAdmin: false, clients: [] }
    ])
    counter.recordKeyClient(request('192.0.2.7'), 'kc-removed')
    counter.recordKeyClient(request('192.0.2.8'), REGULAR)
    assert.deepEqual(rows().keys.map(entry => [entry.key, entry.isAdmin, entry.clients.length]), [
        [ADMIN, true, 0], [REGULAR, false, 1], ['kc-removed', false, 1]
    ])
    advance(DAY + 1)
    assert.deepEqual(rows().keys.map(entry => entry.key), [ADMIN, REGULAR])
    // Nothing of the gone key is kept any more: it is forgotten once its last client is.
    counter.recordKeyClient(request('192.0.2.9'), 'kc-removed')
    assert.equal(clientsOf(rows(), 'kc-removed')[0].requests, 1)
})

test('the list is taken as it comes: twice is once, and what is not a key is skipped', () => {
    assert.deepEqual(counter.keyClientsSnapshot({ keys: [REGULAR, REGULAR, ADMIN, '', null, 7], adminKey: ADMIN }).keys, [
        { key: REGULAR, isAdmin: false, clients: [] },
        { key: ADMIN, isAdmin: true, clients: [] }
    ])
    assert.deepEqual(counter.keyClientsSnapshot().keys, [])
})

test('the snapshot is a copy: what is done to it does not reach the tables', () => {
    counter.recordKeyClient(request('192.0.2.1'), ADMIN)
    counter.recordRejectedKey(request('192.0.2.2'))
    const snapshot = rows()
    snapshot.keys[0].clients[0].requests = 999
    snapshot.keys[0].clients.push({ ip: '0.0.0.0' })
    snapshot.keys.push({ key: 'invented' })
    snapshot.rejected.clients.length = 0
    assert.deepEqual(clientsOf(rows(), ADMIN), [client('192.0.2.1', 1, clock, clock)])
    assert.equal(rows().rejected.clients.length, 1)
})

// The server: what src/server.js mounts around the key — the limiter of the heavy endpoints with its check of the
// key, a route that checks it once more as the routes of chat.js do, and the two routers the count is read through.
let server
let baseUrl

test.before(async () => {
    const app = express()
    // One proxy step trusted, as src/server.js sets it (said by a test below).
    app.set('trust proxy', 1)
    registerHeavyEndpointLimit(app)
    app.use(express.json())
    app.post('/v1/chat/completions', apiKeyVerify, (req, res) => res.json({ ok: true }))
    app.use(verifyRouter)
    app.use('/api', settingsRouter)

    server = await new Promise((resolve) => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
    })
    baseUrl = `http://127.0.0.1:${server.address().port}`
})

test.after(async () => {
    if (!server) return
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
})

const send = (route, { method = 'GET', key, headers = {}, body } = {}) => fetch(`${baseUrl}${route}`, {
    method,
    signal: AbortSignal.timeout(5000),
    headers: {
        ...(key === undefined ? {} : { Authorization: `Bearer ${key}` }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body)
})

test('src/server.js trusts one proxy step, set before the first route is mounted', () => {
    const source = fs.readFileSync(require.resolve('../src/server.js'), 'utf8')
    assert.equal(source.split("app.set('trust proxy', 1)").length - 1, 1)
    const setting = source.indexOf("app.set('trust proxy', 1)")
    assert.ok(setting !== -1)
    assert.ok(setting < source.indexOf('registerHeavyEndpointLimit(app)'), 'before the limiter, the first reader of the key')
    assert.ok(setting < source.indexOf('app.use(modelsRouter)'))
})

test('GET /api/keyClients answers the administrator with the form of the page', async () => {
    const response = await send('/api/keyClients', { key: ADMIN })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /application\/json/)
    // The request that asks is itself a request of the administrator's key.
    assert.deepEqual(await response.json(), {
        since: clock,
        keys: [
            { key: ADMIN, isAdmin: true, clients: [client('127.0.0.1', 1, clock, clock)] },
            { key: REGULAR, isAdmin: false, clients: [] }
        ],
        rejected: { clients: [] }
    })
    // The next time it asks, the same address is counted again.
    advance(1000)
    assert.deepEqual(clientsOf(await (await send('/api/keyClients', { key: ADMIN })).json(), ADMIN), [
        client('127.0.0.1', 2, clock - 1000, clock)
    ])
})

test('without X-Forwarded-For the client is the address of the socket', async () => {
    assert.equal((await send('/v1/chat/completions', { method: 'POST', key: REGULAR, body: {} })).status, 200)
    assert.deepEqual(clientsOf(await (await send('/api/keyClients', { key: ADMIN })).json(), REGULAR), [
        client('127.0.0.1', 1, clock, clock)
    ])
})

test('with X-Forwarded-For the client is its last entry: the one the proxy step trusted wrote', async () => {
    const forwarded = { 'X-Forwarded-For': '203.0.113.9, 198.51.100.7' }
    await send('/v1/chat/completions', { method: 'POST', key: REGULAR, headers: forwarded, body: {} })
    advance(1000)
    await send('/v1/chat/completions', { method: 'POST', key: REGULAR, headers: { 'X-Forwarded-For': ' 198.51.100.7 , 203.0.113.9' }, body: {} })
    assert.deepEqual(clientsOf(await (await send('/api/keyClients', { key: ADMIN })).json(), REGULAR), [
        client('203.0.113.9', 1, clock, clock),
        client('198.51.100.7', 1, clock - 1000, clock - 1000)
    ])
    // An entry that is not an address names no client.
    const before = clientsOf(await (await send('/api/keyClients', { key: ADMIN })).json(), REGULAR).length
    await send('/v1/chat/completions', { method: 'POST', key: REGULAR, headers: { 'X-Forwarded-For': 'unknown' }, body: {} })
    assert.equal(clientsOf(await (await send('/api/keyClients', { key: ADMIN })).json(), REGULAR).length, before)
})

test('a heavy endpoint checks the key twice — the limiter and the route — and one request is one count', async () => {
    const response = await send('/v1/chat/completions', { method: 'POST', key: REGULAR, headers: { 'X-Forwarded-For': '198.51.100.7' }, body: { model: 'qwen' } })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
    assert.deepEqual(clientsOf(await (await send('/api/keyClients', { key: ADMIN })).json(), REGULAR), [
        client('198.51.100.7', 1, clock, clock)
    ])
})

test('a request with a wrong key, or with none, is 401 and is counted among the rejected', async () => {
    const wrong = await send('/v1/chat/completions', { method: 'POST', key: 'kc-stale', body: {} })
    assert.equal(wrong.status, 401)
    assert.deepEqual(await wrong.json(), { error: 'Unauthorized' })
    const none = await send('/v1/chat/completions', { method: 'POST', headers: { 'X-Forwarded-For': '192.0.2.44' }, body: {} })
    assert.equal(none.status, 401)
    const snapshot = await (await send('/api/keyClients', { key: ADMIN })).json()
    assert.deepEqual(snapshot.rejected.clients, [client('127.0.0.1', 1, clock, clock), client('192.0.2.44', 1, clock, clock)])
    // The wrong key is nowhere in the answer.
    assert.equal(JSON.stringify(snapshot).includes('kc-stale'), false)
})

test('POST /verify counts like the API: a wrong key among the rejected, a valid one under its key', async () => {
    const stale = await send('/verify', { method: 'POST', body: { apiKey: 'kc-stale' } })
    assert.equal(stale.status, 401)
    const valid = await send('/verify', { method: 'POST', body: { apiKey: REGULAR } })
    assert.equal(valid.status, 200)
    assert.deepEqual(await valid.json(), { status: 200, message: 'success', isAdmin: false })
    const snapshot = await (await send('/api/keyClients', { key: ADMIN })).json()
    assert.deepEqual(snapshot.rejected.clients, [client('127.0.0.1', 1, clock, clock)])
    assert.deepEqual(clientsOf(snapshot, REGULAR), [client('127.0.0.1', 1, clock, clock)])
})

test('GET /api/keyClients refuses a regular key with 403: it is a client of its own key, not of the rejected', async () => {
    const byHeader = await send('/api/keyClients', { key: REGULAR })
    assert.equal(byHeader.status, 403)
    assert.deepEqual(await byHeader.json(), { error: 'Admin access required' })
    // x-api-key is a key too, as the Anthropic clients send it.
    advance(1000)
    const byXApiKey = await send('/api/keyClients', { headers: { 'x-api-key': REGULAR, 'X-Forwarded-For': '198.51.100.7' } })
    assert.equal(byXApiKey.status, 403)
    const wrong = await send('/api/keyClients', { key: 'kc-stale' })
    assert.equal(wrong.status, 403)
    assert.equal((await send('/api/keyClients')).status, 403)
    const snapshot = await (await send('/api/keyClients', { key: ADMIN })).json()
    // The latest first.
    assert.deepEqual(clientsOf(snapshot, REGULAR), [
        client('198.51.100.7', 1, clock, clock),
        client('127.0.0.1', 1, clock - 1000, clock - 1000)
    ])
    // Two refused: the wrong key and no key.
    assert.deepEqual(snapshot.rejected.clients, [client('127.0.0.1', 2, clock, clock)])
})
