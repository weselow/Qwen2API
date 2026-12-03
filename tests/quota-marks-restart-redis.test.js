// The quota marks "account + model" in the Redis record of an account (Qwen2API-lgm, 2026-12-02). The file
// mode, the rotator and the live case are tests/quota-marks-restart.test.js; here: what the hash of an
// account holds of its marks, and that a start brings it back from there too.
//
// ioredis is stubbed at module level (the pattern of account-deletion-redis.test.js): the hashes live in a
// Map, as the strings the real client would see — `quotaCooldowns` as JSON, like `stats`.
process.env.DATA_SAVE_MODE = 'redis'
process.env.REDIS_URL = 'redis://127.0.0.1:6379'
process.env.API_KEY = 'quota-marks-redis-test-key'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = 'false'

const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const { EventEmitter } = require('node:events')

const store = new Map()
class FakeRedis extends EventEmitter {
  constructor() { super(); this.status = 'wait' }
  async connect() { this.status = 'ready'; this.emit('ready') }
  async ping() { return 'PONG' }
  async hset(key, payload) { store.set(key, { ...store.get(key), ...payload }); return 1 }
  async hgetall(key) { return { ...(store.get(key) || {}) } }
  async del(key) { return Number(store.delete(key)) }
  // As getAllAccounts uses SCAN: the whole keyspace in one round, those the pattern names (a `head*tail`).
  async scan(_cursor, _match, pattern) {
    const [head, tail] = pattern.split('*')
    return ['0', [...store.keys()].filter(key => key.startsWith(head) && key.endsWith(tail))]
  }
  pipeline() {
    const keys = []
    return {
      hgetall(key) { keys.push(key); return this },
      async exec() { return keys.map(key => [null, { ...(store.get(key) || {}) }]) }
    }
  }
  disconnect() { this.status = 'end'; this.emit('end') }
}
const redisPath = require.resolve('ioredis')
const stub = new Module(redisPath)
stub.filename = redisPath
stub.loaded = true
stub.exports = FakeRedis
require.cache[redisPath] = stub

const DataPersistence = require('../src/utils/data-persistence')
const AccountRotator = require('../src/utils/account-rotator')
const redis = require('../src/utils/redis')
const accountManager = require('../src/utils/account')
const { logger } = require('../src/utils/logger')

const MAX = 'qwen3.8-max'
const PLUS = 'qwen3.7-plus'
const HOUR = 60 * 60
const jwt = (exp, name) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp, sub: name })).toString('base64url')}.signature`
const EMAIL = 'one@example.invalid'
const KEY = `user:${EMAIL}`
const mark = (model, cooldownEndsAt) => ({ model, cooldownEndsAt })

test.before(async () => { await accountManager._initPromise; accountManager.destroy() })
test.after(async () => { accountManager.destroy(); await redis.cleanup() })

test('setAccount keeps quotaCooldowns as JSON, as stats; getAllAccounts gives it back parsed; not sent, the stored field stays', async () => {
  const persistence = new DataPersistence()
  store.set(KEY, { email: EMAIL, password: 'synthetic', token: 'first' })
  assert.equal(await persistence.saveAccount(EMAIL, { quotaCooldowns: [mark(MAX, 1767229200000), mark('*', 1767232800000)] }), true)
  assert.equal(store.get(KEY).quotaCooldowns, JSON.stringify([mark(MAX, 1767229200000), mark('*', 1767232800000)]), 'a JSON string in the hash')
  assert.equal(store.get(KEY).token, 'first', 'a partial save is a partial save')
  assert.equal(store.get(KEY).password, 'synthetic')
  let [account] = await persistence.loadAccounts()
  assert.deepEqual(account.quotaCooldowns, [mark(MAX, 1767229200000), mark('*', 1767232800000)])
  // No marks: the empty list, said as it is.
  assert.equal(await persistence.saveAccount(EMAIL, { quotaCooldowns: [] }), true)
  ;[account] = await persistence.loadAccounts()
  assert.deepEqual(account.quotaCooldowns, [])
  // A save that says nothing of the marks — a token refresh — leaves what the hash holds.
  assert.equal(await persistence.saveAccount(EMAIL, { quotaCooldowns: [mark(PLUS, 1767229200000)] }), true)
  assert.equal(await persistence.saveAccount(EMAIL, { token: 'rotated', expires: 1767229200 }), true)
  ;[account] = await persistence.loadAccounts()
  assert.equal(account.token, 'rotated')
  assert.deepEqual(account.quotaCooldowns, [mark(PLUS, 1767229200000)])
})

test('a quotaCooldowns that is no JSON is dropped with a line — the rest of the record is loaded; JSON of another form is passed on, for the rotator to skip', async () => {
  const persistence = new DataPersistence()
  store.set(`user:${EMAIL}`, { token: 'keep', quotaCooldowns: '{not json' })
  const lines = []
  const originalWarn = logger.warn
  logger.warn = message => { lines.push(String(message)) }
  try {
    const [account] = await persistence.loadAccounts()
    assert.equal(account.token, 'keep')
    assert.equal(account.quotaCooldowns, undefined)
    assert.equal(lines.filter(line => line.includes(`${KEY} quotaCooldowns JSON 解析失败`)).length, 1, lines.join('\n'))
  } finally {
    logger.warn = originalWarn
  }
  // Parsed, and no list: the rotator's restore skips it whole (tests/quota-marks-restart.test.js).
  store.set(`user:${EMAIL}`, { token: 'keep', quotaCooldowns: JSON.stringify({ 'qwen3.8-max': 1767229200000 }) })
  const [account] = await persistence.loadAccounts()
  assert.deepEqual(account.quotaCooldowns, { 'qwen3.8-max': 1767229200000 })
  assert.deepEqual(new AccountRotator().restoreQuotaMarks(EMAIL, account.quotaCooldowns), { restored: [], ended: 0, skipped: 1 })
  store.delete(`user:${EMAIL}`)
})

test('the manager storing in Redis: a mark set is in the hash at once, a start brings it back, the daily batch keeps it', async () => {
  const persistence = new DataPersistence()
  const token = jwt(Math.floor(Date.now() / 1000) + HOUR, 'one')
  store.set(KEY, { email: EMAIL, password: 'synthetic', token })
  const original = { persistence: accountManager.dataPersistence, accounts: accountManager.accountTokens, timer: accountManager._setupDailyResetTimer }
  accountManager.dataPersistence = persistence
  accountManager._setupDailyResetTimer = () => {}
  // A restart of the app: the rotator's memory gone, the accounts loaded from the hashes as they are.
  const restart = async () => { accountManager.accountRotator = accountManager._newRotator(); await accountManager.loadAccountTokens() }
  // Ends when the write of the mark has landed: a write of the account asked for after it stands behind it
  // in the account's own queue, one queue in order (data-persistence.js).
  const written = () => persistence.saveAccount(EMAIL, { token })
  const inHash = () => JSON.parse(store.get(KEY).quotaCooldowns)
  try {
    await restart()
    assert.deepEqual(accountManager.getAllAccountKeys().map(account => account.email), [EMAIL])
    assert.equal(store.get(KEY).quotaCooldowns, undefined, 'no mark, no field')

    accountManager.recordAccountQuotaExhausted(EMAIL, 3600, MAX)
    await written()
    assert.deepEqual(inHash().map(mark => mark.model), [MAX], 'on the hash before the app stops')
    accountManager.recordAccountQuotaExhausted(EMAIL, 600, PLUS)
    await written()
    assert.deepEqual(inHash().map(mark => mark.model), [MAX, PLUS])

    await restart()
    assert.equal(accountManager.getAccount([], MAX), null, 'out of the model from the first request after the start')
    const wait = accountManager.quotaWaitMsFor(MAX)
    assert.ok(wait > 3590 * 1000 && wait <= HOUR * 1000, `the wait of the mark the hash names: ${wait} ms`)
    assert.equal(accountManager.getAccount([], 'a-third-model')?.email, EMAIL)
    assert.deepEqual(accountManager.accountRotator.quotaCooldownsOf(EMAIL), inHash(), 'what came back is what the hash says, to the millisecond')

    // 00:00: the batch replaces each hash's fields with the snapshot's — the marks among them.
    await accountManager._resetDailyCounters()
    assert.deepEqual(inHash().map(mark => mark.model), [MAX, PLUS], 'still in the hash after the batch')
    assert.ok(store.get(KEY).stats, 'the batch is the batch')
  } finally {
    accountManager.dataPersistence = original.persistence
    accountManager.accountTokens = original.accounts
    accountManager._setupDailyResetTimer = original.timer
    store.delete(KEY)
  }
})
