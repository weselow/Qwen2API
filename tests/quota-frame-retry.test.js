// The quota said by an ERROR FRAME of qwen's answer — `code: "quota_limit"` under a 200 — is switched on the road without
// a stream, as the daily-limit notice is: the pair "account + model" is put out of rotation where the frame is read, and the
// request is made again from its start on another account, while one is left for the model (Qwen2API-cqe, 2026-12-02).
//
// Why. Caught live on prod, 02.12.2026 07:06:54 UTC, on /v1/chat/completions without a stream, qwen3.7-plus: chats/new 200,
// the head of completions 200 in 713 ms, and in the body an error event with `code: "quota_limit"` — 419 bytes, two events.
// The application logged `非流式聊天处理错误`, put the pair out of the model for an hour, and answered the client 429; the
// notice of the same limit was being switched since Qwen2API-0mj. On the new image of the day: ten such answers in two hours,
// all qwen3.7-plus, none with a stream; ten accounts of sixteen put out of the model by them; unmarked accounts remained the
// whole time. The owner's word: it is switched as the notice is, and the client gets the 429 when for the model no account is
// left without a mark.
//
// What the body of the answer carried beyond its code the journal never said — only the code, the bytes and the count of
// events; the frame here is what the application made of it (assertNoUpstreamFailure: an error event with a code and no
// text). The old word of the same wall is here too: `data.code = 'RateLimited'` with the text of the limit (21.08.2026,
// tests/upstream-quota-429.test.js).
//
// How. The recognizer and the mark: the first block (utils/upstream-error.js#isQuotaFrameError, #noteQuotaFrame).
// The switch is the notice's own (utils/whole-answer-retry.js): the same count, the same ceiling, the same clock — so a
// request is asked again for the two of them together as many times as there are accounts left. The retry is made with
// `quotaFrame` for one road alone, the plain answer without a stream of chat.js (handleNonStreamResponse): a stream and an
// agent's turn answer the quota by their own, and the last block holds them to what they always did.
//
// Driven through the whole controller (handleChatCompletion), since the retry of a request is made by it, with the request
// module's answer planned per call; some through the real request module, so that the account of the next request is the
// rotator's own choice and not the test's.
//
// Offline: the accounts are the manager's own, nothing reaches qwen.ai.
const test = require('node:test')
const { describe, it, before, beforeEach, after } = test
const assert = require('node:assert/strict')
const Module = require('node:module')
const axios = require('axios')

process.env.API_KEY = 'quota-frame-retry-test-key'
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

const accountManager = require('../src/utils/account')
const AccountRotator = require('../src/utils/account-rotator')
// The controllers capture sendChatRequest at their first require: the stand-in goes in first, and keeps the real one for the
// tests that go through it.
const requestModule = require('../src/utils/request.js')
const realSendChatRequest = requestModule.sendChatRequest
const upstreamError = require('../src/utils/upstream-error')
const {
  UpstreamResponseError, ChatCreationError, DailyLimitNoticeError, unclassifiedFailure, describeUpstreamFailure,
  isQuotaFrameError, noteQuotaFrame, QUOTA_FRAME_LOG, assertNoUpstreamFailure
} = upstreamError
const {
  createWholeAnswerRetry, setWholeAnswerRetryForTests, reasonFor, WHOLE_ANSWER_RETRY_BUDGET_MS, QUOTA_FRAME,
  DAILY_LIMIT_SWITCHES_MAX
} = require('../src/utils/whole-answer-retry')
const config = require('../src/config/index.js')
const { logger } = require('../src/utils/logger')
// What the Anthropic handler asks the request module to forget of a reused history prefix.
const invalidatedPrefixes = []
requestModule.invalidateContextPrefix = key => { invalidatedPrefixes.push(key) }

// --- material ------------------------------------------------------------------------------

const NOTICE = "You've reached today's Qwen3.8-Max limit. Upgrade your membership or switch to another model above to continue."
const QUOTA_MESSAGE = "You've reached the upper limit for today's usage."
const MAX = 'qwen3.8-max'
const PLUS = 'qwen3.7-plus'
const MESSAGES = [{ role: 'user', content: 'Reply with the single word: pong' }]
const HOUR = 60 * 60
const FIRST = { email: 'first@example.invalid', token: 'first-test-token' }
const SECOND = { email: 'second@example.invalid', token: 'second-test-token' }
const THIRD = { email: 'third@example.invalid', token: 'third-test-token' }
// The category of a chats/new qwen.ai refused (upstream-error.js#ChatCreationError, whole-answer-retry.js#SESSION_REFUSED_CODE).
const REFUSED = 'upstream_session_unauthorized'

// --- frames --------------------------------------------------------------------------------

const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
const answerFrame = content => frame({ choices: [{ delta: { phase: 'answer', content, status: null }, finish_reason: null }] })
const thinkFrame = content => frame({ choices: [{ delta: { phase: 'think', content }, finish_reason: null }] })
const stopFrame = () => frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
const done = 'data: [DONE]\n\n'
/** qwen's answer as the application read it live, 02.12.2026: an error event with the quota's code and no text. */
const quota = (code = 'quota_limit') => [frame({ error: { code } })]
/** The old word of the wall: the quota packet of 21.08.2026, with the hours to wait where qwen sent them. */
const oldQuota = (extra = {}) => [frame({ success: false, data: { code: 'RateLimited', details: QUOTA_MESSAGE, ...extra } })]
/** The notice as a stream, in the given pieces; then the end of the answer. */
const notice = (pieces = [NOTICE]) => [...pieces.map(answerFrame), stopFrame(), done]
const answer = content => [answerFrame(content), stopFrame(), done]
/** A turn the agent gate accepts: the final answer in its wrapper. */
const agentAnswer = () => answer('<agent_final>OK</agent_final>')

function streamOf(chunks) {
  async function* gen() { for (const chunk of chunks) yield Buffer.from(chunk) }
  const stream = gen()
  stream.on = () => stream
  return stream
}
/** An answer whose connection goes under its reader before a frame: the mid-stream break of tests/daily-limit-retry.test.js. */
const brokenStream = () => {
  async function* gen() {
    yield* []
    throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
  }
  const stream = gen()
  stream.on = () => stream
  return stream
}
/** The error the frame becomes in assertNoUpstreamFailure — the live one, as the handler catches it. */
const quotaError = (code = 'quota_limit') => {
  try { assertNoUpstreamFailure({ error: { code } }, null) } catch (error) { return error }
  return null
}

// --- the request module's stand-in -----------------------------------------------------------

// What it answers, one { account, frames } per call in order; a call with nothing left in the plan is refused, as the real
// one refuses when it has no account to give.
let upstreamPlan = []
// Every call it got: what the request named, and what the caller asked of it.
let sends = []
// When set, answers the call itself (the second of two, as a rule); the plan is for the rest.
let responder = null
let throughTheRealOne = false
requestModule.sendChatRequest = async (body, options = {}) => {
  sends.push({
    model: body?.model, excluded: [...(options.excludeEmails || [])], pinned: options.currentAccount?.email || null,
    prefixKey: options.contextPrefixKey ?? null
  })
  if (throughTheRealOne) return realSendChatRequest(body, options)
  if (responder) {
    const result = responder(body, options)
    if (result !== undefined) return result
  }
  const next = upstreamPlan.shift()
  // With nothing left in the plan there is no account to serve the request: said as the real module says it
  // (request.js#quotaRefusalFor).
  if (!next) {
    return { status: false, response: null, message: `Today's limit of ${body?.model || 'the model'} is reached on every account; ask again after Retry-After, or switch to another model`, failure: { rateLimited: true, overloaded: false, status: 429, retryAfter: 3600 } }
  }
  return {
    status: true, response: next.stream ? next.stream() : streamOf(next.frames), currentAccount: next.account,
    ...(next.extra || {})
  }
}
// The controllers, after the stand-in is in place: they take sendChatRequest as they load.
const { handleAnthropicMessages } = require('../src/controllers/anthropic')
const { handleChatCompletion, handleNonStreamResponse } = require('../src/controllers/chat')

// --- responses ------------------------------------------------------------------------------

const jsonRes = () => ({
  statusCode: 200, body: null, headers: {}, headersSent: false, writableEnded: false,
  set(h, v) { if (typeof h === 'string') this.headers[h] = v; else Object.assign(this.headers, h); return this },
  removeHeader(name) { delete this.headers[name] },
  status(code) { this.statusCode = code; return this },
  json(payload) { this.body = payload; this.headersSent = true; this.writableEnded = true; return this },
  write(chunk) { this.headersSent = true; this.output = (this.output || '') + String(chunk); return true },
  end(chunk = '') { if (chunk) this.output = (this.output || '') + String(chunk); this.writableEnded = true }
})
const streamRes = () => ({
  output: '', body: null, headers: {}, statusCode: 200, headersSent: false, writableEnded: false,
  set(h, v) { if (typeof h === 'string') this.headers[h] = v; else Object.assign(this.headers, h); return this },
  removeHeader(name) { delete this.headers[name] },
  status(code) { this.statusCode = code; return this },
  write(chunk) { this.headersSent = true; this.output += String(chunk); return true },
  end(chunk = '') { if (chunk) this.output += String(chunk); this.writableEnded = true },
  json(payload) { this.headersSent = true; this.output += JSON.stringify(payload); this.writableEnded = true; return this },
  flush() {}, flushHeaders() {}
})
/** OpenAI frames of a stream: the parsed `data: {...}` objects, without [DONE]. */
const openaiFrames = output => String(output).split('\n\n')
  .map(block => /(?:^|\n)?data: ([\s\S]+)/.exec(block))
  .filter(match => match && match[1].trim() !== '[DONE]')
  .map(match => JSON.parse(match[1]))
/** Anthropic events of a stream: { event, data }. */
const anthropicEvents = output => String(output).split('\n\n')
  .map(block => {
    const event = /(?:^|\n)event: (.+)/.exec(block)
    const data = /(?:^|\n)data: (.+)/.exec(block)
    if (!event || !data) return null
    try { return { event: event[1].trim(), data: JSON.parse(data[1]) } } catch (_) { return null }
  })
  .filter(Boolean)
const anthropicText = output => anthropicEvents(output)
  .filter(item => item.event === 'content_block_delta' && item.data.delta?.type === 'text_delta')
  .map(item => item.data.delta.text).join('')
/** What a whole answer said, on either road. */
const answeredText = res => res.body?.choices?.[0]?.message?.content ??
  (res.body?.content || []).filter(block => block.type === 'text').map(block => block.text).join('')

// --- the two roads, as their controllers are asked once the middleware is through ----------------

const askOpenAI = (res, { stream, model = PLUS, tools = false, request = {} }) => handleChatCompletion({
  body: { model, max_tokens: 64, stream, messages: MESSAGES },
  enable_thinking: false, enable_web_search: false,
  has_tools: tools, allowed_tool_names: tools ? ['get_time'] : [], tool_choice: tools ? 'auto' : undefined,
  tool_schemas: null, tool_history_calls: [],
  // The request's pictures were uploaded from this account's page, when it has any: its chat is made on it too.
  upload_account: null,
  ...request
}, res)
const askAnthropic = (res, { stream, model = PLUS, extra = {} }) => handleAnthropicMessages({
  body: { model, max_tokens: 64, stream, messages: MESSAGES, ...extra }
}, res)
/** The answers of the request, as the plan gives them: the first, the second, the third — one per account, in order. */
const plan = (...answers) => {
  upstreamPlan = answers.map((frames, index) => ({ account: [FIRST, SECOND, THIRD][index], frames }))
}
const modelsMarked = email => [...(accountManager.accountRotator.quotaCooldownUntil.get(email)?.keys() || [])]

/**
 * qwen's two calls as the real request module makes them, answered from the test: chats/new always, and completions by
 * `answer` — given the account it was made on and the call's number. Records what it was asked.
 */
const stubbingQwen = (answer) => {
  const byToken = Object.fromEntries([FIRST, SECOND, THIRD].map(account => [account.token, account.email]))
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
    return { status: 200, headers: { 'content-type': 'text/event-stream' }, data: streamOf(answer(email, calls.completions.length)) }
  }
  return { calls, restore: () => { axios.post = originalPost } }
}

before(async () => { await accountManager._initPromise })
// The agent road's budget of attempts, as the service starts with it: a test that lowers it puts it back here.
const ATTEMPTS = config.agentTurnMaxAttempts
beforeEach(() => {
  upstreamPlan = []
  sends = []
  responder = null
  throughTheRealOne = false
  invalidatedPrefixes.length = 0
  setWholeAnswerRetryForTests()
  config.agentTurnMaxAttempts = ATTEMPTS
  accountManager.accountTokens = [FIRST, SECOND, THIRD]
  accountManager.isInitialized = true
  accountManager.accountRotator = new AccountRotator()
  accountManager.accountRotator.setAccounts([FIRST, SECOND, THIRD])
})
after(() => { accountManager.destroy() })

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
const named = (lines, name) => lines().filter(line => line.includes(name))
const errorLines = lines => lines().filter(line => line.startsWith('error '))

// How the journal says it (src/utils/upstream-error.js#noteQuotaFrame, src/utils/account-rotator.js#recordQuotaExhausted,
// src/utils/whole-answer-retry.js#run; tools/egress-log-watch.js reads them).
const RECOGNIZED = 'warn UPSTREAM Qwen 以错误帧报告额度耗尽 (quota_frame)：账户 '
const recognized = (account, code = 'quota_limit') => `${RECOGNIZED}${account} 的模型 ${PLUS}，code ${code}`
const marked = (account, minutes = 60) => `warn ACCOUNT 账户 ${account} 模型 ${PLUS} 额度已耗尽，该模型暂停轮询 ${minutes} 分钟`
const BEGUN = 'warn REQUEST 非流式整体重试 (原因: quota_frame)'
const delivered = switches => `info REQUEST 非流式整体重试成功 (原因: quota_frame, ${switches} switch${switches === 1 ? '' : 'es'})`
const FAILED = '非流式聊天处理错误'
const LEFT = 'warn REQUEST 非流式整体重试不需要 (原因: client_left)'

// ===================================================================================
describe('the recognizer: the quota by an error frame is the wall by another word — and nothing else is', () => {
  it('the material the code carries, and the name of the reason and of the line', () => {
    assert.equal(QUOTA_FRAME, 'quota_frame')
    assert.equal(QUOTA_FRAME_LOG, 'quota_frame')
    assert.match(RECOGNIZED, new RegExp(`\\(${QUOTA_FRAME_LOG}\\)`), 'the line is found by the same name as the reason')
  })

  it('the live frame, the old one, a frame by its words and one by another case of the code: the quota', () => {
    assert.equal(isQuotaFrameError(quotaError()), true, 'the live one: error.code quota_limit, no text')
    let caught = null
    try { assertNoUpstreamFailure({ success: false, data: { code: 'RateLimited', details: QUOTA_MESSAGE, num: 2 } }) } catch (error) { caught = error }
    assert.equal(isQuotaFrameError(caught), true, 'the old one: data.code RateLimited with the text of the limit')
    try { assertNoUpstreamFailure({ success: false, code: 'quota_limit' }) } catch (error) { caught = error }
    assert.equal(isQuotaFrameError(caught), true, 'the other channel: code on the payload itself')
    try { assertNoUpstreamFailure({ success: false, data: { details: QUOTA_MESSAGE } }) } catch (error) { caught = error }
    assert.equal(caught.code, 'upstream_business_error')
    assert.equal(isQuotaFrameError(caught), true, 'by its words alone: the packet does not always carry a code')
    for (const code of ['QUOTA_LIMIT', 'ratelimited', 'insufficient_quota']) {
      assert.equal(isQuotaFrameError(new UpstreamResponseError('x', code)), true, code)
    }
  })

  it('what is not: the notice’s own error, a chat challenge, a refused call, a business failure, anything not read off a frame', () => {
    assert.equal(isQuotaFrameError(new DailyLimitNoticeError()), false, 'the notice has its switches since Qwen2API-0mj')
    for (const code of ['lab_session_required', 'upstream_session_unauthorized', 'upstream_waf_challenge', 'upstream_invalid_response', 'upstream_transport_error']) {
      assert.equal(isQuotaFrameError(new ChatCreationError(code)), false, code)
    }
    assert.equal(isQuotaFrameError(new UpstreamResponseError('被挤爆啦', 'upstream_waf_challenge')), false, 'a chat challenge follows qwen’s load, not the account')
    assert.equal(isQuotaFrameError(new UpstreamResponseError('algo se rompio', 'Bad_Request')), false, 'a business failure')
    assert.equal(isQuotaFrameError(new UpstreamResponseError('x', 'upstream_agent_turn_incomplete')), false)
    // A broken read is no frame: the relay's plain Error, a transport's error with a network's code — whatever stands on them.
    assert.equal(isQuotaFrameError(Object.assign(new Error('other side closed'), { code: 'ECONNRESET', workerCode: 'egress_failed' })), false)
    assert.equal(isQuotaFrameError(Object.assign(new Error('RateLimited'), { name: 'UpstreamResponseError', code: 'RateLimited' })), false,
      'told by what the error IS, never by the word on it')
    for (const notAnError of [null, undefined, 'quota_limit', { code: 'quota_limit' }, 42]) assert.equal(isQuotaFrameError(notAnError), false, String(notAnError))
  })

  it('the frame is no death: the retry of a death is not made for it', () => {
    assert.equal(reasonFor({ broke: quotaError() }), null)
    assert.equal(reasonFor({ broke: oldQuotaError() }), null)
  })

  it('noteQuotaFrame: one line under a name that does not change, the pair marked for the model for as long as the error says, and the error says it was recorded', async () => {
    const live = quotaError()
    let lines = await withLogs(async () => { assert.equal(noteQuotaFrame(live, FIRST, PLUS), true) })
    assert.equal(describeUpstreamFailure(live).rateLimited, true)
    assert.deepEqual(lines(), [recognized(FIRST.email), marked(FIRST.email)], 'the line of the recognition, then the rotator’s own')
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS], 'the pair "account + model", not the whole account')
    assert.equal(live.accountFailureRecorded, true, 'a catch that answers it marks nobody again')

    // The old frame said two hours: the mark is two hours, not the notice's one.
    const old = oldQuotaError({ num: 2 })
    lines = await withLogs(async () => { assert.equal(noteQuotaFrame(old, SECOND, PLUS), true) })
    assert.equal(lines()[0], recognized(SECOND.email, 'RateLimited'))
    assert.ok(lines()[1].includes('暂停轮询 120 分钟'), lines()[1])
    assert.deepEqual(modelsMarked(SECOND.email), [PLUS])

    // Without a model to name the mark is the whole account's, as noteRateLimitedAccount always made it.
    await withLogs(async () => { assert.equal(noteQuotaFrame(quotaError(), THIRD, null), true) })
    assert.deepEqual(modelsMarked(THIRD.email), ['*'], 'every model of the account')
  })

  it('noteQuotaFrame: an account without a name to mark — the line says unknown, nothing is marked, and the error does not say it was', async () => {
    const error = quotaError()
    const lines = await withLogs(async () => { assert.equal(noteQuotaFrame(error, { token: 'nobody' }, PLUS), false) })
    assert.deepEqual(lines(), [recognized('unknown')])
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0)
    assert.equal(error.accountFailureRecorded, undefined)
  })

  it('noteQuotaFrame: the code on the line is qwen’s word as a name of a counter can be made of it — nothing else reaches the journal', async () => {
    const error = new UpstreamResponseError('x', 'quota limit\n2026-12-02 10:00:00 [WARN] [ACCOUNT] forged')
    const lines = await withLogs(async () => { noteQuotaFrame(error, FIRST, PLUS) })
    assert.equal(lines()[0], `${RECOGNIZED}${FIRST.email} 的模型 ${PLUS}，code quota_limit_2026-12-02_10_00_00__WARN___ACCOUNT__forged`)
    // A long one is cut; an error without one is said as unknown — the line is written all the same, and the mark is made.
    const long = await withLogs(async () => { noteQuotaFrame(new UpstreamResponseError('x', 'x'.repeat(100)), FIRST, PLUS) })
    assert.ok(long()[0].endsWith(`code ${'x'.repeat(64)}`), long()[0])
    const codeless = new UpstreamResponseError(QUOTA_MESSAGE, 'upstream_business_error')
    delete codeless.code
    const none = await withLogs(async () => { assert.equal(noteQuotaFrame(codeless, SECOND, PLUS), true, 'known by its words') })
    assert.ok(none()[0].endsWith('code unknown'), none()[0])
    assert.deepEqual(modelsMarked(SECOND.email), [PLUS])
  })

  it('noteQuotaFrame: an error that already says its account was marked marks nobody again — the line is written all the same', async () => {
    const error = quotaError()
    error.accountFailureRecorded = true
    const lines = await withLogs(async () => { assert.equal(noteQuotaFrame(error, FIRST, PLUS), true) })
    assert.deepEqual(lines(), [recognized(FIRST.email)])
    assert.deepEqual(modelsMarked(FIRST.email), [])
  })
})

/** The error the old frame becomes in assertNoUpstreamFailure. */
function oldQuotaError(extra = {}) {
  try { assertNoUpstreamFailure({ success: false, data: { code: 'RateLimited', details: QUOTA_MESSAGE, ...extra } }, null) } catch (error) { return error }
  return null
}

// ===================================================================================
describe('/v1/chat/completions, without a stream: the quota by an error frame is asked again on another account', () => {
  it('the live frame, then the answer: the client gets the other account’s answer, and never learns there was a first one', async () => {
    plan(quota(), answer('pong'))
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200)
      assert.equal(answeredText(res), 'pong')
      assert.equal(res.body.choices[0].finish_reason, 'stop')
    })
    assert.equal(sends.length, 2, 'asked twice: once for the frame, once for the answer')
    assert.equal(sends[1].pinned, null, 'the second request names no account: the rotator takes one for the model')
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS], 'the pair that gave the frame is out of rotation')
    assert.deepEqual(modelsMarked(SECOND.email), [])
    assert.deepEqual(lines().filter(line => line.includes('quota_frame') || line.includes('额度已耗尽') || line.includes('整体重试')), [
      recognized(FIRST.email),
      marked(FIRST.email),
      BEGUN,
      delivered(1)
    ], lines().join('\n'))
    assert.equal(named(lines, FAILED).length, 0, 'no failure line: as far as the client knows there was one answer')
    assert.deepEqual(errorLines(lines), [])
  })

  it('the old word of the wall, and a frame by its words: switched the same', async () => {
    for (const [frames, code, minutes] of [
      [oldQuota(), 'RateLimited', 60],
      [oldQuota({ num: 2 }), 'RateLimited', 120],
      [[frame({ success: false, data: { details: QUOTA_MESSAGE } })], 'upstream_business_error', 60],
      [[frame({ success: false, code: 'quota_limit' })], 'quota_limit', 60]
    ]) {
      accountManager.accountRotator.reset()
      sends = []
      plan(frames, answer('pong'))
      const lines = await withLogs(async () => {
        const res = jsonRes()
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 200, JSON.stringify(res.body))
        assert.equal(answeredText(res), 'pong')
      })
      assert.equal(sends.length, 2, code)
      assert.equal(named(lines, RECOGNIZED).length, 1, lines().join('\n'))
      assert.ok(lines().includes(recognized(FIRST.email, code)), lines().join('\n'))
      assert.ok(lines().includes(marked(FIRST.email, minutes)), lines().join('\n'))
      assert.equal(named(lines, BEGUN).length, 1)
      assert.ok(lines().includes(delivered(1)), lines().join('\n'))
      assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
    }
  })

  it('with reasoning before the frame nothing was shown, so the request is asked again all the same', async () => {
    plan([thinkFrame('pong is a word'), ...quota()], answer('pong'))
    const res = jsonRes()
    await askOpenAI(res, { stream: false })
    assert.equal(res.statusCode, 200)
    assert.equal(answeredText(res), 'pong')
    assert.equal(res.body.choices[0].message.reasoning_content, undefined, 'the reasoning of the attempt that was switched away is nobody’s')
    assert.equal(sends.length, 2)
  })

  // A session qwen.ai refused (Qwen2API-27f) and the quota's error frame are two occasions, and on one request each is
  // switched by its own count: a refusal puts no mark on the account, and the frame is no refusal — the frame's switch is
  // never made as a session's, nor the other way round, and the delivery is said under the reason of the last switch,
  // with the switches of that reason alone (utils/whole-answer-retry.js#run).
  it('a session refused first, then the frame on the account that took over: a switch for each, the frame’s on the notice’s count', async () => {
    let sendsMade = 0
    responder = () => { if (sendsMade++ === 0) throw new ChatCreationError(REFUSED) }
    upstreamPlan = [{ account: SECOND, frames: quota() }, { account: THIRD, frames: answer('pong') }]
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.equal(answeredText(res), 'pong')
    })
    assert.equal(sends.length, 3, 'refused, the frame, the answer')
    assert.deepEqual(lines().filter(line => line.includes('整体重试') || line.includes('quota_frame') || line.includes('额度已耗尽')), [
      'warn REQUEST 非流式整体重试 (原因: session_refused)',
      recognized(SECOND.email),
      marked(SECOND.email),
      BEGUN,
      delivered(1)
    ], lines().join('\n'))
    assert.deepEqual(modelsMarked(FIRST.email), [], 'a refused session is not the quota: no mark of it here')
    assert.deepEqual(modelsMarked(SECOND.email), [PLUS])
    assert.deepEqual(errorLines(lines), [])
  })

  it('the frame first, then a session refused on the account that took over: delivered under the refusal’s reason, with the refusal’s one switch', async () => {
    let sendsMade = 0
    responder = () => { if (sendsMade++ === 1) throw new ChatCreationError(REFUSED) }
    upstreamPlan = [{ account: FIRST, frames: quota() }, { account: THIRD, frames: answer('pong') }]
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.equal(answeredText(res), 'pong')
    })
    assert.equal(sends.length, 3, 'the frame, refused, the answer')
    assert.deepEqual(lines().filter(line => line.includes('整体重试') || line.includes('quota_frame') || line.includes('额度已耗尽')), [
      recognized(FIRST.email),
      marked(FIRST.email),
      BEGUN,
      'warn REQUEST 非流式整体重试 (原因: session_refused)',
      'info REQUEST 非流式整体重试成功 (原因: session_refused, 1 switch)'
    ], lines().join('\n'))
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
    assert.deepEqual(modelsMarked(SECOND.email), [])
    assert.deepEqual(errorLines(lines), [])
  })

  it('refused, the frame, and no account left for the model: the client’s is the quota’s 429 with its wait — not the session’s refusal', async () => {
    let sendsMade = 0
    responder = () => { if (sendsMade++ === 0) throw new ChatCreationError(REFUSED) }
    upstreamPlan = [{ account: SECOND, frames: quota() }]
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 429, JSON.stringify(res.body))
      assert.equal(res.body.error.code, 'insufficient_quota')
      assert.equal(String(res.headers['Retry-After']), '3600')
    })
    assert.equal(sends.length, 3, 'refused, the frame, and refused by the module: no account for the model')
    assert.equal(named(lines, BEGUN).length, 1, lines().join('\n'))
    assert.equal(named(lines, 'session_refused').length, 1, lines().join('\n'))
    // The module's own line of its refusal (`模型 … 的额度在所有可用账户上已用尽`) is the real module's: the stand-in answers as it does, and says nothing.
    assert.deepEqual(errorLines(lines), [])
  })

  it('every account gives the frame: one switch per account, then the 429 of the request module — with the wait of the soonest mark', async () => {
    plan(quota(), quota(), quota())
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      // Three answers that were the frame, each asked away from; the fourth request is refused — no account for the model.
      assert.equal(res.statusCode, 429)
      assert.equal(res.body.error.type, 'insufficient_quota')
      assert.equal(res.body.error.code, 'insufficient_quota', 'the wire’s native code')
      assert.equal(res.body.error.message, "Today's limit of qwen3.7-plus is reached on every account; ask again after Retry-After, or switch to another model")
      assert.equal(String(res.headers['Retry-After']), '3600')
      assert.equal(res.body.choices, undefined, 'no answer was delivered')
    })
    assert.equal(sends.length, 4, 'the last frame is asked away from once, and the refusal ends it')
    assert.equal(named(lines, BEGUN).length, 3, lines().join('\n'))
    assert.equal(named(lines, RECOGNIZED).length, 3)
    assert.equal(named(lines, '额度已耗尽，该模型暂停轮询').length, 3, 'one mark per pair')
    assert.equal(named(lines, '整体重试成功').length, 0, 'nothing was delivered')
    assert.deepEqual(errorLines(lines), [], 'the limit is qwen’s: no error line')
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
    assert.deepEqual(modelsMarked(SECOND.email), [PLUS], 'the second pair is out of rotation too')
    assert.deepEqual(modelsMarked(THIRD.email), [PLUS])
  })

  it('the last account stands alone — the others were put out of the model before: the frame is marked, and the refusal is the client’s', async () => {
    accountManager.accountRotator.recordQuotaExhausted(SECOND.email, null, PLUS)
    accountManager.accountRotator.recordQuotaExhausted(THIRD.email, null, PLUS)
    plan(quota())
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 429)
      assert.equal(res.body.error.type, 'insufficient_quota')
    })
    assert.equal(sends.length, 2, 'asked away from once: the refusal says there is nobody')
    assert.equal(named(lines, BEGUN).length, 1)
    assert.equal(named(lines, '整体重试成功').length, 0, lines().join('\n'))
    assert.deepEqual(errorLines(lines), [], 'the limit is qwen’s: no error line')
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
  })

  it('through the real request module: every account gives the frame — three answers, three marks, then the request module’s 429', async () => {
    const qwen = stubbingQwen(() => quota())
    throughTheRealOne = true
    try {
      const lines = await withLogs(async () => {
        const res = jsonRes()
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'insufficient_quota')
        const retryAfter = Number(res.headers['Retry-After'])
        assert.ok(retryAfter > 0 && retryAfter <= HOUR, `the wait of the soonest mark: ${retryAfter} s`)
      })
      assert.equal(named(lines, BEGUN).length, 3, lines().join('\n'))
      assert.equal(named(lines, RECOGNIZED).length, 3)
      assert.equal(named(lines, '整体重试成功').length, 0)
      assert.deepEqual(errorLines(lines), [])
      assert.equal(lines().filter(line => line.includes('的额度在所有可用账户上已用尽，最早 ')).length, 1, lines().join('\n'))
    } finally {
      qwen.restore()
      throughTheRealOne = false
    }
    assert.deepEqual(qwen.calls.completions, [FIRST.email, SECOND.email, THIRD.email], 'each account asked once')
    for (const account of [FIRST, SECOND, THIRD]) assert.deepEqual(modelsMarked(account.email), [PLUS])
  })

  it('through the real request module: the second request is the rotator’s choice for the model — an account marked for ANOTHER model will do', async () => {
    // Three accounts. The second is out of qwen3.8-max only; for qwen3.7-plus it is as good as any.
    accountManager.accountRotator.recordQuotaExhausted(SECOND.email, null, MAX)
    const byToken = Object.fromEntries([FIRST, SECOND, THIRD].map(account => [account.token, account.email]))
    const completions = []
    const originalPost = axios.post
    axios.post = async (url, _payload, requestConfig) => {
      if (String(url).endsWith('/chats/new')) {
        return { status: 200, headers: {}, data: { success: true, data: { id: `chat-${completions.length}` } } }
      }
      const bearer = String(requestConfig.headers.Authorization || requestConfig.headers.authorization || '')
      const account = byToken[bearer.replace(/^Bearer /, '')]
      completions.push(account)
      // The first account gives the frame; whoever is taken next answers.
      const frames = completions.length === 1 ? quota() : answer('pong')
      return { status: 200, headers: { 'content-type': 'text/event-stream' }, data: streamOf(frames) }
    }
    throughTheRealOne = true
    try {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.equal(answeredText(res), 'pong')
    } finally {
      axios.post = originalPost
      throughTheRealOne = false
    }
    assert.deepEqual(completions, [FIRST.email, SECOND.email],
      'the first request went to the first account; the second, for the model, to the one marked only for another model')
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
    assert.deepEqual(modelsMarked(SECOND.email), [MAX], 'its own mark is untouched')
  })

  it('the frame on the compensating round: the account that answered it is marked — not the one the attempt began on — and the request is switched', async () => {
    // The first round had reasoning and no text: the handler asked once more on its own, and the rotator gave that round another
    // account. The frame came there.
    plan([thinkFrame('pong is a word'), stopFrame(), done], quota(), answer('pong'))
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.equal(answeredText(res), 'pong')
    })
    assert.equal(sends.length, 3, 'the round with no text, the compensating one, the switch')
    assert.equal(sends[1].pinned, null, 'the compensating round took an account itself')
    assert.equal(sends[2].pinned, null)
    assert.ok(lines().includes(recognized(SECOND.email)), lines().join('\n'))
    assert.ok(lines().includes(marked(SECOND.email)), lines().join('\n'))
    assert.equal(named(lines, RECOGNIZED).length, 1)
    assert.equal(named(lines, BEGUN).length, 1)
    assert.equal(named(lines, 'Agent 补偿重试失败').length, 0, 'a break it takes is no failure of the compensation to log')
    assert.deepEqual(errorLines(lines), [])
    assert.deepEqual(modelsMarked(FIRST.email), [], 'an empty answer marks nobody')
    assert.deepEqual(modelsMarked(SECOND.email), [PLUS])
    assert.deepEqual(modelsMarked(THIRD.email), [])
  })

  it('the frame from an account with no name to mark, on the compensating round: nobody is marked — least of all the account the attempt began on', async () => {
    // The pair is marked by the recognition alone, on the account that gave the frame. Where there is no name to mark it by,
    // the handler’s old line does not step in with the account of the attempt: that one gave an empty answer, not the frame.
    const scripted = () => {
      upstreamPlan = [
        { account: FIRST, frames: [thinkFrame('pong is a word'), stopFrame(), done] },
        { account: { token: 'a token and no address' }, frames: quota() },
        { account: THIRD, frames: answer('pong') }
      ]
    }
    // With a switch to make: asked again, delivered, and nobody marked.
    scripted()
    const switched = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.equal(answeredText(res), 'pong')
    })
    assert.equal(sends.length, 3)
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0, 'nobody was marked: there was no name to mark')
    assert.ok(switched().includes(recognized('unknown')), switched().join('\n'))
    assert.equal(named(switched, '额度已耗尽').length, 0, 'no mark, so no line of the rotator’s')
    assert.equal(named(switched, BEGUN).length, 1, switched().join('\n'))
    assert.ok(switched().includes(delivered(1)), switched().join('\n'))

    // Without one — the ceiling: the frame is answered the old way, and still nobody is marked: not the first account by the
    // handler’s old line, which marks the account of the attempt and did not meet this case before Qwen2API-cqe.
    setWholeAnswerRetryForTests({ switchesMax: 0 })
    try {
      sends = []
      scripted()
      const answered = await withLogs(async () => {
        const res = jsonRes()
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'insufficient_quota')
      })
      assert.equal(sends.length, 2, 'the attempt and its compensating round; the frame was not asked away from')
      assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 0, `nobody is marked: ${JSON.stringify([...accountManager.accountRotator.quotaCooldownUntil.keys()])}`)
      assert.equal(named(answered, RECOGNIZED).length, 1, answered().join('\n'))
      assert.equal(named(answered, '额度已耗尽').length, 0, 'no mark, so no line of the rotator’s')
      // The two lines the compensation's failure always wrote where no retry took it — the notice's are the same.
      assert.deepEqual(errorLines(answered), ['error CHAT Agent 补偿重试失败', `error CHAT ${FAILED}`], answered().join('\n'))
    } finally {
      setWholeAnswerRetryForTests()
    }
  })
})

// ===================================================================================
describe('the wall and the death of an attempt are counted apart, each gets what is its own', () => {
  it('the frame after a death’s whole retry: switched all the same — the request’s retry spent or not', async () => {
    responder = () => {
      if (sends.length === 1) {
        return { status: false, response: null, message: 'Unexpected status 502', failure: unclassifiedFailure(502), upstreamStatus: 502 }
      }
    }
    const lines = await withLogs(async () => {
      plan(quota(), answer('pong'))
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.equal(answeredText(res), 'pong')
    })
    assert.equal(sends.length, 3, 'the request, the whole retry, the switch')
    assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: upstream_5xx, 502)').length, 1, lines().join('\n'))
    assert.equal(named(lines, BEGUN).length, 1, lines().join('\n'))
    assert.ok(lines().includes(delivered(1)), lines().join('\n'))
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS], 'the account of the whole retry gave the frame')
    assert.deepEqual(modelsMarked(SECOND.email), [], 'the account that answered')
    // The refusal of the first request carried no account: there is nobody it could have marked.
    assert.equal(accountManager.accountRotator.quotaCooldownUntil.size, 1)
  })

  it('a death after the switch still gets the request’s one whole retry', async () => {
    plan(quota(), answer('pong'), answer('pong'))
    // The second account's answer breaks under its reader before a frame: the break is no frame, and is the whole retry's.
    upstreamPlan[1] = { account: SECOND, stream: brokenStream }
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.equal(answeredText(res), 'pong')
    })
    assert.equal(sends.length, 3, 'the request, the switch, the whole retry')
    assert.equal(named(lines, BEGUN).length, 1, lines().join('\n'))
    assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: network_error, UND_ERR_SOCKET)').length, 1, lines().join('\n'))
    assert.equal(named(lines, 'info REQUEST 非流式整体重试成功 (原因: network_error, UND_ERR_SOCKET)').length, 1, lines().join('\n'))
    assert.equal(named(lines, '整体重试成功').length, 1, lines().join('\n'))
    assert.deepEqual(errorLines(lines), [])
    assert.deepEqual(modelsMarked(SECOND.email), [], 'a break marks nobody')
  })
})

// ===================================================================================
describe('the budget is the notice’s: one count, one ceiling and one clock for the two words of the wall', () => {
  it('the notice, then the frame, then the answer: two switches of one budget — the delivered line says so', async () => {
    plan(notice(), quota(), answer('pong'))
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.equal(answeredText(res), 'pong')
    })
    assert.equal(sends.length, 3)
    assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: daily_limit_notice)').length, 1, lines().join('\n'))
    assert.equal(named(lines, BEGUN).length, 1, lines().join('\n'))
    assert.ok(lines().includes(delivered(2)), lines().join('\n'))
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
    assert.deepEqual(modelsMarked(SECOND.email), [PLUS])
  })

  it('the frame, then the notice, then the answer: the same two, said on the notice’s delivered line', async () => {
    plan(quota(), notice(), answer('pong'))
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body))
      assert.equal(answeredText(res), 'pong')
    })
    assert.equal(sends.length, 3)
    assert.equal(named(lines, BEGUN).length, 1, lines().join('\n'))
    assert.ok(lines().includes('info REQUEST 非流式整体重试成功 (原因: daily_limit_notice, 2 switches)'), lines().join('\n'))
  })

  it('the budget spent by the notice: the frame gets no switch of its own — the client’s 429 is the frame’s, as it always was', async () => {
    // One switch allowed in all. The notice took it; the frame on the account it switched to finds none — the two words are one
    // wall, and the request was already asked again for it.
    setWholeAnswerRetryForTests({ switchesMax: 1 })
    try {
      plan(notice(), quota())
      const lines = await withLogs(async () => {
        const res = jsonRes()
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'insufficient_quota')
        assert.equal(res.body.error.message, 'Qwen 上游返回业务错误', 'the frame’s own message, as the handler always wrote it')
        assert.equal(res.headers['Retry-After'], undefined, 'the frame said no wait, and none is invented')
      })
      assert.equal(sends.length, 2, 'the request and the notice’s switch; the frame was not asked away from')
      assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: daily_limit_notice)').length, 1, lines().join('\n'))
      assert.equal(named(lines, BEGUN).length, 0, lines().join('\n'))
      assert.equal(named(lines, RECOGNIZED).length, 1)
      assert.deepEqual(errorLines(lines), [`error CHAT ${FAILED}`], 'the old path: the line, then the 429')
      assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
      assert.deepEqual(modelsMarked(SECOND.email), [PLUS], 'the second pair is out of rotation all the same')
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('the budget spent by the frame: the notice gets none — the notice’s 429, as under Qwen2API-jy9', async () => {
    setWholeAnswerRetryForTests({ switchesMax: 1 })
    try {
      plan(quota(), notice())
      const lines = await withLogs(async () => {
        const res = jsonRes()
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'insufficient_quota')
        assert.equal(res.body.error.message, NOTICE, 'the notice itself: it is what qwen said')
        assert.equal(String(res.headers['Retry-After']), String(HOUR))
      })
      assert.equal(sends.length, 2)
      assert.equal(named(lines, BEGUN).length, 1, lines().join('\n'))
      assert.equal(named(lines, 'warn REQUEST 非流式整体重试 (原因: daily_limit_notice)').length, 0, lines().join('\n'))
      assert.equal(named(lines, RECOGNIZED).length, 1)
      assert.equal(errorLines(lines).length, 1, lines().join('\n'))
      assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
      assert.deepEqual(modelsMarked(SECOND.email), [PLUS])
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('a pool whose marks do not take — the ceiling of switches ends the request, not its budget of age', async () => {
    // The account that answers has no email to mark: the rotator has nobody to keep out, and every switch finds an account again.
    // The ceiling is lowered for the test; the stand-in answers the frame forty times and refuses after that.
    setWholeAnswerRetryForTests({ switchesMax: 2 })
    try {
      let answers = 0
      const accountless = { token: 'nobody-test-token' }
      responder = () => {
        answers += 1
        if (answers > 40) {
          return { status: false, response: null, message: 'no account for the model', failure: { rateLimited: true, overloaded: false, status: 429, retryAfter: HOUR } }
        }
        return { status: true, response: streamOf(quota()), currentAccount: accountless }
      }
      const lines = await withLogs(async () => {
        const res = jsonRes()
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'insufficient_quota')
        assert.equal(res.body.error.message, 'Qwen 上游返回业务错误', 'the frame’s own 429, from the handler: the ceiling reached')
        assert.equal(res.headers['Retry-After'], undefined, 'the frame said no wait, and none is invented')
      })
      assert.equal(sends.length, 3, 'the request, and two switches: the ceiling')
      assert.equal(named(lines, BEGUN).length, 2, lines().join('\n'))
      assert.equal(named(lines, '(quota_frame)：账户 unknown').length, 3, 'every answer was the frame')
      assert.deepEqual(errorLines(lines), [`error CHAT ${FAILED}`], 'the third frame is the client’s, said by the handler’s line')
      assert.ok(DAILY_LIMIT_SWITCHES_MAX >= 16, String(DAILY_LIMIT_SWITCHES_MAX), 'a ceiling that does not cut a pool short: the service runs with sixteen accounts')
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('a request older than the retry’s budget is not asked again for the frame: 429', async () => {
    let now = 1000
    setWholeAnswerRetryForTests({ now: () => now })
    try {
      responder = () => { if (sends.length === 1) now += WHOLE_ANSWER_RETRY_BUDGET_MS + 1 }
      plan(quota(), answer('pong'))
      const lines = await withLogs(async () => {
        const res = jsonRes()
        await askOpenAI(res, { stream: false })
        assert.equal(res.statusCode, 429)
        assert.equal(res.body.error.type, 'insufficient_quota')
      })
      assert.equal(sends.length, 1)
      assert.equal(named(lines, BEGUN).length, 0)
      assert.equal(named(lines, RECOGNIZED).length, 1, 'marked all the same')
      assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('the second switch is not made once the request is as old as the budget — 429', async () => {
    let now = 1000
    setWholeAnswerRetryForTests({ now: () => now })
    try {
      responder = () => { if (sends.length === 2) now += WHOLE_ANSWER_RETRY_BUDGET_MS }
      plan(quota(), quota(), answer('pong'))
      const res = jsonRes()
      await askOpenAI(res, { stream: false })
      assert.equal(res.statusCode, 429)
      assert.equal(sends.length, 2, 'the request and one switch; the second frame found the request too old')
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('wants, asked of the retry itself: true for the frame on the road that switches it, on the notice’s conditions — false on every other road', () => {
    let now = 1000
    setWholeAnswerRetryForTests({ now: () => now, switchesMax: 1 })
    try {
      const frameError = quotaError()
      const retry = createWholeAnswerRetry({ quotaFrame: true, client: { gone: () => false }, spoken: () => false })
      assert.equal(retry.wants(frameError), true)
      assert.equal(retry.wants(new DailyLimitNoticeError()), true)
      // One budget for the two: taken by the frame's switch, gone for the notice's...
      assert.equal(retry.takeNoticeSwitch(), true)
      assert.equal(retry.wants(frameError), false)
      assert.equal(retry.wants(new DailyLimitNoticeError()), false)
      // ...and the other way round.
      const otherWay = createWholeAnswerRetry({ quotaFrame: true })
      assert.equal(otherWay.wants(new DailyLimitNoticeError()), true)
      assert.equal(otherWay.takeNoticeSwitch(), true)
      assert.equal(otherWay.wants(new DailyLimitNoticeError()), false)
      assert.equal(otherWay.wants(frameError), false)

      // A retry made without `quotaFrame` — a stream's of chat.js, an agent turn's, every road of /v1/messages: the frame is
      // never its, whatever else it has.
      for (const made of [{}, { client: { gone: () => false } }, { streamed: true, spoken: () => false }, { spoken: () => false, pinned: () => false }]) {
        const other = createWholeAnswerRetry(made)
        assert.equal(other.wants(frameError), false, JSON.stringify(made))
        assert.equal(other.wants(new DailyLimitNoticeError()), true, `the notice is theirs, as it always was: ${JSON.stringify(made)}`)
      }

      // The client gone: nothing is the handler's to answer — the error goes out to the retry, whatever else is said of the request.
      assert.equal(createWholeAnswerRetry({ quotaFrame: true, client: { gone: () => true }, spoken: () => true, pinned: () => true }).wants(frameError), true)
      // Shown something already: what went out is not taken back.
      assert.equal(createWholeAnswerRetry({ quotaFrame: true, spoken: () => true }).wants(frameError), false)

      // Bound to the account of the upload: no switch without the bytes; with them the one upload switch — the request's ONE re-ask.
      assert.equal(createWholeAnswerRetry({ quotaFrame: true, pinned: () => true }).wants(frameError), false)
      const bound = createWholeAnswerRetry({ quotaFrame: true, pinned: () => true, reuploadable: () => true })
      assert.equal(bound.wants(frameError), true)
      assert.equal(bound.takeUploadSwitch(), true)
      assert.equal(bound.wants(frameError), false, 'spent: there is no third request')
      assert.equal(bound.wants(new DailyLimitNoticeError()), false)

      // The budget of age: the same one as the whole retry's.
      const young = createWholeAnswerRetry({ quotaFrame: true })
      assert.equal(young.wants(frameError), true)
      now += WHOLE_ANSWER_RETRY_BUDGET_MS
      assert.equal(young.wants(frameError), false)

      // The death's retry is untouched by the frame: `spent` is the death's own.
      const afterDeath = createWholeAnswerRetry({ quotaFrame: true })
      const died = Object.assign(new Error('other side closed'), { code: 'ECONNRESET' })
      assert.equal(afterDeath.wants(died), true)
      assert.equal(reasonFor({ broke: died }), 'network_error, ECONNRESET')
    } finally {
      setWholeAnswerRetryForTests()
    }
    assert.equal(createWholeAnswerRetry({ quotaFrame: true }).wants(quotaError()), true, 'the default ceiling is back')
  })

  it('run: a retry made with `quotaFrame` asks again for the frame; one made without it gives the frame back as it came', async () => {
    const frameError = quotaError()
    let sends = 0
    const handlers = () => ({
      send: async () => { sends += 1; return { status: true, response: {} } },
      answer: async () => { if (sends === 1) throw frameError; return true },
      refused: async () => { assert.fail('not refused: the second request answered') }
    })
    const lines = await withLogs(async () => {
      assert.equal(await createWholeAnswerRetry({ quotaFrame: true }).run(handlers()), true)
      assert.equal(sends, 2, 'asked again for the frame')
      sends = 0
      await assert.rejects(createWholeAnswerRetry().run(handlers()), error => error === frameError)
      assert.equal(sends, 1, 'no second request on a road that answers the frame by its own')
    })
    assert.equal(named(lines, BEGUN).length, 1, lines().join('\n'))
    assert.equal(named(lines, '整体重试成功').length, 1, lines().join('\n'))

    // The ceiling is asked where the switch is made, not only where the handler asks `wants`: with no switch left, the
    // frame goes back as it came — the handler's question and the retry's own are two, and each holds by itself.
    setWholeAnswerRetryForTests({ switchesMax: 1 })
    try {
      const capped = createWholeAnswerRetry({ quotaFrame: true })
      assert.equal(capped.takeNoticeSwitch(), true, 'the one switch this request has, spent before the frame')
      sends = 0
      const cappedLines = await withLogs(async () => {
        await assert.rejects(capped.run(handlers()), error => error === frameError)
      })
      assert.equal(sends, 1, 'no switch past the ceiling')
      assert.equal(named(cappedLines, BEGUN).length, 0, cappedLines().join('\n'))
      // The same with no request made yet to spend it: the age of the request, read where the switch is made.
      let old = 1000
      setWholeAnswerRetryForTests({ now: () => old, switchesMax: 1 })
      const aged = createWholeAnswerRetry({ quotaFrame: true })
      old += WHOLE_ANSWER_RETRY_BUDGET_MS
      sends = 0
      await assert.rejects(aged.run(handlers()), error => error === frameError)
      assert.equal(sends, 1, 'no switch for a request as old as the budget')
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('run: the ceilings are each their own — a switch made for a refused session neither spends nor opens one for the frame', async () => {
    const frameError = quotaError()
    /**
     * What each send does, in order: `refuses` — the send rejects with the refusal of chats/new; `frame` — its answer is
     * the frame; anything else — an answer delivered. Records what each send was given.
     */
    const scripted = steps => {
      const calls = []
      const send = async excluded => {
        calls.push([...excluded])
        if (steps[calls.length - 1] === 'refuses') throw new ChatCreationError(REFUSED)
        return { status: true, response: {} }
      }
      const answer = async () => { if (steps[calls.length - 1] === 'frame') throw frameError; return true }
      return { send, answer, calls }
    }
    const notRefused = async () => assert.fail('not refused')
    const refusedError = error => error instanceof ChatCreationError && error.code === REFUSED
    try {
      // No switch for a session at all: the refusal is the client's at once, as it was before the frame was switched.
      setWholeAnswerRetryForTests({ sessionSwitches: 0 })
      let script = scripted(['refuses', 'frame'])
      await assert.rejects(createWholeAnswerRetry({ quotaFrame: true }).run({ ...script, refused: notRefused }), refusedError)
      assert.equal(script.calls.length, 1, 'the frame is not reached')

      // A switch for the session, none for the wall: the refusal is switched, and the frame after it goes back as it came.
      setWholeAnswerRetryForTests({ sessionSwitches: 1, switchesMax: 0 })
      script = scripted(['refuses', 'frame'])
      const lines = await withLogs(async () => {
        await assert.rejects(createWholeAnswerRetry({ quotaFrame: true }).run({ ...script, refused: notRefused }), error => error === frameError)
      })
      assert.equal(script.calls.length, 2, 'the refusal switched, the frame not')
      assert.deepEqual(lines().filter(line => line.includes('整体重试')), ['warn REQUEST 非流式整体重试 (原因: session_refused)'], lines().join('\n'))

      // One of each: a second refusal past the session's ceiling is the client's, though the wall's switch is unspent...
      setWholeAnswerRetryForTests({ sessionSwitches: 1, switchesMax: 1 })
      script = scripted(['refuses', 'frame', 'refuses'])
      await assert.rejects(createWholeAnswerRetry({ quotaFrame: true }).run({ ...script, refused: notRefused }), refusedError)
      assert.equal(script.calls.length, 3, 'the ceiling is the session\'s own')
      // ...and with no second refusal the answer is delivered: the refusal's switch, then the frame's.
      script = scripted(['refuses', 'frame'])
      assert.equal(await createWholeAnswerRetry({ quotaFrame: true }).run({ ...script, refused: notRefused }), true)
      assert.deepEqual(script.calls, [[], [], []], 'refused, the frame, the answer')
    } finally {
      setWholeAnswerRetryForTests()
    }
  })
})

// ===================================================================================
describe('what is not switched, and what the client gets then', () => {
  it('a client that went away as the frame was read: not asked again, answered nothing — the pair marked, and one line saying why', async () => {
    const req = {
      body: { model: PLUS, max_tokens: 64, stream: false, messages: MESSAGES },
      enable_thinking: false, enable_web_search: false, has_tools: false, allowed_tool_names: [], upload_account: null
    }
    // The client leaves before the frame is handed to the handler: what a frame says the upstream decided is thrown all the same
    // (utils/client-gone.js#consumeWhileClientStays) — and it carries the account's bookkeeping.
    async function* gen() {
      req.aborted = true
      for (const chunk of quota()) yield Buffer.from(chunk)
    }
    const stream = gen()
    stream.on = () => stream
    upstreamPlan = [{ account: FIRST, stream: () => stream }]
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await handleChatCompletion(req, res)
      assert.equal(res.writableEnded, false, 'nothing is answered to a client that left')
      assert.equal(res.body, null)
    })
    assert.equal(sends.length, 1)
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS], 'the account answered with the frame whoever was left to read it')
    assert.ok(lines().includes(recognized(FIRST.email)), lines().join('\n'))
    assert.equal(named(lines, LEFT).length, 1, 'why no switch was made: the retry’s own line (Qwen2API-056)')
    assert.equal(named(lines, BEGUN).length, 0)
    assert.deepEqual(errorLines(lines), [], 'and nothing of it is logged as a failure')
  })

  it('a client gone and no switch left: nothing is answered to it and no error line is written — the retry’s line alone', async () => {
    // Gone outweighs the rest (as it does for the notice): the error goes out to the retry, which answers nothing. Were the
    // handler to keep it, it would log a failure and write a 429 to a client that is not there.
    setWholeAnswerRetryForTests({ switchesMax: 0 })
    try {
      const req = {
        body: { model: PLUS, max_tokens: 64, stream: false, messages: MESSAGES },
        enable_thinking: false, enable_web_search: false, has_tools: false, allowed_tool_names: [], upload_account: null
      }
      async function* gen() {
        req.aborted = true
        for (const chunk of quota()) yield Buffer.from(chunk)
      }
      const stream = gen()
      stream.on = () => stream
      upstreamPlan = [{ account: FIRST, stream: () => stream }]
      const lines = await withLogs(async () => {
        const res = jsonRes()
        await handleChatCompletion(req, res)
        assert.equal(res.writableEnded, false, 'nothing is answered to a client that left — not the 429 either')
        assert.equal(res.headersSent, false)
        assert.equal(res.body, null)
      })
      assert.equal(sends.length, 1)
      assert.deepEqual(modelsMarked(FIRST.email), [PLUS], 'marked all the same: the account answered with the frame')
      assert.equal(named(lines, LEFT).length, 1, lines().join('\n'))
      assert.equal(named(lines, BEGUN).length, 0)
      assert.deepEqual(errorLines(lines), [], lines().join('\n'))
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('a request bound to the account of its upload, without the bytes kept: not asked again — 429, the pair marked, as before', async () => {
    plan(quota())
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askOpenAI(res, { stream: false, request: { upload_account: FIRST } })
      assert.equal(res.statusCode, 429)
      assert.equal(res.body.error.type, 'insufficient_quota')
    })
    assert.equal(sends.length, 1, 'no other account can serve a request whose pictures are on the one that gave the frame')
    assert.equal(sends[0].pinned, FIRST.email)
    assert.equal(named(lines, RECOGNIZED).length, 1)
    assert.equal(named(lines, BEGUN).length, 0, lines().join('\n'))
    assert.equal(named(lines, 'daily_limit_reupload').length, 0, 'nothing was uploaded again: there are no bytes')
    assert.deepEqual(errorLines(lines), [`error CHAT ${FAILED}`])
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
  })

  it('the 429 of a frame that was not switched is the frame’s own — its message, its code on the wire, the wait qwen sent and no other', async () => {
    // What the handler always answered: the bytes are the same as before the switch existed.
    for (const [frames, message, retryAfter] of [
      [quota(), 'Qwen 上游返回业务错误', undefined],
      [oldQuota(), QUOTA_MESSAGE, undefined],
      [oldQuota({ num: 2 }), QUOTA_MESSAGE, '7200']
    ]) {
      accountManager.accountRotator.reset()
      plan(frames)
      const res = jsonRes()
      await askOpenAI(res, { stream: false, request: { upload_account: FIRST } })
      assert.equal(res.statusCode, 429)
      assert.equal(res.body.error.type, 'insufficient_quota')
      assert.equal(res.body.error.code, 'insufficient_quota')
      assert.equal(res.body.error.message, message)
      assert.equal(res.headers['Retry-After'], retryAfter, `${JSON.stringify(frames)}: a wait qwen did not send is not invented`)
    }
  })

  it('the handler asked on its own, with no retry to ask: 429 as it always was — marked once, by the recognition', async () => {
    // How tests/upstream-quota-429.test.js asks it: the handler alone has no retry to make the switch with.
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await handleNonStreamResponse(res, streamOf(quota()), false, false, PLUS, { model: PLUS, messages: MESSAGES },
        { currentAccount: FIRST })
      assert.equal(res.statusCode, 429)
      assert.equal(res.body.error.type, 'insufficient_quota')
      assert.equal(res.body.error.message, 'Qwen 上游返回业务错误')
    })
    assert.deepEqual(lines().filter(line => line.includes('额度') || line.includes('quota_frame')), [recognized(FIRST.email), marked(FIRST.email)],
      'the recognition, then the rotator’s mark — once')
    assert.equal(named(lines, '额度已耗尽').length, 1, lines().join('\n'))
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
  })
})

// ===================================================================================
describe('the other roads answer the frame as they always did — the retry is made without `quotaFrame` for them', () => {
  it('/v1/chat/completions with a stream: the frame as the first byte is a real 429, the pair marked, no switch of the whole retry', async () => {
    plan(quota(), answer('pong'))
    const lines = await withLogs(async () => {
      const res = streamRes()
      await askOpenAI(res, { stream: true })
      assert.equal(res.statusCode, 429)
      assert.equal(JSON.parse(res.output).error.type, 'insufficient_quota')
      assert.equal(openaiFrames(res.output).length, 0, 'no answer was delivered')
    })
    assert.equal(sends.length, 1)
    assert.equal(named(lines, 'error CHAT 聊天处理错误').length, 1, lines().join('\n'))
    assert.equal(named(lines, BEGUN).length, 0, lines().join('\n'))
    assert.equal(named(lines, RECOGNIZED).length, 0, 'the stream’s catch marks by its own, as it always did')
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
  })

  it('/v1/chat/completions with a stream: the frame after the first byte is the error frame in the stream, one send', async () => {
    upstreamPlan = [{ account: FIRST, frames: [answerFrame('Voy a mirar'), ...quota()] }]
    const res = streamRes()
    await askOpenAI(res, { stream: true })
    const frames = openaiFrames(res.output)
    assert.equal(frames[0].choices[0].delta.content, 'Voy a mirar')
    const errors = frames.filter(item => item.error)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].error.type, 'insufficient_quota')
    assert.equal(sends.length, 1, 'what went out cannot be taken back')
  })

  it('the agent road, with and without a stream: the runtime’s own switch inside the turn — no line of the whole retry, no recognition of this road', async () => {
    for (const stream of [true, false]) {
      accountManager.accountRotator.reset()
      sends = []
      const lines = await withLogs(async () => {
        plan(quota(), agentAnswer())
        const res = stream ? streamRes() : jsonRes()
        await askOpenAI(res, { stream, tools: true })
        const wire = stream ? res.output : JSON.stringify(res.body)
        assert.match(wire, /OK/, `${stream}: the second account’s turn is delivered`)
        assert.doesNotMatch(wire, /insufficient_quota/)
      })
      assert.equal(sends.length, 2, `${stream}: one switch of the runtime, and no whole retry`)
      assert.equal(sends[1].pinned, SECOND.email, 'the switch is bound to the replacement account')
      assert.equal(named(lines, 'Agent attempt 1/3: quota_limit; retrying with a different healthy account').length, 1, lines().join('\n'))
      assert.equal(named(lines, BEGUN).length, 0, lines().join('\n'))
      assert.equal(named(lines, RECOGNIZED).length, 0, lines().join('\n'))
      assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
      assert.deepEqual(modelsMarked(SECOND.email), [])
    }
  })

  it('the agent road, the frame on the last attempt of its budget: the 429 is the client’s — the whole retry adds no switch on top', async () => {
    const before = config.agentTurnMaxAttempts
    config.agentTurnMaxAttempts = 2
    try {
      for (const stream of [true, false]) {
        accountManager.accountRotator.reset()
        sends = []
        const lines = await withLogs(async () => {
          plan(quota(), quota(), agentAnswer())
          const res = stream ? streamRes() : jsonRes()
          await askOpenAI(res, { stream, tools: true })
          assert.match(stream ? res.output : JSON.stringify(res.body), /insufficient_quota/)
        })
        assert.equal(sends.length, 2, `${stream}: the runtime's one switch, and the attempt budget ends the turn`)
        assert.equal(named(lines, BEGUN).length, 0, `${stream}: no whole retry for the frame on this road: ${lines().join('\n')}`)
        assert.equal(named(lines, RECOGNIZED).length, 0)
      }
    } finally {
      config.agentTurnMaxAttempts = before
    }
  })

  it('/v1/messages without a stream: 429 rate_limit_error, the pair marked, one send — no switch, no line of this road', async () => {
    plan(quota(), answer('pong'))
    const lines = await withLogs(async () => {
      const res = jsonRes()
      await askAnthropic(res, { stream: false })
      assert.equal(res.statusCode, 429)
      assert.equal(res.body.error.type, 'rate_limit_error')
    })
    assert.equal(sends.length, 1)
    assert.equal(named(lines, 'error ANTHROPIC Anthropic Messages 处理错误').length, 1, lines().join('\n'))
    assert.equal(named(lines, BEGUN).length, 0, lines().join('\n'))
    assert.equal(named(lines, RECOGNIZED).length, 0, lines().join('\n'))
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
  })

  it('/v1/messages with a stream: the stream’s own switch of a mid-stream quota — one round, away from the account that gave the frame', async () => {
    plan(quota(), answer('pong'))
    const lines = await withLogs(async () => {
      const res = streamRes()
      await askAnthropic(res, { stream: true })
      const events = anthropicEvents(res.output)
      assert.equal(anthropicText(res.output), 'pong')
      assert.equal(events.filter(item => item.event === 'message_start').length, 1, 'one message')
      assert.equal(events.filter(item => item.event === 'error').length, 0)
      assert.equal(events.at(-1).event, 'message_stop')
    })
    assert.equal(sends.length, 2)
    assert.deepEqual(sends[1].excluded, [FIRST.email], 'the frame: away from the account that gave it')
    assert.equal(named(lines, 'mid_stream_quota code=quota_limit').length, 1, lines().join('\n'))
    assert.equal(named(lines, BEGUN).length, 0, lines().join('\n'))
    assert.equal(named(lines, RECOGNIZED).length, 0, lines().join('\n'))
    assert.deepEqual(modelsMarked(FIRST.email), [PLUS])
  })
})
