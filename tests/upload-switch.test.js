// The upload switch: a request bound to the account of its upload meets qwen's daily-limit notice on that account —
// the same pictures are uploaded again on the next account that has no mark for the model, and the request is made
// there, once (Qwen2API-h4n).
//
// Why: since Qwen2API-fjk such a request is served by the account its pictures went up from and no other, and since
// Qwen2API-0mj no switch is made for it — so the notice on that account was the client's: on prod, 01.12.2026
// 01:10:06 UTC, 429 insufficient_quota to wait an hour for, with other accounts free for the model.
//
// The bytes are the point. The upload sends them from the application (utils/upload.js#uploadFileToQwenOss), decoded
// from the client's data URI (utils/chat-helpers.js#normalizeMediaContentItem); by the time the notice comes they are
// in no message — the body has held the links alone since the middleware. So every upload is kept with its bytes
// (`req.uploads`, `built.uploads`), and the switch is made from that: without the bytes nothing changes.
//
// Driven through the real middleware, the real rotator and the controllers as they are, with what leaves the
// process answered by the test — the upload and the chat request. Every road: /v1/chat/completions with and without
// a stream, with and without tools; /v1/messages with and without a stream. The switches the agent runtime and the
// Anthropic stream make inside their own turn and stream are made through the same `rehome`.
//
// Same header as tests/upload-account.test.js: without API_KEY the startup cuts the process before the runner
// reports, and without DATA_SAVE_MODE=none account.js would try a real login on import. The origins are a closed
// loopback port: nothing here can leave.
process.env.QWEN_CHAT_PROXY_URL = 'http://127.0.0.1:9'
process.env.QWEN_CLI_PROXY_URL = 'http://127.0.0.1:9'
process.env.API_KEY = 'upload-switch-test-key'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = false
process.env.PROXY_URL = ''
process.env.CHAT_RETRY_COUNT = '0'
process.env.CHAT_RETRY_BACKOFF_MS = '0'
process.env.COMPLETIONS_TRANSPORT = 'axios'

const { test, describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Readable } = require('node:stream')

const accountManager = require('../src/utils/account')
const modelsMap = require('../src/models/models-map.js')
modelsMap.getLatestModels = async () => { throw new Error('offline test: no model fetch') }
const AccountRotator = require('../src/utils/account-rotator')
const axios = require('axios')
const uploadModule = require('../src/utils/upload.js')
const requestModule = require('../src/utils/request.js')
const browserEgress = require('../src/utils/browser-egress.js')
const config = require('../src/config')
const { resetChatChallengeBreaker, ChatCreationError, DailyLimitNoticeError } = require('../src/utils/upstream-error')
const { ClientGoneError } = require('../src/utils/client-gone')
const { setWholeAnswerRetryForTests, WHOLE_ANSWER_RETRY_BUDGET_MS, createWholeAnswerRetry } = require('../src/utils/whole-answer-retry')
const { uploadAgain, withLinks } = require('../src/utils/upload-switch')
const { runOpenAIAgentTurn } = require('../src/utils/openai-agent-runtime')
const { logger } = require('../src/utils/logger')

// The controllers capture these when they are first required: the stubs go in before, stay for the whole file,
// and each test reads what they were asked.
let uploads = []
let sent = []
// What the request module's stand-in answers, when a test scripts it — by the call's number and the account it named.
let responder = null
// What the upload's stand-in does beyond recording, when a test scripts it.
let uploadHook = null
uploadModule.uploadFileToQwenOss = async (buffer, filename, token, account, options = {}) => {
  const upload = { account, filename, bytes: buffer.length, options, content: buffer.toString() }
  uploads.push(upload)
  if (uploadHook) return uploadHook(upload)
  return { status: 200, file_url: `https://files.example.invalid/${uploads.length}.png`, file_id: `file-${uploads.length}` }
}
requestModule.sendChatRequest = async (body, options) => {
  const call = { body, options, number: sent.length + 1 }
  sent.push(call)
  if (responder) {
    const answer = await responder(call)
    if (answer !== undefined) return answer
  }
  return { status: false, response: null }
}

const { processRequestBody } = require('../src/middlewares/chat-middleware.js')
const { handleChatCompletion } = require('../src/controllers/chat.js')
const { handleAnthropicMessages } = require('../src/controllers/anthropic.js')
const { imgCacheManager } = require('../src/utils/chat-helpers.js')

const MODEL = 'qwen-upload-switch'
const NOTICE = "You've reached today's Qwen3.8-Max limit. Upgrade your membership or switch to another model above to continue."
const HOUR = 60 * 60
// The three accounts of the pool, as the rotator holds them.
let FIRST
let SECOND
let THIRD
// A picture the cache has never seen: one more, each time asked for.
let pictures = 0
const pictureBytes = () => Buffer.from(`picture ${++pictures}`)
const picture = () => `data:image/png;base64,${pictureBytes().toString('base64')}`
const video = () => `data:video/mp4;base64,${Buffer.from('a video').toString('base64')}`

// --- frames --------------------------------------------------------------------------------

const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
const answerFrame = content => frame({ choices: [{ delta: { phase: 'answer', content, status: null }, finish_reason: null }] })
const stopFrame = () => frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
const done = 'data: [DONE]\n\n'
/** qwen's notice, as a whole answer says it; then the end of the answer. */
const notice = () => [answerFrame(NOTICE), stopFrame(), done]
const answer = content => [answerFrame(content), stopFrame(), done]
/** A turn the agent gate accepts: its final answer in the wrapper. */
const turn = () => answer('<agent_final>pong</agent_final>')

function streamOf(chunks) {
  async function* gen() { for (const chunk of chunks) yield Buffer.from(chunk) }
  const stream = gen()
  stream.on = () => stream
  return stream
}
/** An answer that breaks under its reader after its first frame — the relay's word on it (browser-egress.js#relayFailure). */
const brokenStream = () => {
  async function* gen() {
    yield Buffer.from(answerFrame('po'))
    throw Object.assign(new Error('signin-worker egress: egress_failed'), { code: 'ECONNRESET', workerCode: 'egress_failed' })
  }
  const stream = gen()
  stream.on = () => stream
  return stream
}
const openaiFrames = output => String(output).split('\n\n')
  .map(block => /(?:^|\n)?data: ([\s\S]+)/.exec(block))
  .filter(match => match && match[1].trim() !== '[DONE]')
  .map(match => JSON.parse(match[1]))
const openaiText = output => openaiFrames(output).map(item => item.choices?.[0]?.delta?.content || '').join('')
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

// --- requests and responses, as the handlers get them ------------------------------------------------

/**
 * A request as the handlers get it from Express, and the ways its client can go
 * (tests/client-gone.test.js).
 */
const liveRequest = (extra = {}) => {
  let address = { address: '127.0.0.1', family: 'IPv4', port: 42424 }
  const socket = Object.assign(new EventEmitter(), { destroyed: false, address: () => address })
  const req = Object.assign(new EventEmitter(), { socket, aborted: false }, extra)
  req.leave = () => { address = null }
  return req
}

/**
 * A response that says only what Bun says — as in tests/client-gone.test.js.
 */
const bunResponse = () => ({
  output: '',
  body: null,
  headers: {},
  headersSent: false,
  writableEnded: false,
  statusCode: 200,
  set(headers, value) {
    if (typeof headers === 'string') this.headers[headers] = value
    else Object.assign(this.headers, headers)
    return this
  },
  status(code) { this.statusCode = code; return this },
  write(chunk) { this.headersSent = true; this.output += chunk; return true },
  end(chunk = '') {
    if (chunk) this.output += chunk
    this.writableEnded = true
  },
  json(payload) {
    this.body = payload
    this.output = JSON.stringify(payload)
    this.headersSent = true
    this.writableEnded = true
    return this
  }
})

/** The request through the middleware of /v1/chat/completions, as the route has it. */
const throughMiddleware = async requestBody => {
  const req = liveRequest({ body: requestBody })
  const res = bunResponse()
  let passed = false
  await processRequestBody(req, res, () => { passed = true })
  assert.equal(passed, true, `the middleware let the request through: ${res.output}`)
  return { req, res }
}
/** A request of /v1/chat/completions with one picture and a question. */
const withPicture = (extra = {}) => ({ model: MODEL, messages: [{ role: 'user', content: [
  { type: 'text', text: 'What is on it?' },
  { type: 'image_url', image_url: { url: picture() } }
] }], ...extra })
/** The same on /v1/messages: its request builder uploads the picture itself. */
const anthropicBody = (extra = {}) => ({ model: MODEL, max_tokens: 32, messages: [{ role: 'user', content: [
  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pictureBytes().toString('base64') } },
  { type: 'text', text: 'What is on it?' }
] }], ...extra })
const TOOLS = [{ type: 'function', function: { name: 'get_time', description: 'What time is it?', parameters: { type: 'object', properties: {} } } }]
// The same tool as /v1/messages names it.
const ANTHROPIC_TOOLS = [{ name: 'get_time', description: 'What time is it?', input_schema: { type: 'object', properties: {} } }]

const modelsMarked = email => [...(accountManager.accountRotator.quotaCooldownUntil.get(email)?.keys() || [])]
const linksOf = body => (JSON.stringify(body).match(/https:\/\/files\.example\.invalid\/\d+\.png/g) || []).sort()

test.before(async () => {
  await accountManager._initPromise
  // qwen.ai is never contacted: a direct call only goes where a test says it may.
  const realPost = axios.post
  const realGet = axios.get
  axios.post = async url => { throw new Error(`offline test: no direct POST to ${url}`) }
  axios.get = async url => { throw new Error(`offline test: no direct GET to ${url}`) }
  const realCompletions = browserEgress.postCompletions
  const realPageAnswer = browserEgress.egressJson
  browserEgress.postCompletions = async context => {
    const stream = new Readable({ read() {} })
    stream.push(null)
    return { status: 200, statusText: 'OK', headers: {}, data: stream }
  }
  browserEgress.egressJson = async context => { throw new Error(`offline test: no whole-answer call to ${context.url}`) }
  test.after(() => {
    axios.post = realPost
    axios.get = realGet
    browserEgress.postCompletions = realCompletions
    browserEgress.egressJson = realPageAnswer
    accountManager.destroy()
  })
})

test.beforeEach(() => {
  FIRST = { email: 'first@example.invalid', token: 'upload-switch-first-token' }
  SECOND = { email: 'second@example.invalid', token: 'upload-switch-second-token' }
  THIRD = { email: 'third@example.invalid', token: 'upload-switch-third-token' }
  accountManager.accountRotator = new AccountRotator()
  accountManager.accountRotator.setAccounts([FIRST, SECOND, THIRD])
  accountManager.accountTokens = [FIRST, SECOND, THIRD]
  accountManager.isInitialized = true
  uploads = []
  sent = []
  responder = null
  uploadHook = null
  imgCacheManager.clear()
  config.chatCreationTransport = 'browser'
  config.completionsTransport = 'browser'
  resetChatChallengeBreaker()
  setWholeAnswerRetryForTests()
})
test.afterEach(() => { setWholeAnswerRetryForTests() })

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
const REUPLOADED = 'warn UPLOAD 附件重新上传 (daily_limit_reupload)：1 个文件（'
const BEGUN = 'warn REQUEST 非流式整体重试 (原因: daily_limit_reupload)'
const DELIVERED = 'info REQUEST 非流式整体重试成功 (原因: daily_limit_reupload)'

/**
 * The request module's answers by call: the first account gives the notice; the second — the account it is asked on —
 * answers `second` (a turn the gate accepts, unless a test says other). Either may be given as the frames or as
 * a function making them.
 */
const noticeThenAnswer = (second = turn, first = notice) => {
  const frames = given => (typeof given === 'function' ? given() : given)
  responder = async call => ({
    status: true, currentAccount: call.options.currentAccount,
    response: streamOf(call.number === 1 ? frames(first) : frames(second))
  })
}

// ===================================================================================
describe('what a request keeps of its uploads', () => {
  it('every upload is kept with its decoded bytes, its type, its name and its link — and let go when the request is over', async () => {
    const { req, res } = await throughMiddleware(withPicture())
    assert.equal(req.uploads.length, 1)
    const [kept] = req.uploads
    assert.equal(kept.mediaType, 'image')
    assert.equal(kept.mimeType, 'image/png')
    assert.match(kept.filename, /^[0-9a-f-]{36}\.png$/)
    assert.equal(kept.url, 'https://files.example.invalid/1.png')
    assert.equal(kept.bytes.toString(), uploads[0].content, 'the bytes the upload sent')
    assert.equal(uploads[0].account, FIRST)

    await handleChatCompletion(req, res)

    assert.equal(req.uploads, null, 'nobody\'s now')
  })

  it('a picture the cache answers is no upload of the request\'s: nothing is kept, and no account is taken', async () => {
    const body = withPicture()
    await throughMiddleware(body)
    const { req } = await throughMiddleware(body)

    assert.equal(req.uploads.length, 0)
    assert.equal(req.upload_account, null)
    assert.equal(uploads.length, 1, 'uploaded once, by the first request')
  })

  it('/v1/messages: the same through its own request builder', async () => {
    const req = liveRequest({ body: anthropicBody() })
    await handleAnthropicMessages(req, bunResponse())

    assert.equal(uploads.length, 1)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].options.currentAccount, FIRST, 'bound to the account of the upload')
  })
})

// ===================================================================================
describe('the switch itself: utils/upload-switch.js', () => {
  const entry = () => ({ mediaType: 'image', mimeType: 'image/png', filename: 'a.png', bytes: Buffer.from('the bytes'), url: 'https://files.example.invalid/old.png' })
  const notice = () => new DailyLimitNoticeError()

  it('withLinks: every link of the uploads stands as the one of its upload again, deep in the body, and nothing else moves', () => {
    const body = {
      stream: false, model: 'm', timestamp: 1700000000,
      messages: [{ id: null, role: 'user', content: [{ type: 'text', text: 'the old link in prose: https://files.example.invalid/old.png' }, { type: 'video', video: 'https://files.example.invalid/old.png' }], files: [{ type: 'image', image: 'https://files.example.invalid/old.png' }] }],
      kept: 'https://files.example.invalid/other.png'
    }
    const out = withLinks(body, new Map([['https://files.example.invalid/old.png', 'https://files.example.invalid/new.png']]))
    // A link is an address the store made for this upload: where the body holds it, and only there — whole —, it is
    // replaced, as deep as the body goes. The same address inside a text of the client's is a word, and stays.
    assert.deepEqual(out.messages[0].files, [{ type: 'image', image: 'https://files.example.invalid/new.png' }])
    assert.equal(out.messages[0].content[1].video, 'https://files.example.invalid/new.png')
    assert.equal(out.messages[0].content[0].text, 'the old link in prose: https://files.example.invalid/old.png')
    assert.equal(out.kept, 'https://files.example.invalid/other.png')
    assert.equal(out.timestamp, 1700000000)
    assert.equal(body.messages[0].files[0].image, 'https://files.example.invalid/old.png', 'the body it was given is not touched')
    assert.equal(withLinks(null, new Map()), null)
    assert.equal(withLinks(7, new Map()), 7)
  })

  it('nothing kept: null, one line, and no account is taken', async () => {
    const lines = await withLogs(async () => {
      assert.equal(await uploadAgain({ uploads: [], account: FIRST, model: MODEL }, notice()), null)
      assert.equal(await uploadAgain({ uploads: null, account: FIRST, model: MODEL }, notice()), null)
      // Kept, but without bytes or a link: nothing to upload.
      assert.equal(await uploadAgain({ uploads: [{ url: 'https://x/1.png', bytes: Buffer.alloc(0) }], account: FIRST, model: MODEL }, notice()), null)
    })
    assert.deepEqual(lines(), [
      'warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: nothing_kept)',
      'warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: nothing_kept)',
      'warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: nothing_kept)'
    ])
    assert.equal(accountManager.getAccount(), FIRST, 'the rotator was asked for nothing')
  })

  it('the client already gone: ClientGoneError before any account is taken or anything uploaded', async () => {
    await assert.rejects(
      uploadAgain({ uploads: [entry()], account: FIRST, model: MODEL, client: { gone: () => true } }, notice()),
      error => error instanceof ClientGoneError)
    assert.deepEqual(uploads, [])
    assert.equal(accountManager.getAccount(), FIRST, 'the rotator was asked for nothing')
  })

  it('the client goes away while the upload is out, and the upload fails for its own reasons too: the client\'s leaving, not the failure', async () => {
    const client = { gone: () => false }
    uploadHook = async () => { client.gone = () => true; throw new Error('the store did not answer') }
    await assert.rejects(
      uploadAgain({ uploads: [entry()], account: FIRST, model: MODEL, client }, notice()),
      error => error instanceof ClientGoneError)
  })

  it('no account for the model: the notice carries the wait of the soonest mark where every account is out for the quota', async () => {
    // As the request finds the pool: the account that gave the notice was marked as the notice was read.
    accountManager.accountRotator.recordQuotaExhausted(FIRST.email, HOUR, MODEL)
    accountManager.accountRotator.recordQuotaExhausted(SECOND.email, 600, MODEL)
    accountManager.accountRotator.recordQuotaExhausted(THIRD.email, 1200, MODEL)
    const error = notice()
    const lines = await withLogs(async () => {
      assert.equal(await uploadAgain({ uploads: [entry()], account: FIRST, model: MODEL }, error), null)
    })
    assert.deepEqual(uploads, [], 'nothing is uploaded')
    assert.equal(error.details.retryAfterSeconds <= 600, true, `the wait of the soonest mark, not the notice's hour: ${JSON.stringify(error.details)}`)
    assert.ok(named(lines, 'warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: no_account)').length === 1, lines().join('\n'))
    assert.ok(named(lines, 'warn REQUEST 模型 qwen-upload-switch 的额度在所有可用账户上已用尽，最早 ').length === 1, lines().join('\n'))
  })

  it('no account, but not for the quota\'s sake: the notice as it is, the hour of it', async () => {
    // The other accounts are out of rotation for failures, not for the model's limit.
    accountManager.accountRotator.recordFailure(SECOND.email, 'ETIMEDOUT')
    accountManager.accountRotator.recordFailure(SECOND.email, 'ETIMEDOUT')
    accountManager.accountRotator.recordFailure(SECOND.email, 'ETIMEDOUT')
    accountManager.accountRotator.recordFailure(THIRD.email, 'ETIMEDOUT')
    accountManager.accountRotator.recordFailure(THIRD.email, 'ETIMEDOUT')
    accountManager.accountRotator.recordFailure(THIRD.email, 'ETIMEDOUT')
    const error = notice()
    await withLogs(async () => {
      assert.equal(await uploadAgain({ uploads: [entry()], account: FIRST, model: MODEL }, error), null)
    })
    assert.equal(error.details.retryAfterSeconds, undefined)
    assert.deepEqual(error.details, { waitHours: 1 })
  })

  it('the account of the upload is passed over by its name: a copy of it is not the next account, unmarked and least recently used as it is', async () => {
    // The three accounts used in turn: the first is now the least recently used, and the rotator would hand it back.
    assert.equal(accountManager.getAccount(), FIRST)
    assert.equal(accountManager.getAccount(), SECOND)
    assert.equal(accountManager.getAccount(), THIRD)
    const moved = await uploadAgain({ uploads: [entry()], account: { ...FIRST }, model: MODEL }, notice())
    assert.equal(moved.account, SECOND, 'the next one used after it')
  })

  it('the same account back — one without a name to pass it over by — is no next account: nothing is uploaded', async () => {
    const nameless = { token: 'a-token-and-no-address' }
    accountManager.accountTokens = [nameless]
    accountManager.accountRotator.reset()
    accountManager.accountRotator.setAccounts([nameless])
    const lines = await withLogs(async () => {
      assert.equal(await uploadAgain({ uploads: [entry()], account: nameless, model: MODEL }, notice()), null)
    })
    assert.deepEqual(uploads, [])
    assert.deepEqual(lines(), ['warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: no_account)'])
  })

  it('an upload that answers no link is no upload: null, and the switch\'s own word', async () => {
    for (const answered of [{ status: 200 }, { status: 200, file_url: '' }, { status: 200, file_url: 42 }, null]) {
      uploads.length = 0
      uploadHook = () => answered
      const lines = await withLogs(async () => {
        assert.equal(await uploadAgain({ uploads: [entry()], account: FIRST, model: MODEL }, notice()), null, JSON.stringify(answered))
      })
      assert.deepEqual(lines(), ['warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: upload_failed)'])
    }
  })

  it('the name of the upload again ends as the type says — else as the name said — else as the kind does', async () => {
    // The ending is taken as the first upload takes it (chat-helpers.js#normalizeMediaContentItem): the second part
    // of the MIME pair, image/jpeg → .jpeg. Where the type is not a MIME pair, the ending of the first name stands;
    // where that has none either, the kind's stand-in does.
    await withLogs(async () => {
      await uploadAgain({
        uploads: [
          { ...entry(), mimeType: 'image/jpeg', filename: 'photo', url: 'https://files.example.invalid/a.png' },
          { ...entry(), mimeType: '', filename: 'clip.webm', mediaType: 'video', url: 'https://files.example.invalid/b.png' },
          { ...entry(), mimeType: '', filename: 'blob', mediaType: 'video', url: 'https://files.example.invalid/c.png' },
          { ...entry(), mimeType: '', filename: 'blob', mediaType: 'image', url: 'https://files.example.invalid/d.png' }
        ],
        account: FIRST, model: MODEL
      }, notice())
    })
    assert.deepEqual(uploads.map(call => call.filename.split('.').pop()), ['jpeg', 'webm', 'mp4', 'png'])
    for (const call of uploads) assert.match(call.filename, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.\w+$/)
  })

  it('done: the bytes uploaded on the next account, one line with the count, the list emptied, and the body with the new links', async () => {
    const uploadsOf = [entry(), { ...entry(), bytes: Buffer.from('the same link twice') }, { ...entry(), url: 'https://files.example.invalid/two.png', bytes: Buffer.from('another') }]
    const lines = await withLogs(async () => {
      const moved = await uploadAgain({ uploads: uploadsOf, account: FIRST, model: MODEL }, notice())
      assert.equal(moved.account, SECOND)
      assert.deepEqual(linksOf(moved.body({ files: [{ image: 'https://files.example.invalid/old.png' }, { image: 'https://files.example.invalid/two.png' }] })),
        ['https://files.example.invalid/1.png', 'https://files.example.invalid/2.png'])
    })
    // One upload per link: the second entry of the first link is not uploaded again.
    assert.deepEqual(uploads.map(call => [call.account.email, call.content, call.filename.split('.').pop()]), [
      [SECOND.email, 'the bytes', 'png'], [SECOND.email, 'another', 'png']
    ])
    assert.match(uploads[0].filename, /^[0-9a-f-]{36}\.png$/)
    assert.equal(uploadsOf.length, 0, 'the request\'s old uploads are nobody\'s now')
    assert.deepEqual(lines(), ['warn UPLOAD 附件重新上传 (daily_limit_reupload)：2 个文件（16 字节）上传到账户 second@example.invalid，请求改在该账户上进行'])
  })
})

// ===================================================================================
describe('the retry alone (utils/whole-answer-retry.js): the notice of a bound request goes through rehome', () => {
  const NOTICE_ERROR = () => new DailyLimitNoticeError()
  /** A send whose answer is read by `read` — a function throwing as the read of the answer ended. */
  const attempt = (read, account = FIRST) => async () => ({ status: true, currentAccount: account, response: { read } })
  const readThrowing = error => async () => { throw error }
  const runOf = (retry, rehome, send) => retry.run({
    send, answer: async upstream => upstream.response.read(), refused: async () => assert.fail('not refused'), rehome
  })

  it('rehome answers an object: the request is asked again — once — and the delivered line says the reason', async () => {
    const bodies = []
    const retry = createWholeAnswerRetry({ pinned: () => true, reuploadable: () => true })
    let reads = 0
    const send = async body => {
      bodies.push(body)
      return { status: true, currentAccount: SECOND, response: { read: async () => { reads += 1; if (reads === 1) throw NOTICE_ERROR() } } }
    }
    const lines = await withLogs(async () => {
      assert.equal(await retry.run({ send, answer: async upstream => (await upstream.response.read(), true), refused: async () => assert.fail('not refused'),
        rehome: async () => ({ account: SECOND, body: { again: true } }) }), true)
    })
    assert.equal(reads, 2)
    assert.equal(bodies.length, 2)
    assert.deepEqual(lines(), [BEGUN, DELIVERED])
    assert.equal(retry.takeUploadSwitch(), false, 'once a request')
  })

  it('rehome answers null: the notice is thrown back as it came, and no line of a re-ask is written', async () => {
    const retry = createWholeAnswerRetry({ pinned: () => true, reuploadable: () => true })
    const lines = await withLogs(async () => {
      await assert.rejects(runOf(retry, async () => null, attempt(readThrowing(NOTICE_ERROR()))), error => error instanceof DailyLimitNoticeError)
    })
    assert.deepEqual(lines(), [])
    assert.equal(retry.takeUploadSwitch(), false, 'taken before the upload, and stays spent')
  })

  it('rehome throws the client\'s leaving: let out as it is', async () => {
    const retry = createWholeAnswerRetry({ pinned: () => true, reuploadable: () => true })
    await assert.rejects(runOf(retry, async () => { throw new ClientGoneError() }, attempt(readThrowing(NOTICE_ERROR()))), error => error instanceof ClientGoneError)
  })

  it('rehome throws anything else — a bug of the application\'s: said once, and the notice is still the client\'s, not the bug', async () => {
    const retry = createWholeAnswerRetry({ pinned: () => true, reuploadable: () => true })
    const lines = await withLogs(async () => {
      await assert.rejects(runOf(retry, async () => { throw new TypeError('a bug') }, attempt(readThrowing(NOTICE_ERROR()))), error => error instanceof DailyLimitNoticeError)
    })
    assert.deepEqual(lines(), ['error UPLOAD 附件重新上传出错 (daily_limit_reupload)'])
  })

  it('without rehome, or without the bytes, a bound request is not asked again: the notice as it came, and no switch spent', async () => {
    for (const retry of [createWholeAnswerRetry({ pinned: () => true, reuploadable: () => true }), createWholeAnswerRetry({ pinned: () => true })]) {
      let asked = 0
      const send = async () => { asked += 1; return { status: true, currentAccount: FIRST, response: { read: readThrowing(NOTICE_ERROR()) } } }
      await assert.rejects(runOf(retry, null, send), error => error instanceof DailyLimitNoticeError)
      assert.equal(asked, 1)
      assert.equal(retry.takeNoticeSwitch(), true, 'not one of the notice\'s switches either')
    }
  })

  it('wants: a bound request with its bytes lets the notice out to the retry while it has the switch, and not once it is spent', async () => {
    const retry = createWholeAnswerRetry({ pinned: () => true, reuploadable: () => true })
    assert.equal(retry.wants(NOTICE_ERROR()), true)
    assert.equal(retry.takeUploadSwitch(), true)
    assert.equal(retry.wants(NOTICE_ERROR()), false, 'the switch was taken: the notice is the handler\'s to answer')
    assert.equal(createWholeAnswerRetry({ pinned: () => true }).wants(NOTICE_ERROR()), false, 'no bytes kept: as under Qwen2API-0mj')
    assert.equal(createWholeAnswerRetry({ reuploadable: () => true }).wants(NOTICE_ERROR()), true, 'a request not bound: the notice\'s own switch, as before')
  })
})

// ===================================================================================
describe('/v1/chat/completions: the notice on the account of the upload', () => {
  for (const stream of [false, true]) {
    it(`${stream ? 'with a stream' : 'without a stream'}: the picture is uploaded again on the next account, the request is made there, and the answer is the client's`, async () => {
      noticeThenAnswer(answer('pong'))
      const { req, res } = await throughMiddleware(withPicture({ stream }))
      const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

      assert.equal(res.statusCode, 200, res.output)
      assert.equal(stream ? openaiText(res.output) : res.body.choices[0].message.content, 'pong')
      assert.doesNotMatch(res.output, /reached today/)
      assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email], 'once on each account')
      assert.equal(uploads[1].content, uploads[0].content, 'the same bytes')
      assert.equal(sent.length, 2)
      assert.equal(sent[0].options.currentAccount, FIRST)
      assert.equal(sent[1].options.currentAccount, SECOND, 'the request is that account\'s now')
      assert.deepEqual(linksOf(sent[0].body), ['https://files.example.invalid/1.png'])
      assert.deepEqual(linksOf(sent[1].body), ['https://files.example.invalid/2.png'], 'the body carries the links of the upload again')
      assert.deepEqual(modelsMarked(FIRST.email), [MODEL], 'the pair that gave the notice is marked')
      assert.deepEqual(modelsMarked(SECOND.email), [], 'and the account that answered is not')
      assert.equal(req.upload_account, SECOND)
      assert.equal(req.uploads, null, 'the old uploads are let go with the request')
      const begun = stream ? 'warn REQUEST 流式整体重试 (原因: daily_limit_reupload)' : BEGUN
      const delivered = stream ? 'info REQUEST 流式整体重试成功 (原因: daily_limit_reupload)' : DELIVERED
      assert.ok(named(lines, REUPLOADED).length === 1, lines().join('\n'))
      assert.ok(named(lines, begun).length === 1, lines().join('\n'))
      assert.ok(named(lines, delivered).length === 1, lines().join('\n'))
      assert.equal(named(lines, '(daily_limit_notice)：账户').length, 1, 'the recognition of the notice, once: the retry\'s own line carries another word')
      assert.equal(lines().filter(line => line.startsWith('error ')).length, 0, lines().join('\n'))
    })
  }

  it('two pictures and a video: each uploaded again, each link replaced where it stood', async () => {
    noticeThenAnswer(answer('pong'))
    const { req, res } = await throughMiddleware({ model: MODEL, messages: [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: picture() } },
      { type: 'text', text: 'What is on them?' },
      { type: 'image_url', image_url: { url: picture() } },
      { type: 'video_url', video_url: { url: video() } }
    ] }] })
    await handleChatCompletion(req, res)

    assert.equal(res.statusCode, 200, res.output)
    const first = sent[0].body.messages[0]
    // Images travel in files[], the video stays in content[] (utils/chat-helpers.js#extractMediaToFiles).
    assert.equal(first.files.length, 2)
    assert.equal(first.content.filter(item => item.type === 'video').length, 1)
    assert.deepEqual(linksOf(sent[0].body), ['https://files.example.invalid/1.png', 'https://files.example.invalid/2.png', 'https://files.example.invalid/3.png'])
    assert.deepEqual(linksOf(sent[1].body), ['https://files.example.invalid/4.png', 'https://files.example.invalid/5.png', 'https://files.example.invalid/6.png'])
    const second = sent[1].body.messages[0]
    assert.equal(second.files.length, 2)
    assert.equal(second.content.filter(item => item.type === 'video').length, 1)
    assert.deepEqual(second.files.map(item => item.url), ['https://files.example.invalid/4.png', 'https://files.example.invalid/5.png'])
    assert.equal(second.content.find(item => item.type === 'video').video, 'https://files.example.invalid/6.png')
    assert.equal(second.content.find(item => item.type === 'text').text.includes('What is on them?'), true)
  })

  it('in a conversation: the picture of the last message is uploaded again, and the chat is made on the account of that upload', async () => {
    // The last message is not the only one: the pictures go up through the other branch of parserMessages.
    noticeThenAnswer(answer('pong'))
    const { req, res } = await throughMiddleware({ model: MODEL, messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hello — what shall we look at?' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: picture() } }, { type: 'text', text: 'What is on it?' }] }
    ] })
    await handleChatCompletion(req, res)

    assert.equal(res.statusCode, 200, res.output)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
    assert.equal(sent.length, 2)
    assert.equal(sent[1].options.currentAccount, SECOND)
    assert.deepEqual(linksOf(sent[0].body), ['https://files.example.invalid/1.png'])
    assert.deepEqual(linksOf(sent[1].body), ['https://files.example.invalid/2.png'])
    assert.match(sent[1].body.messages[0].content, /What is on it\?/, 'the envelope of the conversation travels as it was')
  })

  it('the next account is taken for the model: one marked for it is passed over, the third is taken', async () => {
    accountManager.accountRotator.recordQuotaExhausted(SECOND.email, null, MODEL)
    noticeThenAnswer(answer('pong'))
    const { req, res } = await throughMiddleware(withPicture())
    await handleChatCompletion(req, res)

    assert.equal(res.statusCode, 200, res.output)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, THIRD.email])
    assert.equal(sent[1].options.currentAccount, THIRD)
    assert.deepEqual(modelsMarked(SECOND.email), [MODEL], 'its own mark is untouched')
  })

  it('a picture the cache answers binds nobody: the notice is switched as any request\'s is, and nothing is uploaded again', async () => {
    const body = withPicture()
    await throughMiddleware(body)
    const { req, res } = await throughMiddleware(body)
    assert.equal(req.upload_account, null, 'the cache answered: no account was taken')
    noticeThenAnswer(answer('pong'))
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 200, res.output)
    assert.equal(uploads.length, 1, 'the first request\'s, alone')
    assert.equal(sent.length, 2)
    assert.equal('currentAccount' in sent[1].options, false, 'the rotator took the second account itself')
    assert.ok(named(lines, 'warn REQUEST 非流式整体重试 (原因: daily_limit_notice)').length === 1, lines().join('\n'))
    assert.equal(named(lines, 'daily_limit_reupload').length, 0, lines().join('\n'))
  })

  for (const stream of [false, true]) {
    it(`${stream ? 'with a stream' : 'without a stream'}: after the switch the request is the second account's — its handler's own resend names it, with the links of the upload again`, async () => {
      // An answer of reasoning alone on the second account: the empty-output compensation (chat.js) is sent once more —
      // on the account the request is on now, as the pin says it must (Qwen2API-q9r), and with its pictures.
      const reasoning = [frame({ choices: [{ delta: { phase: 'think', content: 'Let me look at it.', status: null }, finish_reason: null }] }), stopFrame(), done]
      responder = async call => ({
        status: true, currentAccount: call.options.currentAccount,
        response: streamOf(call.number === 1 ? notice() : call.number === 2 ? reasoning : answer('pong'))
      })
      const { req, res } = await throughMiddleware(withPicture({ stream }))
      await handleChatCompletion(req, res)

      assert.equal(res.statusCode, 200, res.output)
      assert.equal(stream ? openaiText(res.output) : res.body.choices[0].message.content, 'pong')
      assert.deepEqual(sent.map(call => call.options.currentAccount.email), [FIRST.email, SECOND.email, SECOND.email])
      assert.deepEqual(linksOf(sent[2].body), ['https://files.example.invalid/2.png'])
      assert.match(JSON.stringify(sent[2].body), /Tool-call retry/, 'the compensating send, with its hint')
    })
  }
})

// ===================================================================================
describe('/v1/chat/completions: what the client gets when the switch is not the whole of it', () => {
  it('the second account gives the notice too: one re-ask, then the 429 of the notice — no third request', async () => {
    noticeThenAnswer(notice)
    const { req, res } = await throughMiddleware(withPicture())
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(res.body.error.code, 'insufficient_quota')
    assert.equal(res.headers['Retry-After'], '3600', 'the notice\'s own hour: an account may still be free, and nothing says otherwise')
    assert.equal(sent.length, 2)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
    assert.deepEqual([modelsMarked(FIRST.email), modelsMarked(SECOND.email)], [[MODEL], [MODEL]])
    assert.ok(named(lines, BEGUN).length === 1, lines().join('\n'))
    assert.equal(named(lines, '整体重试成功').length, 0, 'nothing was delivered')
    assert.ok(named(lines, 'warn REQUEST 非流式整体重试不需要').length === 0)
  })

  it('the second account gives the notice too, with a stream: the 429 while the response was still free — the notice was held', async () => {
    noticeThenAnswer(notice)
    const { req, res } = await throughMiddleware(withPicture({ stream: true }))
    await handleChatCompletion(req, res)

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(res.body.error.code, 'insufficient_quota')
    assert.equal(sent.length, 2)
  })

  it('no account left for the model: nothing is uploaded, and the 429 carries the wait of the soonest mark', async () => {
    accountManager.accountRotator.recordQuotaExhausted(SECOND.email, 600, MODEL)
    accountManager.accountRotator.recordQuotaExhausted(THIRD.email, 1200, MODEL)
    noticeThenAnswer(answer('pong'))
    const { req, res } = await throughMiddleware(withPicture())
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(res.body.error.code, 'insufficient_quota')
    const retryAfter = Number(res.headers['Retry-After'])
    assert.ok(retryAfter > 0 && retryAfter <= 600, `the soonest of the marks, not the notice's hour: ${retryAfter}`)
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email], 'nothing uploaded again')
    assert.deepEqual(modelsMarked(FIRST.email), [MODEL])
    assert.ok(named(lines, 'warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: no_account)').length === 1, lines().join('\n'))
    assert.equal(named(lines, BEGUN).length, 0, 'no re-ask began: nothing was uploaded')
    // The 429 of the unswitched notice is the controller's on this road — said with the road's word
    // (Qwen2API-v0t): without a stream, though the catch is the stream handler's twin.
    assert.equal(named(lines, 'error CHAT 非流式聊天处理错误').length, 1, lines().join('\n'))
    assert.equal(named(lines, 'error CHAT 聊天处理错误').length, 0, 'a road without a stream is not said with a stream\'s word')
  })

  it('the upload again fails: the notice is the client\'s as it was — 429 with its hour, no second request', async () => {
    noticeThenAnswer(answer('pong'))
    uploadHook = upload => upload.account === SECOND
      ? { status: 500, file_url: null }
      : { status: 200, file_url: 'https://files.example.invalid/1.png', file_id: 'file-1' }
    const { req, res } = await throughMiddleware(withPicture())
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(res.headers['Retry-After'], '3600')
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
    assert.deepEqual(modelsMarked(SECOND.email), [], 'nothing is charged to the account the upload failed on')
    assert.ok(named(lines, 'warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: upload_failed)').length === 1, lines().join('\n'))
    assert.equal(named(lines, BEGUN).length, 0)
    // The road's word here too (Qwen2API-v0t): the upload's failure does not make the road a stream's.
    assert.equal(named(lines, 'error CHAT 非流式聊天处理错误').length, 1, lines().join('\n'))
  })

  it('the upload again fails, with a stream: the same 429, said as the stream road says its failures', async () => {
    noticeThenAnswer(answer('pong'))
    uploadHook = upload => upload.account === SECOND
      ? { status: 500, file_url: null }
      : { status: 200, file_url: 'https://files.example.invalid/1.png', file_id: 'file-1' }
    const { req, res } = await throughMiddleware(withPicture({ stream: true }))
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(res.body.error.code, 'insufficient_quota')
    assert.equal(sent.length, 1)
    assert.ok(named(lines, 'warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: upload_failed)').length === 1, lines().join('\n'))
    // The stream road's own word, as it always was (Qwen2API-v0t): the two roads are told apart.
    assert.equal(named(lines, 'error CHAT 聊天处理错误').length, 1, lines().join('\n'))
    assert.equal(named(lines, 'error CHAT 非流式聊天处理错误').length, 0)
  })

  it('the upload again throws: the same — said as the switch\'s own, and not as a failure of the application', async () => {
    noticeThenAnswer(answer('pong'))
    uploadHook = upload => {
      if (upload.account === SECOND) throw Object.assign(new Error('the store is down'), { code: 'ECONNREFUSED' })
      return { status: 200, file_url: 'https://files.example.invalid/1.png', file_id: 'file-1' }
    }
    const { req, res } = await throughMiddleware(withPicture())
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(sent.length, 1)
    assert.ok(named(lines, 'warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: upload_failed)').length === 1, lines().join('\n'))
    assert.equal(named(lines, '附件重新上传出错').length, 0, 'the upload\'s failure is not the application\'s')
    // From here the 429 is the controller's on this road: the handler let the notice out to the retry
    // for the switch. Said with the road's word (Qwen2API-v0t): without a stream, as the handler's is.
    assert.equal(named(lines, 'error CHAT 非流式聊天处理错误').length, 1, lines().join('\n'))
  })

  it('the request is bound by hand, with no bytes kept: not asked again — 429, the pair marked, as under Qwen2API-0mj', async () => {
    noticeThenAnswer(answer('pong'))
    const res = bunResponse()
    const req = liveRequest({
      body: { model: MODEL, max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'What is on it?' }] },
      enable_thinking: false, enable_web_search: false, has_tools: false, allowed_tool_names: [], upload_account: FIRST
    })
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(sent.length, 1)
    assert.equal(uploads.length, 0)
    assert.deepEqual(modelsMarked(FIRST.email), [MODEL])
    assert.equal(named(lines, 'daily_limit_reupload').length, 0, 'nothing is asked of the switch: as before, to the line')
    assert.equal(named(lines, 'error CHAT 非流式聊天处理错误').length, 1, 'the handler\'s own answer, as before')
  })

  it('the request is older than the retry\'s budget when the notice comes: not asked again — 429, nothing uploaded', async () => {
    let now = 1000
    setWholeAnswerRetryForTests({ now: () => now })
    try {
      responder = async call => {
        if (call.number === 1) now += WHOLE_ANSWER_RETRY_BUDGET_MS + 1
        return { status: true, currentAccount: call.options.currentAccount, response: streamOf(call.number === 1 ? notice() : answer('pong')) }
      }
      const { req, res } = await throughMiddleware(withPicture())
      const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

      assert.equal(res.statusCode, 429, res.output)
      assert.equal(sent.length, 1)
      assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
      assert.equal(named(lines, 'daily_limit_reupload').length, 0, lines().join('\n'))
    } finally {
      setWholeAnswerRetryForTests()
    }
  })
})

// ===================================================================================
describe('the budget: the upload switch is the request\'s ONE re-ask — there is no third request', () => {
  it('a death of the first attempt gets the whole retry on the same account; the notice on the retry gets nothing more', async () => {
    // The whole retry of a request bound to an account is not touched by the pin (Qwen2API-0mj): asked again there.
    responder = async call => ({
      status: true, currentAccount: call.options.currentAccount,
      response: call.number === 1 ? brokenStream() : streamOf(notice())
    })
    const { req, res } = await throughMiddleware(withPicture())
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(sent.length, 2, 'the request, and its whole retry: no third')
    assert.deepEqual(sent.map(call => call.options.currentAccount.email), [FIRST.email, FIRST.email])
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email], 'nothing uploaded again')
    assert.ok(named(lines, 'warn REQUEST 非流式整体重试 (原因: upstream_broke, egress_failed)').length === 1, lines().join('\n'))
    assert.equal(named(lines, 'daily_limit_reupload').length, 0, lines().join('\n'))
  })

  it('the notice gets the upload switch; a death of the re-ask gets no retry of its own', async () => {
    responder = async call => ({
      status: true, currentAccount: call.options.currentAccount,
      response: call.number === 1 ? streamOf(notice()) : brokenStream()
    })
    const { req, res } = await throughMiddleware(withPicture())
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.notEqual(res.statusCode, 200, 'the death of the second attempt is the client\'s, as a second death always was')
    assert.equal(sent.length, 2, 'no third request')
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
    assert.ok(named(lines, BEGUN).length === 1, lines().join('\n'))
    assert.equal(named(lines, '整体重试成功').length, 0)
    assert.equal(named(lines, 'upstream_broke').length, 0, 'the death after the switch is not retried')
  })

  // chats/new that did not come back the first time: the whole retry is made — on the account of the upload —, and
  // the notice on the retry finds the budget spent, on every road. The stream of /v1/messages and the agent's turn
  // ask the retry for their switch where they make it (takeUploadSwitch): without that ask the bytes are still
  // there, and a third request would be made.
  const chatsNewTimedOut = () => {
    throw Object.assign(new ChatCreationError('upstream_transport_error', 503), { workerCode: 'egress_timeout' })
  }
  for (const [road, stream, tools] of [
    ['/v1/chat/completions', false, false], ['/v1/chat/completions', true, false],
    ['/v1/chat/completions', false, true], ['/v1/chat/completions', true, true]
  ]) {
    it(`${road}${tools ? ' with tools' : ''}${stream ? ', with a stream' : ''}: chats/new timed out — the whole retry, then the notice on the retry gets no switch`, async () => {
      setWholeAnswerRetryForTests({ pause: () => Promise.resolve() })
      try {
        responder = async call => {
          if (call.number === 1) chatsNewTimedOut()
          return { status: true, currentAccount: call.options.currentAccount, response: streamOf(call.number === 2 ? notice() : answer('pong')) }
        }
        const { req, res } = await throughMiddleware(withPicture({ stream, tools: tools ? TOOLS : undefined }))
        await handleChatCompletion(req, res)

        assert.doesNotMatch(res.output, /pong/)
        assert.equal(sent.length, 2, 'the request and its whole retry: no third')
        assert.deepEqual(sent.map(call => call.options.currentAccount.email), [FIRST.email, FIRST.email])
        assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email], 'nothing uploaded again: the one re-ask went to the whole retry')
        assert.deepEqual(modelsMarked(FIRST.email), [MODEL])
      } finally {
        setWholeAnswerRetryForTests()
      }
    })
  }

  it('/v1/messages with a stream: chats/new timed out — the whole retry, then the notice on the retry gets no switch', async () => {
    setWholeAnswerRetryForTests({ pause: () => Promise.resolve() })
    try {
      responder = async call => {
        if (call.number === 1) chatsNewTimedOut()
        return { status: true, currentAccount: call.options.currentAccount, response: streamOf(call.number === 2 ? notice() : answer('pong')) }
      }
      const res = bunResponse()
      await handleAnthropicMessages(liveRequest({ body: anthropicBody({ stream: true }) }), res)

      assert.doesNotMatch(res.output, /pong/)
      assert.equal(anthropicText(res.output), '', 'the notice is never shown')
      assert.equal(sent.length, 2, 'the request and its whole retry: no third')
      assert.deepEqual(sent.map(call => call.options.currentAccount.email), [FIRST.email, FIRST.email])
      assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email], 'nothing uploaded again: the one re-ask went to the whole retry')
      assert.equal(anthropicEvents(res.output).filter(item => item.event === 'error').length, 1, res.output)
    } finally {
      setWholeAnswerRetryForTests()
    }
  })
})

// ===================================================================================
describe('a client that goes away', () => {
  it('as the answer ends: no switch is made, nothing is uploaded again, and nothing is answered', async () => {
    const { req, res } = await throughMiddleware(withPicture())
    // The client leaves as the last frame of the notice is read.
    async function* gen() {
      try { for (const chunk of notice()) yield Buffer.from(chunk) } finally { req.leave() }
    }
    const stream = gen()
    stream.on = () => stream
    responder = async call => ({ status: true, currentAccount: call.options.currentAccount, response: stream })
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.writableEnded, false, 'nothing is answered to a client that left')
    assert.equal(res.body, null)
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
    assert.equal(lines().filter(line => line.startsWith('error ')).length, 0, lines().join('\n'))
    assert.equal(named(lines, 'daily_limit_reupload').length, 0, lines().join('\n'))
  })

  it('while the pictures are being uploaded again: the upload ends as the client\'s, and nothing is asked or answered', async () => {
    const { req, res } = await throughMiddleware(withPicture())
    noticeThenAnswer(turn)
    uploadHook = upload => {
      if (upload.account !== SECOND) return { status: 200, file_url: 'https://files.example.invalid/1.png', file_id: 'file-1' }
      req.leave()
      // What the upload asks of the client after the token call (utils/upload.js#uploadFileToQwenOss).
      if (upload.options.client?.gone()) throw new ClientGoneError()
      return { status: 200, file_url: 'https://files.example.invalid/2.png', file_id: 'file-2' }
    }
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.writableEnded, false, 'nothing is answered to a client that left')
    assert.equal(sent.length, 1, 'the request was not made again')
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
    assert.equal(lines().filter(line => line.startsWith('error ')).length, 0, lines().join('\n'))
    assert.equal(named(lines, '附件重新上传未进行').length, 0, 'the client\'s leaving is no way the switch was not made')
    assert.equal(named(lines, BEGUN).length, 0)
  })
})

// ===================================================================================
describe('a stream that already said something to its client: no switch — what went out is not taken back', () => {
  const thinkFrame = content => frame({ choices: [{ delta: { phase: 'think', content, status: null }, finish_reason: null }] })
  /** The first account reasons before the notice; the second would answer. */
  const reasoningThenNotice = (second = turn) => {
    responder = async call => ({
      status: true, currentAccount: call.options.currentAccount,
      response: streamOf(call.number === 1 ? [thinkFrame('Let me look at it.'), ...notice()] : second())
    })
  }

  it('/v1/chat/completions: the reasoning went out, then the notice — the error frame ends the stream, nothing is uploaded again', async () => {
    reasoningThenNotice()
    const { req, res } = await throughMiddleware(withPicture({ stream: true }))
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 200, 'the stream was begun with the reasoning')
    assert.match(res.output, /Let me look at it\./)
    assert.match(res.output, /"code":"insufficient_quota"/)
    assert.doesNotMatch(res.output, /pong/)
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
    assert.equal(named(lines, 'daily_limit_reupload').length, 0, lines().join('\n'))
  })

  it('/v1/chat/completions with tools: the same — the runtime does not switch after a word reached the client', async () => {
    reasoningThenNotice()
    // With thinking on, the agent stream shows the reasoning as it comes (chat.js#handleOpenAIAgentStream).
    const { req, res } = await throughMiddleware(withPicture({ stream: true, tools: TOOLS, enable_thinking: true }))
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.match(res.output, /Let me look at it\./)
    assert.match(res.output, /"code":"insufficient_quota"/)
    assert.doesNotMatch(res.output, /pong/)
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
    assert.equal(named(lines, 'daily_limit_reupload').length, 0, lines().join('\n'))
  })

  it('/v1/chat/completions with tools, the upload on the next account failing: the turn handler\'s own line, not the controller\'s (Qwen2API-v0t)', async () => {
    // The notice as the turn's whole answer; the upload again fails, so there is nowhere for the
    // runtime to take the turn. The error frame is the client's, said by the agent road's handler.
    noticeThenAnswer(turn)
    uploadHook = upload => upload.account === SECOND
      ? { status: 500, file_url: null }
      : { status: 200, file_url: 'https://files.example.invalid/1.png', file_id: 'file-1' }
    const { req, res } = await throughMiddleware(withPicture({ stream: true, tools: TOOLS }))
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.match(res.output, /"code":"insufficient_quota"/)
    assert.doesNotMatch(res.output, /pong/)
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
    assert.ok(named(lines, 'warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: upload_failed)').length === 1, lines().join('\n'))
    assert.equal(named(lines, 'error AGENT OpenAI Agent 回合处理失败').length, 1, lines().join('\n'))
    assert.equal(named(lines, 'error CHAT 聊天处理错误').length, 0, 'the agent road is not said with the plain catch\'s word')
  })

  it('/v1/chat/completions with tools, reasoning out before the notice: no switch is asked at all, and the turn handler\'s line is the failure\'s (Qwen2API-v0t)', async () => {
    // What went out is not taken back: the runtime does not ask the upload, and answers the
    // notice with the error frame itself — its own line, never the controller's.
    reasoningThenNotice()
    uploadHook = upload => upload.account === SECOND
      ? { status: 500, file_url: null }
      : { status: 200, file_url: 'https://files.example.invalid/1.png', file_id: 'file-1' }
    const { req, res } = await throughMiddleware(withPicture({ stream: true, tools: TOOLS, enable_thinking: true }))
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.match(res.output, /Let me look at it\./)
    assert.match(res.output, /"code":"insufficient_quota"/)
    assert.equal(res.statusCode, 200, 'the stream was begun with the reasoning')
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email], 'nothing uploaded again: the reasoning was already out')
    assert.equal(named(lines, 'daily_limit_reupload').length, 0, lines().join('\n'))
    assert.equal(named(lines, 'error AGENT OpenAI Agent 回合处理失败').length, 1, lines().join('\n'))
    assert.equal(named(lines, 'error CHAT 聊天处理错误').length, 0, 'the agent road is not said with the plain catch\'s word')
  })

  it('/v1/messages with a stream: a thinking block was shown — the error event ends the stream, nothing is uploaded again', async () => {
    reasoningThenNotice()
    const res = bunResponse()
    await handleAnthropicMessages(liveRequest({ body: anthropicBody({ stream: true }) }), res)

    const events = anthropicEvents(res.output)
    assert.equal(events.filter(item => item.event === 'content_block_start' && item.data.content_block.type === 'thinking').length, 1)
    assert.equal(events.filter(item => item.event === 'error').length, 1, res.output)
    assert.equal(events.filter(item => item.event === 'message_stop').length, 0)
    assert.doesNotMatch(res.output, /pong/)
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
  })
})

// ===================================================================================
describe('the switch is the request\'s own, not one of the notice\'s', () => {
  it('the ceiling of the notice\'s switches at zero: a bound request with its bytes kept is still switched once', async () => {
    setWholeAnswerRetryForTests({ switchesMax: 0 })
    try {
      noticeThenAnswer(answer('pong'))
      const { req, res } = await throughMiddleware(withPicture())
      await handleChatCompletion(req, res)

      assert.equal(res.statusCode, 200, res.output)
      assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
      assert.equal(sent.length, 2)
    } finally {
      setWholeAnswerRetryForTests()
    }
  })

  it('the same with tools: the runtime asks takeUploadSwitch, not the notice\'s ceiling', async () => {
    setWholeAnswerRetryForTests({ switchesMax: 0 })
    try {
      noticeThenAnswer(turn)
      const { req, res } = await throughMiddleware(withPicture({ tools: TOOLS }))
      await handleChatCompletion(req, res)

      assert.equal(res.statusCode, 200, res.output)
      assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
      assert.equal(sent.length, 2)
    } finally {
      setWholeAnswerRetryForTests()
    }
  })
})

// ===================================================================================
describe('the agent runtime alone (utils/openai-agent-runtime.js)', () => {
  const runtimeBody = { model: MODEL, messages: [{ role: 'user', content: 'Complete the task.' }] }
  const noticeAlone = () => Readable.from([answerFrame(NOTICE)])
  const finished = () => Readable.from(turn())
  const runtimeOptions = overrides => ({
    has_tools: true, allowed_tool_names: ['get_time'], tool_choice: 'auto', agent_turn_max_attempts: 3,
    currentAccount: FIRST, requestBody: runtimeBody, ...overrides
  })

  it('a request not bound to an account is switched the way it always was: rehomeUploads is not asked, whatever the retry says of its bytes', async () => {
    let rehomed = 0
    const retry = createWholeAnswerRetry({ reuploadable: () => true })
    const result = await runOpenAIAgentTurn(noticeAlone(), runtimeOptions({
      wholeAnswerRetry: retry,
      rehomeUploads: async () => { rehomed += 1; return null },
      sendChatRequest: async (body, requestOptions) => ({ status: true, response: finished(), currentAccount: requestOptions.currentAccount })
    }))
    assert.equal(result.ok, true)
    assert.equal(result.currentAccount.email, SECOND.email, 'the rotator took the next account')
    assert.equal(rehomed, 0)
    assert.equal(retry.takeUploadSwitch(), true, 'the upload switch was not spent')
  })

  it('a request bound to the account of its upload is switched through rehomeUploads alone: the body and the account are the controller\'s', async () => {
    const retry = createWholeAnswerRetry({ pinned: () => true, reuploadable: () => true })
    const bodies = []
    const result = await runOpenAIAgentTurn(noticeAlone(), runtimeOptions({
      accountPinned: true, wholeAnswerRetry: retry,
      rehomeUploads: async () => ({ account: THIRD, body: { ...runtimeBody, files: [{ type: 'image', url: 'https://files.example.invalid/new.png' }] } }),
      sendChatRequest: async (body, requestOptions) => {
        bodies.push([body, requestOptions.currentAccount.email])
        return { status: true, response: finished(), currentAccount: requestOptions.currentAccount }
      }
    }))
    assert.equal(result.ok, true)
    assert.equal(result.currentAccount.email, THIRD.email)
    assert.deepEqual(bodies, [[{
      model: MODEL, messages: runtimeBody.messages, files: [{ type: 'image', url: 'https://files.example.invalid/new.png' }]
    }, THIRD.email]])
    assert.equal(retry.takeUploadSwitch(), false, 'once a request')
    assert.equal(retry.takeNoticeSwitch(), true, 'and not one of the notice\'s switches')
  })

  it('rehomeUploads answers null: the notice is the client\'s, and no second request is made', async () => {
    const retry = createWholeAnswerRetry({ pinned: () => true, reuploadable: () => true })
    const asked = []
    await assert.rejects(runOpenAIAgentTurn(noticeAlone(), runtimeOptions({
      accountPinned: true, wholeAnswerRetry: retry, rehomeUploads: async () => null,
      sendChatRequest: async (body, requestOptions) => { asked.push(requestOptions); return { status: true, response: finished() } }
    })), error => error instanceof DailyLimitNoticeError)
    assert.deepEqual(asked, [])
    assert.equal(retry.takeUploadSwitch(), false, 'the switch was taken before the upload, and stays spent')
  })
})

// ===================================================================================
describe('/v1/chat/completions with tools: the switch is the agent runtime\'s own, inside the turn', () => {
  for (const stream of [false, true]) {
    it(`${stream ? 'with a stream' : 'without a stream'}: the picture is uploaded again on the next account, and the turn is made there`, async () => {
      noticeThenAnswer(turn)
      const { req, res } = await throughMiddleware(withPicture({ stream, tools: TOOLS }))
      assert.equal(req.has_tools, true, 'the turn with tools is the agent\'s')
      const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

      assert.equal(res.statusCode, 200, res.output)
      assert.match(res.output, /pong/)
      assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
      assert.equal(sent.length, 2)
      assert.equal(sent[0].options.currentAccount, FIRST)
      assert.equal(sent[1].options.currentAccount, SECOND, 'the turn is made on the account of the upload again')
      assert.deepEqual(linksOf(sent[1].body), ['https://files.example.invalid/2.png'])
      assert.deepEqual(modelsMarked(SECOND.email), [])
      assert.equal(req.upload_account, SECOND, 'the request is that account\'s from here: its own resends name it')
      assert.ok(named(lines, REUPLOADED).length === 1, lines().join('\n'))
      assert.ok(named(lines, 'warn AGENT Agent attempt 1/3: insufficient_quota (daily_limit_retry); retrying with a different healthy account').length === 1, lines().join('\n'))
      assert.equal(named(lines, '整体重试 (原因: daily_limit_reupload)').length, 0, 'the runtime\'s switch is not the whole retry\'s')
      assert.equal(lines().filter(line => line.startsWith('error ')).length, 0, lines().join('\n'))
    })
  }

  for (const stream of [false, true]) {
    it(`${stream ? 'with a stream' : 'without a stream'}: the second account gives the notice too — one re-ask, then the quota's error; no third request`, async () => {
      noticeThenAnswer(notice)
      const { req, res } = await throughMiddleware(withPicture({ stream, tools: TOOLS }))
      const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

      assert.doesNotMatch(res.output, /pong/)
      assert.match(res.output, /insufficient_quota/)
      assert.equal(sent.length, 2)
      assert.deepEqual([modelsMarked(FIRST.email), modelsMarked(SECOND.email)], [[MODEL], [MODEL]])
      assert.equal(named(lines, 'Agent attempt').length, 1, 'one switch')
    })
  }

  it('a quota frame is not the notice: not failed over, as before (Qwen2API-q9r) — nothing is uploaded again', async () => {
    const QUOTA = frame({ success: false, data: { code: 'RateLimited', details: "You've reached the upper limit for today's usage." } })
    responder = async call => ({ status: true, currentAccount: call.options.currentAccount, response: streamOf(call.number === 1 ? [QUOTA] : turn()) })
    const { req, res } = await throughMiddleware(withPicture({ tools: TOOLS }))
    await handleChatCompletion(req, res)

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
  })

  it('bound by hand, with no bytes kept: not failed over for the notice either — the 429, as before', async () => {
    noticeThenAnswer(turn)
    const res = bunResponse()
    const req = liveRequest({
      body: { model: MODEL, max_tokens: 64, stream: false, tools: TOOLS, messages: [{ role: 'user', content: 'What is on it?' }] },
      enable_thinking: false, enable_web_search: false, upload_account: FIRST,
      has_tools: true, allowed_tool_names: ['get_time'], tool_choice: 'auto',
      tool_schemas: { get_time: { type: 'object', properties: {} } }, tool_history_calls: []
    })
    await handleChatCompletion(req, res)

    assert.equal(sent.length, 1)
    assert.equal(uploads.length, 0)
    assert.equal(res.statusCode, 429, res.output)
  })
})

// ===================================================================================
describe('/v1/messages: the notice on the account of the upload', () => {
  it('without a stream: the picture is uploaded again, the request is made there, and the answer is the client\'s', async () => {
    noticeThenAnswer(answer('pong'))
    const res = bunResponse()
    const lines = await withLogs(async () => { await handleAnthropicMessages(liveRequest({ body: anthropicBody() }), res) })

    assert.equal(res.statusCode, 200, res.output)
    assert.equal(res.body.content[0].text, 'pong')
    assert.equal(res.body.stop_reason, 'end_turn')
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
    assert.equal(uploads[1].content, uploads[0].content, 'the same bytes')
    assert.equal(sent.length, 2)
    assert.deepEqual(sent.map(call => call.options.currentAccount.email), [FIRST.email, SECOND.email])
    assert.deepEqual(linksOf(sent[0].body), ['https://files.example.invalid/1.png'])
    assert.deepEqual(linksOf(sent[1].body), ['https://files.example.invalid/2.png'])
    assert.deepEqual(modelsMarked(FIRST.email), [MODEL])
    assert.deepEqual(modelsMarked(SECOND.email), [])
    assert.ok(named(lines, REUPLOADED).length === 1, lines().join('\n'))
    assert.ok(named(lines, BEGUN).length === 1, lines().join('\n'))
    assert.ok(named(lines, DELIVERED).length === 1, lines().join('\n'))
  })

  it('with a stream: message_start once, no notice, the round made again on the next account, message_stop — one stream to the client', async () => {
    noticeThenAnswer(answer('pong'))
    const res = bunResponse()
    const lines = await withLogs(async () => {
      await handleAnthropicMessages(liveRequest({ body: anthropicBody({ stream: true }) }), res)
    })

    const events = anthropicEvents(res.output)
    assert.equal(events.filter(item => item.event === 'message_start').length, 1)
    assert.equal(events.filter(item => item.event === 'message_stop').length, 1)
    assert.equal(events.filter(item => item.event === 'error').length, 0, res.output)
    assert.equal(anthropicText(res.output), 'pong')
    assert.doesNotMatch(res.output, /reached today/)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
    assert.equal(sent.length, 2)
    assert.equal(sent[1].options.currentAccount, SECOND, 'the stream\'s switch names the account of the upload again')
    assert.deepEqual(linksOf(sent[1].body), ['https://files.example.invalid/2.png'])
    assert.ok(named(lines, 'warn ANTHROPIC Anthropic 流式日限额静默重试 (daily_limit_retry)：换一个该模型可用的账户重发本轮').length === 1, lines().join('\n'))
    assert.ok(named(lines, 'info ANTHROPIC Anthropic 流式日限额静默重试成功 (daily_limit_retry_ok)').length === 1, lines().join('\n'))
    assert.equal(named(lines, '整体重试 (原因: daily_limit_reupload)').length, 0, 'the stream\'s switch is not the whole retry\'s')
  })

  it('with a stream: the second account gives the notice too — one switch, then the error event ends the stream', async () => {
    noticeThenAnswer(notice)
    const res = bunResponse()
    await handleAnthropicMessages(liveRequest({ body: anthropicBody({ stream: true }) }), res)

    const events = anthropicEvents(res.output)
    assert.equal(events.filter(item => item.event === 'message_start').length, 1)
    assert.equal(events.filter(item => item.event === 'message_stop').length, 0)
    assert.equal(events.filter(item => item.event === 'error').length, 1, res.output)
    assert.equal(anthropicText(res.output), '', 'the notice is never shown')
    assert.equal(sent.length, 2)
    assert.deepEqual([modelsMarked(FIRST.email), modelsMarked(SECOND.email)], [[MODEL], [MODEL]])
  })

  it('with a stream, no account left for the model: the error event carries the wait of the soonest mark', async () => {
    accountManager.accountRotator.recordQuotaExhausted(SECOND.email, 600, MODEL)
    accountManager.accountRotator.recordQuotaExhausted(THIRD.email, 1200, MODEL)
    noticeThenAnswer(answer('pong'))
    const res = bunResponse()
    await handleAnthropicMessages(liveRequest({ body: anthropicBody({ stream: true }) }), res)

    const error = anthropicEvents(res.output).find(item => item.event === 'error')
    assert.ok(error, res.output)
    assert.equal(error.data.error.type, 'rate_limit_error')
    const retryAfter = error.data.error.retry_after
    assert.ok(retryAfter > 0 && retryAfter <= 600, `the soonest of the marks: ${JSON.stringify(error.data)}`)
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
  })

  it('the upload answered nothing usable: the request is bound, but no bytes are kept — the notice is 429, as before', async () => {
    // The builder takes the account for the upload (Qwen2API-fjk); an upload that came to nothing kept no bytes.
    uploadHook = () => ({ status: 500 })
    noticeThenAnswer(answer('pong'))
    const res = bunResponse()
    const lines = await withLogs(async () => { await handleAnthropicMessages(liveRequest({ body: anthropicBody() }), res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(sent.length, 1, 'not asked again: nothing could be uploaded again')
    assert.equal(sent[0].options.currentAccount, FIRST, 'bound all the same')
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
    assert.equal(named(lines, 'daily_limit_reupload').length, 0, 'nothing is asked of the switch: as before, to the line')
    assert.equal(named(lines, 'error ANTHROPIC Anthropic Messages 处理错误').length, 1, 'the controller\'s own answer, as before')
  })

  // Since Qwen2API-0rc (2026-12-02): the twin of the /v1/chat/completions case above, on this road. An answer of reasoning
  // alone on the second account: the turn gate asks for the round again — on the account the request is on now, as the pin
  // says it must, and with its pictures. Before, the round named no account: the rotator took another, with the links of the
  // upload again in its body — the same gap as before the switch, on the new account.
  for (const stream of [false, true]) {
    it(`${stream ? 'with a stream' : 'without a stream'}: after the switch the request is the second account's — its handler's own correcting round names it, with the links of the upload again`, async () => {
      const reasoning = [frame({ choices: [{ delta: { phase: 'think', content: 'Let me look at it.', status: null }, finish_reason: null }] }), stopFrame(), done]
      const toolCall = () => answer('[TOOL CALL]{"name":"get_time","arguments":{}}[END TOOL CALL]')
      responder = async ask => ({
        status: true, currentAccount: ask.options.currentAccount,
        response: streamOf(ask.number === 1 ? notice() : ask.number === 2 ? reasoning : toolCall())
      })
      const res = bunResponse()
      await handleAnthropicMessages(liveRequest({ body: anthropicBody({ stream, tools: ANTHROPIC_TOOLS }) }), res)

      assert.deepEqual(sent.map(ask => ask.options.currentAccount?.email), [FIRST.email, SECOND.email, SECOND.email])
      assert.equal(sent[2].options.currentAccount, SECOND, 'the correcting round names the account of the upload again')
      assert.deepEqual(linksOf(sent[2].body), ['https://files.example.invalid/2.png'])
      assert.match(JSON.stringify(sent[2].body), /no visible final answer/, 'the correcting round, with its hint')
      if (stream) {
        const events = anthropicEvents(res.output)
        assert.ok(events.some(item => item.event === 'content_block_start' && item.data.content_block?.type === 'tool_use'), res.output)
        assert.equal(events.filter(item => item.event === 'error').length, 0, res.output)
        assert.equal(events.filter(item => item.event === 'message_stop').length, 1, res.output)
      } else {
        assert.equal(res.statusCode, 200, res.output)
        assert.equal(res.body.stop_reason, 'tool_use', res.output)
        // The round's reasoning is delivered with its call, as the road always does.
        assert.deepEqual(res.body.content.map(block => block.type), ['thinking', 'tool_use'], res.output)
        assert.equal(res.body.content[1].name, 'get_time', res.output)
      }
    })
  }
})

// ===================================================================================
// Since Qwen2API-cqe (2026-12-02): the quota said by an error frame — qwen's `quota_limit` under a 200 — is the notice's
// wall by another word, and on the account of the upload it takes the notice's way: the same pictures uploaded again on
// the next account for the model, once, and the request made there. On the plain road without a stream alone, where the
// frame is switched at all (tests/quota-frame-retry.test.js). The upload's lines are the upload switch's, as they are for
// the notice; which wall the switch was made for, the recognition's line says.
describe('/v1/chat/completions: the quota said by an error frame on the account of the upload (Qwen2API-cqe)', () => {
  // The frame as the application read it live on 02.12.2026: an error event with the quota's code and no text.
  const quota = () => [frame({ error: { code: 'quota_limit' } })]
  const RECOGNIZED = 'warn UPSTREAM Qwen 以错误帧报告额度耗尽 (quota_frame)：账户 '

  it('without a stream: the picture is uploaded again, the request is made there, and the answer is the client\'s', async () => {
    noticeThenAnswer(answer('pong'), quota)
    const { req, res } = await throughMiddleware(withPicture())
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 200, res.output)
    assert.equal(res.body.choices[0].message.content, 'pong')
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email], 'once on each account')
    assert.equal(uploads[1].content, uploads[0].content, 'the same bytes')
    assert.equal(sent.length, 2)
    assert.equal(sent[0].options.currentAccount, FIRST)
    assert.equal(sent[1].options.currentAccount, SECOND, 'the request is that account\'s now')
    assert.deepEqual(linksOf(sent[1].body), ['https://files.example.invalid/2.png'], 'the body carries the links of the upload again')
    assert.deepEqual(modelsMarked(FIRST.email), [MODEL], 'the pair that gave the frame is marked')
    assert.deepEqual(modelsMarked(SECOND.email), [], 'and the account that answered is not')
    assert.equal(req.upload_account, SECOND)
    assert.equal(req.uploads, null, 'the old uploads are let go with the request')
    assert.equal(named(lines, RECOGNIZED + FIRST.email).length, 1, 'the recognition of the frame, once: ' + lines().join('\n'))
    assert.equal(named(lines, '(daily_limit_notice)：账户').length, 0, 'no notice was in it')
    assert.equal(named(lines, REUPLOADED).length, 1, lines().join('\n'))
    assert.equal(named(lines, BEGUN).length, 1, lines().join('\n'))
    assert.equal(named(lines, DELIVERED).length, 1, lines().join('\n'))
    assert.equal(named(lines, '(原因: quota_frame)').length, 0, 'the upload switch is named as the upload switch is, not as the frame\'s plain switch')
    assert.equal(lines().filter(line => line.startsWith('error ')).length, 0, lines().join('\n'))
  })

  it('the second account gives the frame too: one re-ask, then the 429 of the frame — no third request', async () => {
    noticeThenAnswer(quota, quota)
    const { req, res } = await throughMiddleware(withPicture())
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(res.body.error.type, 'insufficient_quota')
    assert.equal(res.body.error.message, 'Qwen 上游返回业务错误', 'the frame\'s own message, as the handler always wrote it')
    assert.equal(sent.length, 2, 'the upload switch is the request\'s ONE re-ask')
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
    assert.deepEqual([modelsMarked(FIRST.email), modelsMarked(SECOND.email)], [[MODEL], [MODEL]], 'both pairs are out of the model')
    assert.equal(named(lines, RECOGNIZED).length, 2, 'each frame is recognized once: ' + lines().join('\n'))
    assert.equal(named(lines, BEGUN).length, 1, lines().join('\n'))
    assert.equal(named(lines, DELIVERED).length, 0, lines().join('\n'))
    assert.equal(named(lines, 'error CHAT 非流式聊天处理错误').length, 1, 'the 429 of the second frame: the controller\'s own, said with the road\'s word')
  })

  it('no account left for the model: nothing is uploaded again, and the 429 carries the wait of the soonest mark', async () => {
    // The other two accounts were put out of the model by other requests: the second ten minutes ago.
    accountManager.accountRotator.recordQuotaExhausted(SECOND.email, 600, MODEL)
    accountManager.accountRotator.recordQuotaExhausted(THIRD.email, 1200, MODEL)
    noticeThenAnswer(answer('pong'), quota)
    const { req, res } = await throughMiddleware(withPicture())
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(res.body.error.type, 'insufficient_quota')
    const retryAfter = Number(res.headers['Retry-After'])
    assert.ok(retryAfter > 0 && retryAfter <= 600, `the soonest of the marks, not an hour made up: ${retryAfter}`)
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email], 'nothing uploaded again')
    assert.equal(named(lines, 'warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: no_account)').length, 1, lines().join('\n'))
    assert.equal(named(lines, BEGUN).length, 0, lines().join('\n'))
    assert.equal(named(lines, RECOGNIZED).length, 1, lines().join('\n'))
  })

  it('the upload again fails: the frame is the client\'s as it was — 429 with the frame\'s own message, no second request', async () => {
    uploadHook = upload => upload.account === SECOND
      ? { status: 500, file_url: null }
      : { status: 200, file_url: 'https://files.example.invalid/1.png', file_id: 'file-1' }
    noticeThenAnswer(answer('pong'), quota)
    const { req, res } = await throughMiddleware(withPicture())
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(res.body.error.type, 'insufficient_quota')
    assert.equal(res.body.error.message, 'Qwen 上游返回业务错误')
    assert.equal(res.headers['Retry-After'], undefined, 'the frame said no wait, and none is invented')
    assert.equal(sent.length, 1)
    assert.deepEqual(modelsMarked(SECOND.email), [], 'nothing is charged to the account the upload failed on')
    assert.equal(named(lines, 'warn UPLOAD 附件重新上传未进行 (daily_limit_reupload, 原因: upload_failed)').length, 1, lines().join('\n'))
    assert.equal(named(lines, BEGUN).length, 0)
    assert.equal(named(lines, 'error CHAT 非流式聊天处理错误').length, 1)
  })

  it('with a stream: the frame is the client\'s 429 as it always was — nothing is uploaded again; the stream road does not switch the frame', async () => {
    noticeThenAnswer(answer('pong'), quota)
    const { req, res } = await throughMiddleware(withPicture({ stream: true }))
    const lines = await withLogs(async () => { await handleChatCompletion(req, res) })

    assert.equal(res.statusCode, 429, res.output)
    assert.equal(JSON.parse(res.output).error.type, 'insufficient_quota')
    assert.equal(sent.length, 1)
    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
    assert.equal(named(lines, RECOGNIZED).length, 0, 'the stream\'s catch knows no recognition of the frame, as before')
    assert.equal(named(lines, 'daily_limit_reupload').length, 0, lines().join('\n'))
    assert.equal(named(lines, 'error CHAT 聊天处理错误').length, 1, 'said with the stream\'s word')
    assert.deepEqual(modelsMarked(FIRST.email), [MODEL])
  })
})
