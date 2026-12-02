// The quota marks "account + model" survive a restart of the app (Qwen2API-lgm, 2026-12-02).
//
// Caught live on prod, 02.12.2026 00:19:31 UTC (the session of Qwen2API-mlz): by 23:58 the evening before all
// 16 accounts carried a mark for qwen3.8-max, ending 00:05–00:45 UTC. After the restart /api/accountStats
// showed 16 active and 0 marks: the rotator kept its marks in memory alone, and no record of them was ever
// written. At 00:30:37 the first request of the model met the notice again — on poc***, 18 s later on che***,
// both marked anew until 01:30 —; the third account answered, and the client had waited 2.5 minutes for two
// switches. The same after the restart of 02.12 07:22 UTC (Qwen2API-93v): one mark in force before, 0 after.
//
// From here:
//
//   the record          `quotaCooldowns` of an account's record — [{ model, cooldownEndsAt }], the form
//                       /api/accountStats gives —, written as a mark changes and read at a load
//   the rotator         quotaCooldownsOf — the marks in the form of the record; restoreQuotaMarks — what a
//                       record kept goes back: what is over is not brought back, what is no mark is skipped;
//                       onQuotaMarksChange — the word of a change, to whoever writes the record
//   the manager         loadAccountTokens restores; recordAccountQuotaExhausted writes, unwaited; the daily
//                       batch keeps the marks on the records; DATA_SAVE_MODE=none writes nothing
//   the live case       sixteen accounts, the notice on each, a restart, and the first request
//
// A restart here is what a restart is to the manager: the rotator's memory gone — a new rotator, bound as the
// constructor binds it — and the accounts loaded from the records as they are on disk. The records are in a
// temporary directory. Offline: the accounts are the manager's own, nothing reaches qwen.ai.
const test = require('node:test')
const { describe, it, before, after } = test
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const Module = require('node:module')
const axios = require('axios')

process.env.API_KEY = 'quota-marks-restart-test-key'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = 'false'
process.env.PROXY_URL = ''
process.env.CHAT_RETRY_COUNT = '0'
process.env.CHAT_RETRY_BACKOFF_MS = '0'
process.env.COMPLETIONS_TRANSPORT = 'axios'

// qwen's catalog as the tests of the model map stub it; the stub goes into the require cache first.
const UPSTREAM = [
  { id: 'qwen3.8-max', info: { meta: { chat_type: ['t2t', 'search'], think_skip: { enable: true } } } },
  { id: 'qwen3.7-plus', info: { meta: { chat_type: ['t2t', 'search'], think_skip: { enable: true } } } }
]
const modelsMapPath = require.resolve('../src/models/models-map.js')
const modelsMapStub = new Module(modelsMapPath)
modelsMapStub.filename = modelsMapPath
modelsMapStub.loaded = true
modelsMapStub.exports = { getLatestModels: async () => UPSTREAM }
require.cache[modelsMapPath] = modelsMapStub

const config = require('../src/config/index.js')
const DataPersistence = require('../src/utils/data-persistence')
const accountManager = require('../src/utils/account')
const AccountRotator = require('../src/utils/account-rotator')
// The real request module: the account of each request is the rotator's own choice, as after a real restart.
const { resetChatChallengeBreaker } = require('../src/utils/upstream-error')
const { handleChatCompletion } = require('../src/controllers/chat')
const { logger } = require('../src/utils/logger')
const router = require('../src/routes/accounts')
const statsHandler = router.stack.find(layer => layer.route?.path === '/accountStats').route.stack.at(-1).handle

const MAX = 'qwen3.8-max'
const PLUS = 'qwen3.7-plus'
const NOTICE = "You've reached today's Qwen3.8-Max limit. Upgrade your membership or switch to another model above to continue."
const MESSAGES = [{ role: 'user', content: 'Reply with the single word: pong' }]
const HOUR = 60 * 60

// --- records, responses, frames ---------------------------------------------------------

/** A token of the account's own: the claim tells the accounts apart, as the stub of qwen reads the bearer. */
const jwt = (exp, name) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp, sub: name })).toString('base64url')}.signature`
/** An account as a record keeps it: a token an hour from expiring. */
const record = (name, extra = {}) => ({
  email: `${name}@example.invalid`, password: 'synthetic', token: jwt(Math.floor(Date.now() / 1000) + HOUR, name), ...extra
})
const emailOf = name => `${name}@example.invalid`

const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
const answerFrame = content => frame({ choices: [{ delta: { phase: 'answer', content, status: null }, finish_reason: null }] })
const stopFrame = () => frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
const done = 'data: [DONE]\n\n'
/** The notice as a stream, then the end of the answer. */
const notice = () => [answerFrame(NOTICE), stopFrame(), done]
const answer = content => [answerFrame(content), stopFrame(), done]

function streamOf(chunks) {
  async function* gen() { for (const chunk of chunks) yield Buffer.from(chunk) }
  const stream = gen()
  stream.on = () => stream
  return stream
}

const jsonRes = () => ({
  statusCode: 200, body: null, headers: {}, headersSent: false, writableEnded: false,
  set(h, v) { if (typeof h === 'string') this.headers[h] = v; else Object.assign(this.headers, h); return this },
  status(code) { this.statusCode = code; return this },
  json(payload) { this.body = payload; this.headersSent = true; this.writableEnded = true; return this }
})
/** What a whole answer said on the OpenAI road. */
const answeredText = res => res.body?.choices?.[0]?.message?.content

/** Waits until the moment `ends` is past, and a breath more. */
const untilAfter = ends => new Promise(resolve => setTimeout(resolve, Math.max(0, ends - Date.now()) + 20))
/** Lets what was not waited for run: the catch of a write that failed. */
const tick = () => new Promise(resolve => setImmediate(resolve))

// --- the manager, with its records in a temporary directory -------------------------------

before(async () => { await accountManager._initPromise; accountManager.destroy() })
after(() => { accountManager.destroy() })

/**
 * Runs `fn` with the app storing in a file: data.json of a temporary directory holds `records`, the manager
 * loads from it, and the manager's own is put back after.
 */
const withFile = async (records, fn) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-quota-marks-'))
  const persistence = new DataPersistence()
  persistence.dataFilePath = path.join(dir, 'data.json')
  persistence.backupFilePath = `${persistence.dataFilePath}.bak`
  const original = {
    mode: config.dataSaveMode, persistence: accountManager.dataPersistence, accounts: accountManager.accountTokens,
    rotator: accountManager.accountRotator, timer: accountManager._setupDailyResetTimer
  }
  await fs.writeFile(persistence.dataFilePath, JSON.stringify({ accounts: records }))
  config.dataSaveMode = 'file'
  accountManager.dataPersistence = persistence
  // The daily timer of the load would keep the process up to midnight: not this suite's business.
  accountManager._setupDailyResetTimer = () => {}
  const read = async () => JSON.parse(await fs.readFile(persistence.dataFilePath, 'utf8'))
  /** A restart of the app: the rotator's memory gone, the accounts loaded from the records as they are. */
  const restart = async () => {
    accountManager.accountRotator = accountManager._newRotator()
    await accountManager.loadAccountTokens()
    resetChatChallengeBreaker()
  }
  /**
   * Ends when the writes of the marks of these accounts have landed. Whoever sets a mark does not wait for
   * its write (account.js#_writeQuotaMarks); a write of the account asked for after it stands behind it in
   * the account's own queue, one queue in order (data-persistence.js), and ends after it.
   */
  const written = async (...emails) => { for (const email of emails) await persistence.saveAccount(email, {}) }
  /** What /api/accountStats answers now. */
  const readStats = async () => {
    const res = jsonRes()
    await statsHandler({}, res)
    assert.equal(res.statusCode, 200)
    return res.body
  }
  try {
    await fn({ persistence, read, restart, written, readStats })
  } finally {
    for (const timer of persistence._statsPersistTimers.values()) clearTimeout(timer)
    config.dataSaveMode = original.mode
    accountManager.dataPersistence = original.persistence
    accountManager.accountTokens = original.accounts
    accountManager._setupDailyResetTimer = original.timer
    accountManager.accountRotator = original.rotator
    accountManager.accountRotator.setAccounts(original.accounts)
    assert.equal(path.dirname(dir), os.tmpdir())
    // A body that failed may leave writes of marks still queued: they land in a few retries, and the body's
    // own failure is what the test says — not a directory that was not empty yet.
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
  }
}

/**
 * qwen's two calls as the real request module makes them, answered from the test: chats/new always, and
 * completions by `answer` — given the account it was made on. Records what it was asked.
 */
const stubbingQwen = (accounts, answerFrames) => {
  const byToken = Object.fromEntries(accounts.map(account => [account.token, account.email]))
  const calls = { chatsNew: 0, completions: [] }
  const originalPost = axios.post
  axios.post = async (url, _payload, requestConfig) => {
    if (String(url).endsWith('/chats/new')) {
      calls.chatsNew += 1
      return { status: 200, headers: {}, data: { success: true, data: { id: `chat-${calls.chatsNew}` } } }
    }
    const bearer = String(requestConfig.headers.Authorization || requestConfig.headers.authorization || '')
    const email = byToken[bearer.replace(/^Bearer /, '')]
    calls.completions.push(email)
    return { status: 200, headers: { 'content-type': 'text/event-stream' }, data: streamOf(answerFrames(email, calls.completions.length)) }
  }
  return { calls, restore: () => { axios.post = originalPost } }
}

/** The OpenAI road, as its controller is asked once the middleware is through. */
const askOpenAI = (res, { model = MAX } = {}) => handleChatCompletion({
  body: { model, max_tokens: 64, stream: false, messages: MESSAGES },
  enable_thinking: false, enable_web_search: false,
  has_tools: false, allowed_tool_names: [], tool_choice: undefined,
  tool_schemas: null, tool_history_calls: [], upload_account: null
}, res)

/** Runs `fn` with the logger collected — level, tag, message — and gives back the collector. */
const withLogs = async fn => {
  const taken = { warn: logger.warn, info: logger.info, error: logger.error }
  const lines = []
  for (const level of ['warn', 'info', 'error']) {
    logger[level] = (message, tag = '') => { lines.push(`${level} ${tag} ${String(message)}`) }
  }
  try {
    await fn()
    return () => lines
  } finally {
    Object.assign(logger, taken)
  }
}
const byEmail = (body, email) => body.accounts.find(account => account.email === email)

// ===================================================================================
describe('the rotator: restoreQuotaMarks — what a record kept comes back, and what does not', () => {
  const accounts = ['a', 'b', 'c'].map(name => ({ email: `${name}@x.io`, token: `t-${name}` }))
  const A = 'a@x.io'
  const fresh = () => {
    const rotator = new AccountRotator()
    rotator.setAccounts(accounts)
    return rotator
  }
  /** The models an account is marked for, as the rotator keeps them. */
  const modelsMarked = (rotator, email) => [...(rotator.quotaCooldownUntil.get(email)?.keys() || [])]
  const at = ms => Date.now() + ms

  it('a live mark comes back as it was: out of that model until the time the RECORD names, and of nothing else', () => {
    const rotator = fresh()
    const until = at(5 * 60 * 1000)
    assert.deepEqual(rotator.restoreQuotaMarks(A, [{ model: MAX, cooldownEndsAt: until }]), { restored: [{ model: MAX, cooldownEndsAt: until }], ended: 0, skipped: 0 })
    // For the model: nobody but the other two — no fallback to the marked one.
    for (let count = 0; count < 4; count++) assert.notEqual(rotator.getNextAccount([], MAX).email, A)
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], MAX), null)
    // Its other model still serves; a caller that names no model is served by it too.
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], PLUS).email, A)
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], 'a-third-model').email, A)
    // The end is the record's — five minutes —, not an hour from now.
    assert.equal(rotator.getStats().usageStats[A].quotaCooldownEndsAt, until)
    assert.deepEqual(rotator.getStats().usageStats[A].quotaCooldowns, [{ model: MAX, cooldownEndsAt: until }])
  })

  it('the mark that came back is a live one: told by the panel’s fields, counted by quotaWaitMs, and ending by its time', async () => {
    const rotator = fresh()
    const until = at(400), later = at(HOUR * 1000)
    rotator.restoreQuotaMarks(A, [{ model: MAX, cooldownEndsAt: until }, { model: PLUS, cooldownEndsAt: later }])
    // The other two out of the model too, by their records — longer: the first end is the one that ends.
    rotator.restoreQuotaMarks('b@x.io', [{ model: MAX, cooldownEndsAt: at(10 * 60 * 1000) }])
    rotator.restoreQuotaMarks('c@x.io', [{ model: MAX, cooldownEndsAt: at(20 * 60 * 1000) }])
    const record = rotator.getStats().usageStats[A]
    assert.equal(record.quotaCooldownEndsAt, later, 'the latest of the marks that came back')
    assert.equal(record.available, false, 'told without a model: careful, as for any mark')
    assert.equal(rotator.getStats().inCooldown, 3)
    const asked = Date.now()
    const wait = rotator.quotaWaitMs(MAX)
    assert.ok(wait > 0 && wait <= until - asked && wait >= until - Date.now(), `the soonest of the ends, less what has passed: ${wait} ms`)
    assert.equal(rotator.quotaWaitMs(PLUS), null, 'b and c serve the other model')
    await untilAfter(until)
    // One of the two ended, as a live one does: the account is back for that model and for nothing else.
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], MAX).email, A)
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], PLUS), null)
    assert.deepEqual(modelsMarked(rotator, A), [PLUS])
    // With the account back in the model, the quota keeps nobody out: there is no wait to give.
    assert.equal(rotator.quotaWaitMs(MAX), null)
  })

  it('a mark whose end is past is not brought back: the account is taken at once, and nothing is left of it', () => {
    const rotator = fresh()
    const count = rotator.restoreQuotaMarks(A, [{ model: MAX, cooldownEndsAt: Date.now() - 1 }])
    assert.deepEqual(count, { restored: [], ended: 1, skipped: 0 })
    assert.equal(rotator.quotaCooldownUntil.has(A), false, 'not carried into memory')
    assert.deepEqual(rotator.quotaCooldownsOf(A), [])
    assert.equal(rotator.getNextAccount([], MAX).email, A, 'taken first: the least recently used, with no mark against it')
    assert.equal(rotator.quotaWaitMs(MAX), null, 'the quota keeps nobody out')
  })

  it('a whole-account mark — "*" — comes back as the whole account; the model is taken trimmed and lower case', () => {
    const rotator = fresh()
    rotator.restoreQuotaMarks(A, [{ model: '*', cooldownEndsAt: at(HOUR * 1000) }])
    rotator.restoreQuotaMarks('b@x.io', [{ model: ' Qwen3.8-MAX ', cooldownEndsAt: at(HOUR * 1000) }])
    // For the model both are out — the first whole, the second by its mark: no fallback to either.
    assert.equal(rotator.getNextAccount(['c@x.io'], MAX), null)
    // The second account's mark is for one model: its other model still serves.
    assert.equal(rotator.getNextAccount(['c@x.io'], PLUS).email, 'b@x.io')
    // Asked without a model, only the whole-account mark keeps an account out — as for a live one.
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io']), null)
    assert.ok(rotator.getNextAccount(['a@x.io', 'c@x.io']))
    assert.deepEqual(modelsMarked(rotator, A), [AccountRotator.ALL_MODELS])
    assert.deepEqual(modelsMarked(rotator, 'b@x.io'), [MAX], 'one key with the mark a controller writes')
  })

  it('what is no mark of the form is skipped one by one — and the rest still comes back', () => {
    const rotator = fresh()
    const live = at(HOUR * 1000)
    const count = rotator.restoreQuotaMarks(A, [
      null, 5, 'x', undefined, [], true,
      { model: '', cooldownEndsAt: live },            // no model: not read as the whole account
      { model: '   ', cooldownEndsAt: live },
      { model: MAX },                                 // no end
      { cooldownEndsAt: live },                       // no model at all
      { model: MAX, cooldownEndsAt: NaN },
      { model: MAX, cooldownEndsAt: Infinity },
      { model: MAX, cooldownEndsAt: String(live) },   // a number as text is another form
      { model: MAX, cooldownEndsAt: null },
      { model: 42, cooldownEndsAt: live },
      { model: PLUS, cooldownEndsAt: Date.now() - 1 }, // over: not skipped — ended
      { model: MAX, cooldownEndsAt: live }
    ])
    assert.deepEqual(count, { restored: [{ model: MAX, cooldownEndsAt: live }], ended: 1, skipped: 15 })
    assert.deepEqual(rotator.quotaCooldownsOf(A), [{ model: MAX, cooldownEndsAt: live }])
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], PLUS).email, A, 'a blank model marked nobody: not the whole account')
    assert.ok(rotator.getNextAccount(['b@x.io', 'c@x.io']), 'and for a caller that names no model')
  })

  it('a list that is no list is skipped whole; no field at all, or null, is no marks — and nothing skipped', () => {
    const rotator = fresh()
    for (const notAList of [{ 'qwen3.8-max': at(HOUR * 1000) }, 'qwen3.8-max', 42, true]) {
      assert.deepEqual(rotator.restoreQuotaMarks(A, notAList), { restored: [], ended: 0, skipped: 1 }, String(notAList))
    }
    for (const none of [undefined, null]) {
      assert.deepEqual(rotator.restoreQuotaMarks(A, none), { restored: [], ended: 0, skipped: 0 })
    }
    assert.deepEqual(rotator.restoreQuotaMarks(A, []), { restored: [], ended: 0, skipped: 0 })
    assert.equal(rotator.quotaCooldownUntil.size, 0)
    assert.equal(rotator.getNextAccount([], MAX).email, A)
    // No account named: nothing is kept for nobody.
    assert.deepEqual(rotator.restoreQuotaMarks('', [{ model: MAX, cooldownEndsAt: at(HOUR * 1000) }]), { restored: [], ended: 0, skipped: 0 })
    assert.equal(rotator.quotaCooldownUntil.size, 0)
  })

  it('two entries of one model: the last one stands — and is the one told of; marks the rotator already has of other models stay', () => {
    const rotator = fresh()
    const first = at(10 * 60 * 1000), last = at(HOUR * 1000), own = at(20 * 60 * 1000)
    const outcome = rotator.restoreQuotaMarks(A, [{ model: MAX, cooldownEndsAt: first }, { model: 'Qwen3.8-Max', cooldownEndsAt: last }])
    assert.deepEqual(outcome, { restored: [{ model: MAX, cooldownEndsAt: last }], ended: 0, skipped: 0 }, 'what came back, one a model, in the form of the record')
    assert.deepEqual(rotator.quotaCooldownsOf(A), [{ model: MAX, cooldownEndsAt: last }])
    rotator.recordQuotaExhausted(A, 1800, PLUS)
    const live = rotator.quotaCooldownsOf(A)
    assert.deepEqual(live.map(mark => mark.model), [MAX, PLUS])
    // The record has its word for the model it names; a mark the rotator has of another model is not its to end.
    rotator.restoreQuotaMarks(A, [{ model: MAX, cooldownEndsAt: own }])
    assert.deepEqual(rotator.quotaCooldownsOf(A), [{ model: MAX, cooldownEndsAt: own }, live[1]])
  })

  it('a restore tells nobody: the record is where the marks came from, and nothing changed in force', () => {
    const rotator = fresh()
    const told = []
    rotator.onQuotaMarksChange = email => told.push(email)
    rotator.restoreQuotaMarks(A, [{ model: MAX, cooldownEndsAt: at(HOUR * 1000) }, { model: PLUS, cooldownEndsAt: Date.now() - 1 }, 'junk'])
    rotator.quotaCooldownsOf(A)
    assert.deepEqual(told, [])
  })
})

// ===================================================================================
describe('the rotator: onQuotaMarksChange and quotaCooldownsOf — the word of a change, the marks as the record keeps them', () => {
  const accounts = ['a', 'b', 'c'].map(name => ({ email: `${name}@x.io`, token: `t-${name}` }))
  const fresh = () => {
    const rotator = new AccountRotator()
    rotator.setAccounts(accounts)
    return rotator
  }

  it('told as a mark is set, with the account — and quotaCooldownsOf gives the marks in the form of the record', () => {
    const rotator = fresh()
    const told = []
    rotator.onQuotaMarksChange = email => told.push([email, rotator.quotaCooldownsOf(email)])
    assert.deepEqual(rotator.quotaCooldownsOf('a@x.io'), [], 'no mark: an empty list, as /api/accountStats tells it')
    const before = Date.now()
    rotator.recordQuotaExhausted('a@x.io', 600, MAX)
    rotator.recordQuotaExhausted('b@x.io', null, PLUS)
    rotator.recordQuotaExhausted('a@x.io', 3600, PLUS)
    rotator.recordQuotaExhausted('c@x.io')
    assert.deepEqual(told.map(([email]) => email), ['a@x.io', 'b@x.io', 'a@x.io', 'c@x.io'])
    assert.deepEqual(told[0][1].map(mark => mark.model), [MAX])
    assert.deepEqual(told[2][1].map(mark => mark.model), [MAX, PLUS], 'both marks, as they stand once the second is set')
    const [max, plus] = told[2][1].map(mark => mark.cooldownEndsAt)
    assert.ok(max >= before + 600 * 1000 && plus >= before + 3600 * 1000)
    assert.equal(told[3][1].length, 1)
    assert.equal(told[3][1][0].model, '*', 'the whole account is "*" in the record, as in the panel')
    assert.ok(told[3][1][0].cooldownEndsAt >= before + HOUR * 1000)
    // The same list the panel is given.
    assert.deepEqual(rotator.getStats().usageStats['a@x.io'].quotaCooldowns, told[2][1])
    // The form is JSON: what goes to the record is what comes back from it.
    const round = fresh()
    round.restoreQuotaMarks('a@x.io', JSON.parse(JSON.stringify(told[2][1])))
    assert.deepEqual(round.quotaCooldownsOf('a@x.io'), told[2][1])
  })

  it('told once as a mark ends by its time — whatever reads it first — and not again', async () => {
    const rotator = fresh()
    const told = []
    rotator.onQuotaMarksChange = email => told.push(email)
    rotator.recordQuotaExhausted('a@x.io', 0.05, MAX)
    rotator.recordQuotaExhausted('b@x.io', 3600, MAX)
    told.length = 0
    const ends = rotator.getStats().usageStats['a@x.io'].quotaCooldowns[0].cooldownEndsAt
    assert.deepEqual(told, [], 'in force: nothing ended')
    await untilAfter(ends)
    // The request path reads the marks and finds one over.
    assert.notEqual(rotator.getNextAccount([], MAX)?.email, 'b@x.io')
    assert.deepEqual(told, ['a@x.io'])
    // The panel, the wait, a selection: nothing is left to end on the account.
    rotator.getStats()
    rotator.quotaWaitMs(MAX)
    rotator.quotaCooldownsOf('a@x.io')
    rotator.getNextAccount([], MAX)
    assert.deepEqual(told, ['a@x.io'], 'once')
    assert.deepEqual(rotator.quotaCooldownsOf('a@x.io'), [])
  })

  it('not told by reset(), nor by an account that left the list: those records are not the app’s to write', () => {
    const rotator = fresh()
    const told = []
    rotator.onQuotaMarksChange = email => told.push(email)
    rotator.recordQuotaExhausted('a@x.io', null, MAX)
    rotator.recordQuotaExhausted('b@x.io', null, MAX)
    told.length = 0
    rotator.setAccounts(accounts.slice(1))
    assert.equal(rotator.quotaCooldownUntil.has('a@x.io'), false)
    assert.deepEqual(told, [], 'the account is gone from the list')
    rotator.reset()
    assert.equal(rotator.quotaCooldownUntil.size, 0)
    assert.deepEqual(told, [], 'the app is stopping: what is on record is what the next start finds')
  })

  it('a rotator of its own, with nobody to tell, marks and ends as it always did', async () => {
    const rotator = fresh()
    assert.equal(rotator.onQuotaMarksChange, null)
    rotator.recordQuotaExhausted('a@x.io', 0.05, MAX)
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], MAX), null)
    await untilAfter(rotator.getStats().usageStats['a@x.io'].quotaCooldowns[0].cooldownEndsAt)
    assert.equal(rotator.getNextAccount(['b@x.io', 'c@x.io'], MAX).email, 'a@x.io')
  })
})

// ===================================================================================
describe('the record of an account follows its marks (file mode)', () => {
  it('a mark set is on the record at once — the pair and its end; an account with no mark has no field', async () => {
    const records = [record('one'), record('two')]
    await withFile(records, async ({ read, restart, written }) => {
      await restart()
      const before = Date.now()
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 3600, MAX)
      await written(emailOf('one'))
      const [one, two] = (await read()).accounts
      assert.deepEqual(one.quotaCooldowns.map(mark => mark.model), [MAX])
      assert.ok(one.quotaCooldowns[0].cooldownEndsAt >= before + 3600 * 1000, 'the end the rotator gave the mark')
      assert.equal('quotaCooldowns' in two, false, 'no mark, no field: the record of an account without marks is as it was')
      // The rest of the record is where it was.
      assert.equal(one.password, 'synthetic')
      assert.equal(one.token, records[0].token)
      assert.deepEqual(Object.keys(one).sort(), ['email', 'password', 'quotaCooldowns', 'token'], 'one field more, none moved')

      // A second mark; a model named in another case; a whole-account mark.
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 600, ' Qwen3.7-PLUS ')
      accountManager.recordAccountQuotaExhausted(emailOf('two'), null)
      await written(emailOf('one'), emailOf('two'))
      const again = (await read()).accounts
      // The panel and the record say the same.
      const panel = accountManager.accountRotator.getStats().usageStats
      assert.deepEqual(again[0].quotaCooldowns, panel[emailOf('one')].quotaCooldowns)
      assert.deepEqual(again[0].quotaCooldowns.map(mark => mark.model), [MAX, PLUS])
      assert.deepEqual(again[1].quotaCooldowns, panel[emailOf('two')].quotaCooldowns)
      assert.deepEqual(again[1].quotaCooldowns.map(mark => mark.model), ['*'])
    })
  })

  it('the last mark ending by its time takes the field to [] — and only the ended mark leaves', async () => {
    await withFile([record('one'), record('two')], async ({ read, restart, written }) => {
      await restart()
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 0.2, MAX)
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 3600, PLUS)
      accountManager.recordAccountQuotaExhausted(emailOf('two'), 0.2, MAX)
      await written(emailOf('one'), emailOf('two'))
      const ends = Math.min(...(await read()).accounts[0].quotaCooldowns.map(mark => mark.cooldownEndsAt))
      await untilAfter(ends)
      // The first reading after the end finds both short marks over: the request path's, here. Both accounts
      // are back for the model — the first still out of the other one's model.
      assert.equal(accountManager.getAccount([emailOf('two')], MAX)?.email, emailOf('one'))
      assert.equal(accountManager.getAccount([emailOf('one')], MAX)?.email, emailOf('two'))
      await written(emailOf('one'), emailOf('two'))
      const [one, two] = (await read()).accounts
      assert.deepEqual(one.quotaCooldowns.map(mark => mark.model), [PLUS], 'the mark still in force stays on the record')
      assert.deepEqual(two.quotaCooldowns, [], 'the last one ended: no marks')
    })
  })

  it('a save of the account’s token or of its stats is no word about the marks: they stay on the record', async () => {
    await withFile([record('one')], async ({ persistence, read, restart, written }) => {
      await restart()
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 3600, MAX)
      await written(emailOf('one'))
      const kept = (await read()).accounts[0].quotaCooldowns
      // What a token refresh, a proxy update and the stats debounce write: fields of their own.
      await persistence.saveAccount(emailOf('one'), { token: 'rotated', expires: 123 })
      await persistence.saveAccount(emailOf('one'), { stats: { chat: { input: 7, output: 3 }, cli: { calls: 0, input: 0, output: 0 } } })
      const one = (await read()).accounts[0]
      assert.equal(one.token, 'rotated')
      assert.deepEqual(one.quotaCooldowns, kept)
    })
  })

  it('the daily batch — which replaces each record whole — keeps the marks on the records, and leaves the field out where there is none', async () => {
    await withFile([record('one'), record('two')], async ({ read, restart, written }) => {
      await restart()
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 3600, MAX)
      await written(emailOf('one'))
      const kept = (await read()).accounts[0].quotaCooldowns
      await accountManager._resetDailyCounters()
      const [one, two] = (await read()).accounts
      assert.deepEqual(one.quotaCooldowns, kept, '00:00: the mark set at 23:30 is still on record for the start at 00:10')
      assert.deepEqual(one.stats.chat, { input: 0, output: 0 }, 'the batch is the batch: counters reset')
      assert.equal('quotaCooldowns' in two, false, 'no mark in force: no field')
    })
  })

  it('a write that fails leaves a line, and the mark is in force all the same — the caller learns nothing of it', async () => {
    await withFile([record('one'), record('two')], async ({ persistence, read, restart }) => {
      await restart()
      const save = persistence.saveAccount
      persistence.saveAccount = async () => { throw new Error('synthetic disk failure') }
      let thrown = null
      const lines = await withLogs(async () => {
        try {
          accountManager.recordAccountQuotaExhausted(emailOf('one'), 3600, MAX)
        } catch (error) { thrown = error }
        await tick()
      })
      persistence.saveAccount = save
      assert.equal(thrown, null, 'the mark is accounting: it cannot fail the answer to the client')
      assert.equal(lines().filter(line => line.startsWith('error ACCOUNT ') && line.includes('额度耗尽标记写入记录失败')).length, 1, lines().join('\n'))
      assert.equal(accountManager.getAccount([emailOf('two')], MAX), null, 'in force')
      assert.equal(accountManager.getAccount([emailOf('two')], PLUS)?.email, emailOf('one'))
      // The record catches up at the next change of the account's marks.
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 600, PLUS)
      await persistence.saveAccount(emailOf('one'), {})
      assert.deepEqual((await read()).accounts[0].quotaCooldowns.map(mark => mark.model), [MAX, PLUS])
    })
  })

  it('an account the manager does not hold is not written: no record is made for it', async () => {
    await withFile([record('one'), record('two')], async ({ persistence, read, restart }) => {
      await restart()
      const saves = []
      const save = persistence.saveAccount
      persistence.saveAccount = async (email, data, options) => { saves.push(email); return save.call(persistence, email, data, options) }
      try {
        // The rotator marks whoever it is told of; the record is the manager's to follow.
        accountManager.accountRotator.recordQuotaExhausted('nobody@example.invalid', 3600, MAX)
        await tick()
      } finally {
        persistence.saveAccount = save
      }
      assert.deepEqual(saves, [])
      assert.deepEqual((await read()).accounts.map(account => account.email), [emailOf('one'), emailOf('two')])
    })
  })

  it('stopping the app — reset(), at the exit — lets the marks go from memory and leaves them on the records: they are what the next start finds', async () => {
    await withFile([record('one'), record('two')], async ({ read, restart, written }) => {
      await restart()
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 3600, MAX)
      accountManager.recordAccountQuotaExhausted(emailOf('two'), 1800, PLUS)
      await written(emailOf('one'), emailOf('two'))
      const kept = await read()
      assert.deepEqual(kept.accounts.map(account => account.quotaCooldowns.map(mark => mark.model)), [[MAX], [PLUS]])

      accountManager.destroy()
      await tick()
      assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0, 'the memory of the marks is let go')
      assert.deepEqual(await read(), kept, 'the records are not: a stop is no word about them')

      await restart()
      assert.equal(accountManager.getAccount([emailOf('two')], MAX), null)
      assert.equal(accountManager.getAccount([emailOf('one')], PLUS), null)
      assert.equal(accountManager.getAccount([], 'a-third-model')?.email, emailOf('one'))
    })
  })

  it('a removed account’s record goes with its marks, and a start brings neither back', async () => {
    await withFile([record('one'), record('two')], async ({ read, restart, written }) => {
      await restart()
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 3600, MAX)
      await written(emailOf('one'))
      assert.equal((await read()).accounts.length, 2)
      assert.equal(await accountManager.removeAccount(emailOf('one')), true)
      assert.deepEqual((await read()).accounts.map(account => account.email), [emailOf('two')])
      await restart()
      assert.deepEqual(accountManager.getAllAccountKeys().map(account => account.email), [emailOf('two')])
      assert.deepEqual(accountManager.accountRotator.quotaCooldownsOf(emailOf('two')), [])
      assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
    })
  })
})

// ===================================================================================
describe('a restart brings the marks back (file mode)', () => {
  it('the first request of the model after a restart is answered 429 with the wait at once — nothing asked of qwen; the other model is served', async () => {
    const records = [record('one'), record('two'), record('three')]
    await withFile(records, async ({ read, restart, written }) => {
      await restart()
      for (const account of accountManager.getAllAccountKeys()) accountManager.recordAccountQuotaExhausted(account.email, 3600, MAX)
      await written(...records.map(account => account.email))
      assert.deepEqual((await read()).accounts.map(account => account.quotaCooldowns.map(mark => mark.model)), [[MAX], [MAX], [MAX]])

      await restart()
      assert.equal(accountManager.accountRotator.quotaCooldownsOf(emailOf('one')).length, 1, 'back in the rotator')
      const qwen = stubbingQwen(accountManager.getAllAccountKeys(), () => answer('pong'))
      try {
        const res = jsonRes()
        await askOpenAI(res)
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'insufficient_quota')
        const retryAfter = Number(res.headers['Retry-After'])
        assert.ok(retryAfter > 3590 && retryAfter <= 3600, `the wait of the marks the records name — ${retryAfter} s`)
        assert.equal(qwen.calls.chatsNew, 0, 'no chat is made')
        assert.deepEqual(qwen.calls.completions, [], 'nothing is asked of qwen')
        // The other model: served by an account that is out of the first.
        const other = jsonRes()
        await askOpenAI(other, { model: PLUS })
        assert.equal(other.statusCode, 200)
        assert.equal(answeredText(other), 'pong')
        assert.equal(qwen.calls.completions.length, 1)
        assert.ok(records.some(account => account.email === qwen.calls.completions[0]))
      } finally {
        qwen.restore()
      }
    })
  })

  it('/api/accountStats shows the marks that came back — the models, the ends the records name, cooldown by quota', async () => {
    const ends = { one: Date.now() + 30 * 60 * 1000, twoMax: Date.now() + 10 * 60 * 1000, twoPlus: Date.now() + 50 * 60 * 1000 }
    await withFile([
      record('one', { quotaCooldowns: [{ model: MAX, cooldownEndsAt: ends.one }] }),
      record('two', { quotaCooldowns: [{ model: MAX, cooldownEndsAt: ends.twoMax }, { model: PLUS, cooldownEndsAt: ends.twoPlus }] }),
      record('three')
    ], async ({ restart, readStats }) => {
      await restart()
      const body = await readStats()
      assert.deepEqual(body.accounts.map(account => account.email), [emailOf('one'), emailOf('two'), emailOf('three')])
      // The record's keys are what they were: the marks sit inside `status`, nothing moved.
      assert.deepEqual(Object.keys(byEmail(body, emailOf('one'))).sort(), ['cliQuotaLimit', 'cliRequestNumber', 'email', 'lastUsed', 'stats', 'status'])
      const one = byEmail(body, emailOf('one')).status
      assert.deepEqual(one.quotaCooldowns, [{ model: MAX, cooldownEndsAt: ends.one }])
      assert.equal(one.kind, 'cooldown')
      assert.equal(one.cooldownReason, 'quota')
      assert.equal(one.cooldownEndsAt, ends.one)
      assert.equal(one.lastErrorCode, null, 'the error’s own indicator is not brought back: the panel’s warn window is as empty after a restart as it always was')
      const two = byEmail(body, emailOf('two')).status
      assert.deepEqual(two.quotaCooldowns, [{ model: MAX, cooldownEndsAt: ends.twoMax }, { model: PLUS, cooldownEndsAt: ends.twoPlus }])
      assert.equal(two.cooldownEndsAt, ends.twoPlus, 'the latest of the marks')
      assert.equal(two.kind, 'cooldown')
      const three = byEmail(body, emailOf('three')).status
      assert.deepEqual(three.quotaCooldowns, [])
      assert.equal(three.kind, 'active')
      assert.equal(accountManager.accountRotator.getStats().available, 1)
    })
  })

  it('a mark that was over by the restart is not brought back: the account is taken at once, the load writes nothing, and the next change writes the rotator’s marks', async () => {
    await withFile([
      record('one', { quotaCooldowns: [{ model: MAX, cooldownEndsAt: Date.now() - 1000 }] }),
      record('two', { quotaCooldowns: [{ model: MAX, cooldownEndsAt: Date.now() + HOUR * 1000 }] })
    ], async ({ read, restart, written }) => {
      const before = await read()
      const lines = await withLogs(async () => { await restart() })
      assert.equal(lines().filter(line => line.includes('恢复')).length, 1, 'one account’s marks came back; the one that was over says nothing')
      assert.equal(lines().filter(line => line.includes('不是应有形式')).length, 0, 'a mark that is over is no fault of the record')
      assert.equal(accountManager.getAccount([], MAX)?.email, emailOf('one'), 'over at the restart: taken at once')
      assert.deepEqual(accountManager.accountRotator.quotaCooldownsOf(emailOf('one')), [])
      assert.deepEqual(await read(), before, 'a load writes nothing: the record says what it said')
      // The account object carries the field no more: from the load on, the rotator is where the marks are.
      assert.equal('quotaCooldowns' in accountManager.getAllAccountKeys()[0], false)
      // The next change of its marks writes what the rotator keeps: the one that was over is not among them.
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 600, PLUS)
      await written(emailOf('one'))
      assert.deepEqual((await read()).accounts[0].quotaCooldowns.map(mark => mark.model), [PLUS])
    })
  })

  it('a record that says what it should not is skipped — a line for it — and the load goes on: the mark beside the junk still comes back', async () => {
    const live = Date.now() + HOUR * 1000
    await withFile([
      record('one', { quotaCooldowns: { 'qwen3.8-max': live } }),
      record('two', { quotaCooldowns: [null, 5, 'x', [], { model: '', cooldownEndsAt: live }, { model: MAX }, { cooldownEndsAt: live },
        { model: PLUS, cooldownEndsAt: 'soon' }, { model: PLUS, cooldownEndsAt: null }, { model: MAX, cooldownEndsAt: live }] }),
      record('three', { quotaCooldowns: 'garbage' }),
      record('four', { quotaCooldowns: [{ model: MAX, cooldownEndsAt: null }] })
    ], async ({ restart, readStats }) => {
      const lines = await withLogs(async () => { await restart() })
      assert.deepEqual(accountManager.getAllAccountKeys().map(account => account.email), ['one', 'two', 'three', 'four'].map(emailOf), 'every account is loaded')
      const fault = name => lines().filter(line => line.startsWith('warn ACCOUNT ') && line.includes(`账户 ${emailOf(name)} 的记录里有`) && line.includes('不是应有形式'))
      assert.equal(fault('one').length, 1, 'a map where a list should be: skipped whole')
      assert.match(fault('one')[0], /记录里有 1 项/)
      assert.equal(fault('two').length, 1)
      assert.match(fault('two')[0], /记录里有 9 项/, 'nine entries are no mark; the tenth is')
      assert.equal(fault('three').length, 1)
      assert.equal(fault('four').length, 1)
      assert.equal(lines().filter(line => line.startsWith('error ')).length, 0, lines().join('\n'))
      assert.match(lines().find(line => line.includes('恢复 1 个') && line.includes(emailOf('two'))), new RegExp(`账户 ${emailOf('two')} 恢复 1 个未到期的额度耗尽标记（${MAX.replace('.', '\\.')}）`))

      // The load went on: the accounts are the manager's, and only the real mark keeps anybody out.
      const free = ['one', 'three', 'four'].map(emailOf)
      for (const model of [MAX, PLUS]) {
        assert.ok(free.includes(accountManager.getAccount([emailOf('two')], model)?.email), `${model}: one of the unmarked is taken`)
      }
      assert.equal(accountManager.getAccount([emailOf('one'), emailOf('three'), emailOf('four')], MAX), null)
      assert.deepEqual(accountManager.accountRotator.quotaCooldownsOf(emailOf('two')), [{ model: MAX, cooldownEndsAt: live }], 'the mark beside the junk, with the end the record names')
      for (const name of ['one', 'three', 'four']) assert.deepEqual(byEmail(await readStats(), emailOf(name)).status.quotaCooldowns, [])
      assert.equal(byEmail(await readStats(), emailOf('two')).status.kind, 'cooldown')
    })
  })

  it('a whole-account mark and a model written in another case come back as the live ones are', async () => {
    const ends = { one: Date.now() + HOUR * 1000, two: Date.now() + 40 * 60 * 1000 }
    await withFile([
      record('one', { quotaCooldowns: [{ model: '*', cooldownEndsAt: ends.one }] }),
      record('two', { quotaCooldowns: [{ model: ' Qwen3.8-MAX ', cooldownEndsAt: ends.two }] }),
      record('three')
    ], async ({ restart }) => {
      await restart()
      assert.equal(accountManager.getAccount([emailOf('three')], MAX), null, 'the model: one out whole, two by its mark')
      // Asked without a model: the whole-account mark keeps one out; the other's mark is for a model, and is no word about it.
      assert.equal(accountManager.getAccount([emailOf('one'), emailOf('three')])?.email, emailOf('two'))
      assert.equal(accountManager.getAccount([emailOf('two'), emailOf('three')]), null)
      assert.equal(accountManager.getAccount([emailOf('one'), emailOf('three')], PLUS)?.email, emailOf('two'))
      assert.deepEqual(accountManager.accountRotator.quotaCooldownsOf(emailOf('two')), [{ model: MAX, cooldownEndsAt: ends.two }], 'one key with the mark a controller writes')
      assert.deepEqual(accountManager.accountRotator.quotaCooldownsOf(emailOf('one')), [{ model: '*', cooldownEndsAt: ends.one }])
    })
  })

  it('the mark that came back ends by its time: the account returns, the panel forgets it, the record is cleared', async () => {
    const ends = Date.now() + 1500
    await withFile([
      record('one', { quotaCooldowns: [{ model: MAX, cooldownEndsAt: ends }] }),
      record('two')
    ], async ({ read, restart, written, readStats }) => {
      await restart()
      assert.equal(accountManager.getAccount([emailOf('two')], MAX), null, 'in force')
      assert.equal(byEmail(await readStats(), emailOf('one')).status.kind, 'cooldown')
      await untilAfter(ends)
      assert.equal(accountManager.getAccount([emailOf('two')], MAX)?.email, emailOf('one'), 'over: back in rotation for the model')
      await written(emailOf('one'))
      assert.deepEqual((await read()).accounts[0].quotaCooldowns, [], 'the record says no marks')
      const status = byEmail(await readStats(), emailOf('one')).status
      assert.deepEqual(status.quotaCooldowns, [])
      assert.equal(status.kind, 'active')
    })
  })

  it('an end no Date holds — upstream’s wait has no ceiling — comes back as it is, and the line says the number', async () => {
    const beyond = 1e20
    await withFile([
      record('one', { quotaCooldowns: [{ model: MAX, cooldownEndsAt: beyond }] }),
      record('two')
    ], async ({ read, restart }) => {
      const before = await read()
      const lines = await withLogs(async () => { await restart() })
      assert.deepEqual(accountManager.getAllAccountKeys().map(account => account.email), [emailOf('one'), emailOf('two')], 'loaded')
      assert.equal(lines().filter(line => line.startsWith('error ')).length, 0, lines().join('\n'))
      // A live mark of such an end would keep the account out as long: the same here, as for any restored mark.
      assert.equal(accountManager.getAccount([emailOf('two')], MAX), null)
      assert.deepEqual(accountManager.accountRotator.quotaCooldownsOf(emailOf('one')), [{ model: MAX, cooldownEndsAt: beyond }])
      const said = lines().filter(line => line.startsWith('info ACCOUNT ') && line.includes(emailOf('one')) && line.includes('恢复 1 个'))
      assert.equal(said.length, 1, lines().join('\n'))
      assert.ok(said[0].includes(`最早 ${beyond} ms 结束`), said[0])
      assert.deepEqual(await read(), before, 'and still nothing is written at a load')
    })
  })

  it('a restore that throws on a record costs that account its marks and nothing more — the load goes on, with a line', async () => {
    await withFile([
      record('one', { quotaCooldowns: [{ model: MAX, cooldownEndsAt: Date.now() + HOUR * 1000 }] }),
      record('two', { quotaCooldowns: [{ model: MAX, cooldownEndsAt: Date.now() + HOUR * 1000 }] }),
      record('three')
    ], async () => {
      // The rotator's restore throws on nothing a record can hold; should it ever, this is what the app sees.
      accountManager.accountRotator = accountManager._newRotator()
      const restore = accountManager.accountRotator.restoreQuotaMarks
      accountManager.accountRotator.restoreQuotaMarks = function (email, kept) {
        if (email === emailOf('two')) throw new Error('synthetic: a record the restore cannot read')
        return restore.call(this, email, kept)
      }
      const lines = await withLogs(async () => { await accountManager.loadAccountTokens() })
      assert.deepEqual(accountManager.getAllAccountKeys().map(account => account.email), [emailOf('one'), emailOf('two'), emailOf('three')], 'every account is loaded')
      assert.equal(lines().filter(line => line.startsWith('error ACCOUNT ') && line.includes(`账户 ${emailOf('two')} 的额度耗尽标记未能恢复`)).length, 1, lines().join('\n'))
      assert.equal(lines().filter(line => line.includes('恢复 1 个') && line.includes(emailOf('one'))).length, 1, 'the others are restored all the same')
      assert.equal(accountManager.getAccount([emailOf('two'), emailOf('three')], MAX), null, 'one: its mark in force')
      assert.equal(accountManager.getAccount([emailOf('one'), emailOf('three')], MAX)?.email, emailOf('two'), 'two: loaded without its marks')
    })
  })

  it('restart after restart: what the first start restored and the second finds is the same mark, not an hour more', async () => {
    await withFile([record('one', { quotaCooldowns: [{ model: MAX, cooldownEndsAt: Date.now() + 20 * 60 * 1000 }] })], async ({ read, restart }) => {
      const ends = (await read()).accounts[0].quotaCooldowns[0].cooldownEndsAt
      await restart()
      await restart()
      await restart()
      assert.deepEqual(accountManager.accountRotator.quotaCooldownsOf(emailOf('one')), [{ model: MAX, cooldownEndsAt: ends }], 'the end is the record’s, through three starts')
      assert.deepEqual((await read()).accounts[0].quotaCooldowns, [{ model: MAX, cooldownEndsAt: ends }], 'and the load left the record alone')
    })
  })
})

// ===================================================================================
describe('DATA_SAVE_MODE=none: the marks in memory, as before, and nothing written', () => {
  /** Runs `fn` with the manager loading `records` from a loader of the test's, in DATA_SAVE_MODE=none. */
  const withLoader = async (records, fn) => {
    const persistence = accountManager.dataPersistence
    const original = {
      mode: config.dataSaveMode, load: persistence.loadAccounts, save: persistence.saveAccount,
      accounts: accountManager.accountTokens, rotator: accountManager.accountRotator, timer: accountManager._setupDailyResetTimer
    }
    const writes = []
    config.dataSaveMode = 'none'
    persistence.loadAccounts = async () => records.map(record => ({ ...record }))
    persistence.saveAccount = async (...args) => { writes.push(args[0]); return original.save.apply(persistence, args) }
    accountManager._setupDailyResetTimer = () => {}
    accountManager.accountRotator = accountManager._newRotator()
    /** A restart, here too: the rotator's memory gone, the accounts loaded anew. */
    const restart = async () => { accountManager.accountRotator = accountManager._newRotator(); await accountManager.loadAccountTokens() }
    try {
      await accountManager.loadAccountTokens()
      await fn({ writes, restart })
    } finally {
      config.dataSaveMode = original.mode
      persistence.loadAccounts = original.load
      persistence.saveAccount = original.save
      accountManager.accountTokens = original.accounts
      accountManager._setupDailyResetTimer = original.timer
      accountManager.accountRotator = original.rotator
      accountManager.accountRotator.setAccounts(original.accounts)
    }
  }

  it('a mark set writes nothing — and keeps the account out, as it always did; a load has no marks to bring back', async () => {
    const records = [record('one'), record('two')]
    await withLoader(records, async ({ writes, restart }) => {
      assert.deepEqual(accountManager.getAllAccountKeys().map(account => account.email), records.map(account => account.email))
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 3600, MAX)
      await tick()
      assert.deepEqual(writes, [], 'no storage: nothing is written, nothing is even tried')
      assert.equal(accountManager.getAccount([emailOf('two')], MAX), null)
      assert.equal(accountManager.getAccount([emailOf('two')], PLUS)?.email, emailOf('one'))
      assert.equal(accountManager.accountRotator.quotaCooldownsOf(emailOf('one')).length, 1)
      // What the loader gives is what is read: the records of the environment carry no marks, and none come back.
      await restart()
      assert.deepEqual(writes, [])
      assert.equal(accountManager.getAccount([], MAX)?.email, emailOf('one'), 'as before this change: a start knows no marks')
    })
  })

  it('a record ending by its time writes nothing either', async () => {
    await withLoader([record('one')], async ({ writes }) => {
      accountManager.recordAccountQuotaExhausted(emailOf('one'), 0.05, MAX)
      await untilAfter(Date.now() + 80)
      assert.equal(accountManager.getAccount([], MAX)?.email, emailOf('one'))
      assert.deepEqual(writes, [])
    })
  })
})

// ===================================================================================
describe('the live case: sixteen accounts, the notice on each, a restart, the first request', () => {
  it('the evening: the notice met once on each of the 16 — 16 marks, on the record; after the restart the first request of the model is 429 at once, and no chats/new is made', async () => {
    const records = Array.from({ length: 16 }, (_, index) => record(`acc${String(index + 1).padStart(2, '0')}`))
    await withFile(records, async ({ read, restart, written, readStats }) => {
      await restart()
      // 01.12, the evening: a request of qwen3.8-max walks the pool, and every account gives the notice — each
      // one a chats/new and a switch, as it was live: 75 notices, 76 marks.
      let qwen = stubbingQwen(accountManager.getAllAccountKeys(), () => notice())
      try {
        const res = jsonRes()
        await askOpenAI(res)
        assert.equal(res.statusCode, 429)
        assert.ok(Number(res.headers['Retry-After']) > 0 && Number(res.headers['Retry-After']) <= HOUR)
      } finally {
        qwen.restore()
      }
      assert.equal(qwen.calls.chatsNew, 16)
      assert.deepEqual(qwen.calls.completions, records.map(account => account.email), 'each account asked once')
      assert.equal(accountManager.accountRotator.getStats().usageStats[emailOf('acc16')].quotaCooldowns[0].model, MAX)
      await written(...records.map(account => account.email))
      const evening = await read()
      assert.equal(evening.accounts.filter(account => account.quotaCooldowns?.length === 1 && account.quotaCooldowns[0].model === MAX).length, 16,
        'on the record before the app stops')

      // 02.12, 00:19:31 UTC: the app is restarted.
      await restart()
      // /api/accountStats at 00:20:09 said 16 active and 0 marks; the marks are back.
      const body = await readStats()
      assert.equal(body.accounts.length, 16)
      assert.equal(body.accounts.filter(account => account.status.quotaCooldowns.length === 1).length, 16)
      assert.equal(body.accounts.filter(account => account.status.kind === 'cooldown' && account.status.cooldownReason === 'quota').length, 16)
      const ends = body.accounts.map(account => account.status.quotaCooldowns[0].cooldownEndsAt)
      assert.deepEqual(ends, evening.accounts.map(account => account.quotaCooldowns[0].cooldownEndsAt), 'the ends the records named, to the millisecond')

      // 00:30:37: the first request of qwen3.8-max after the restart.
      qwen = stubbingQwen(accountManager.getAllAccountKeys(), () => answer('pong'))
      try {
        const res = jsonRes()
        await askOpenAI(res)
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'insufficient_quota')
        const retryAfter = Number(res.headers['Retry-After'])
        assert.ok(retryAfter > 3590 && retryAfter <= HOUR, `answered with the wait of the soonest mark: ${retryAfter} s`)
        // Before the fix the notice was met again here — on poc***, 18 s later on che*** — and the third answered.
        assert.equal(qwen.calls.chatsNew, 0, 'not one chats/new')
        assert.deepEqual(qwen.calls.completions, [], 'and nothing asked of qwen')
      } finally {
        qwen.restore()
      }
    })
  })
})
