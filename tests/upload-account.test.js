// Where a picture is uploaded from and where its chat is made: one account for the
// whole request (Qwen2API-fjk).
//
// The rotator hands every call its least recently used account and records the use
// (src/utils/account-rotator.js#_selectLeastUsedAccount). With one account nothing shows.
// With two, a call for the upload and a call for the chat were two accounts: the picture
// went up from one account's page, into that account's store, and the chat was made on
// another's — which is not told to look there. The model would not see the picture, and
// no error would say so.
//
// Driven here with two accounts behind the real rotator, the middleware and the
// controllers as they are, and what leaves the process answered by the test: the upload,
// the chat request and the generation. The last stretch — from the upload to its STS call
// leaving from that account's page — is tests/browser-egress.test.js (Qwen2API-03v,
// Qwen2API-3ue.12). The signature for an account with a proxy is tests/upload-proxy-v4.test.js.
//
// Same header as tests/client-gone.test.js: without API_KEY the startup cuts the process
// before the runner reports, and without DATA_SAVE_MODE=none account.js would try a real
// login on import. The origins are a closed loopback port: nothing here can leave.
process.env.QWEN_CHAT_PROXY_URL = 'http://127.0.0.1:9'
process.env.QWEN_CLI_PROXY_URL = 'http://127.0.0.1:9'
process.env.API_KEY = 'upload-account-test-key'
process.env.DATA_SAVE_MODE = 'none'
process.env.ACCOUNTS = ''
process.env.ENABLE_CLI = 'false'
process.env.ENABLE_FILE_LOG = false
process.env.PROXY_URL = ''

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
const { resetChatChallengeBreaker } = require('../src/utils/upstream-error')

// The controllers capture these when they are first required: the stubs go in before,
// stay for the whole file, and each test reads what they were asked.
let uploads = []
let chats = []
let sent = []
let generations = []
// Since Qwen2API-m2o: what the request module's stand-in answers, when a test scripts it — one answer per call it
// is asked for; without one the stand-in refuses as before.
let responder = null
uploadModule.uploadFileToQwenOss = async (buffer, filename, token, account) => {
  uploads.push({ account, filename, bytes: buffer.length })
  return { status: 200, file_url: `https://files.example.invalid/${uploads.length}.png`, file_id: `file-${uploads.length}` }
}
requestModule.generateChatID = async (token, model, account) => {
  chats.push(account)
  return 'chat-upload-account'
}
requestModule.sendChatRequest = async (body, options) => {
  sent.push({ body, options })
  if (responder) {
    const answer = await responder(body, options)
    if (answer !== undefined) return answer
  }
  return { status: false, response: null }
}

const { processRequestBody } = require('../src/middlewares/chat-middleware.js')
const { handleChatCompletion } = require('../src/controllers/chat.js')
const { handleAnthropicMessages } = require('../src/controllers/anthropic.js')
const { imgCacheManager } = require('../src/utils/chat-helpers.js')
const { handleImageVideoCompletion, handleOpenAIImagesEdit } = require('../src/controllers/chat.image.video.js')

const MODEL = 'qwen-upload-account'
// Named as the application tells the edit path by (utils/chat-helpers.js#isChatType).
const EDIT_MODEL = `${MODEL}-image-edit`
// The two accounts of the request, as the rotator holds them.
let FIRST
let SECOND
// A picture the cache has never seen: one more, each time asked for.
let pictures = 0
const picture = () => `data:image/png;base64,${Buffer.from(`picture ${++pictures}`).toString('base64')}`
const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
const IMAGE_URL = 'https://cdn.example.com/a.png'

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
    generations.push(context)
    const stream = new Readable({ read() {} })
    stream.push(frame({ choices: [{ delta: { phase: 'image_gen', content: `![image](${IMAGE_URL})` } }] }))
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
  FIRST = { email: 'first@example.invalid', token: 'upload-account-first-token' }
  SECOND = { email: 'second@example.invalid', token: 'upload-account-second-token' }
  accountManager.accountRotator = new AccountRotator()
  accountManager.accountRotator.setAccounts([FIRST, SECOND])
  accountManager.accountTokens = [FIRST, SECOND]
  accountManager.isInitialized = true
  uploads = []
  chats = []
  sent = []
  generations = []
  responder = null
  imgCacheManager.clear()
  // Through the page, as on prod: the generation is the page's own fetch.
  config.chatCreationTransport = 'browser'
  config.completionsTransport = 'browser'
  // WAF frames feed the process-wide chat-challenge breaker (tests/agent-account-failover.test.js): every test starts closed.
  resetChatChallengeBreaker()
})

describe('why: an account asked for twice is two accounts', () => {
  it('the rotator hands two calls two accounts — the least recently used one, each time', () => {
    assert.equal(accountManager.getAccount(), FIRST)
    assert.equal(accountManager.getAccount(), SECOND)
    assert.equal(accountManager.getAccount(), FIRST)
  })
})

describe('/v1/chat/completions: a picture in the message', () => {
  const withPicture = content => ({ model: MODEL, messages: [{ role: 'user', content }] })

  it('is uploaded on the account the chat is then made on', async () => {
    const { req, res } = await throughMiddleware(withPicture([
      { type: 'text', text: 'What is on it?' },
      { type: 'image_url', image_url: { url: picture() } }
    ]))

    await handleChatCompletion(req, res)

    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email], 'uploaded once')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].options.currentAccount, FIRST, 'the chat is made on the account the picture was uploaded from')
  })

  it('two pictures: both on that one account, and the chat on it', async () => {
    const { req, res } = await throughMiddleware(withPicture([
      { type: 'image_url', image_url: { url: picture() } },
      { type: 'text', text: 'What is on them?' },
      { type: 'image_url', image_url: { url: picture() } }
    ]))

    await handleChatCompletion(req, res)

    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, FIRST.email])
    assert.equal(sent[0].options.currentAccount, FIRST)
  })

  it('in a conversation: the picture of the last message is uploaded on the account its chat is made on', async () => {
    const { req, res } = await throughMiddleware({ model: MODEL, messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hello — what shall we look at?' },
      {
        role: 'user', content: [
          { type: 'image_url', image_url: { url: picture() } },
          { type: 'text', text: 'What is on it?' }
        ]
      }
    ] })

    await handleChatCompletion(req, res)

    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
    assert.equal(sent[0].options.currentAccount, FIRST)
  })

  it('an edit, where the controller picks its account itself: the generation is made on the account of the upload', async () => {
    const { req, res } = await throughMiddleware({ model: EDIT_MODEL, messages: [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: picture() } }, { type: 'text', text: 'Make it red' }] }
    ] })

    await handleImageVideoCompletion(req, res)

    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
    assert.equal(chats[0], FIRST, 'the chat is created on the account the picture was uploaded from')
    assert.equal(generations[0].account, FIRST, 'and the generation leaves from its page')
    assert.equal(res.statusCode, 200, JSON.stringify(res.body))
  })
})

describe('a request that uploads nothing chooses its account as it always did', () => {
  it('text only: no account is named for the chat', async () => {
    const { req, res } = await throughMiddleware({ model: MODEL, messages: [{ role: 'user', content: 'Say pong.' }] })

    await handleChatCompletion(req, res)

    assert.deepEqual(uploads, [])
    assert.equal('currentAccount' in sent[0].options, false, 'sendChatRequest takes the account itself, as before')
  })

  it('a picture given by its link: nothing is uploaded, no account is named', async () => {
    const { req, res } = await throughMiddleware({ model: MODEL, messages: [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: 'https://cdn.example.com/a.png' } },
      { type: 'text', text: 'What is on it?' }
    ] }] })

    await handleChatCompletion(req, res)

    assert.deepEqual(uploads, [])
    assert.equal(req.upload_account, null)
    assert.equal('currentAccount' in sent[0].options, false)
  })
})

describe('/v1/messages: a picture in the message', () => {
  it('is uploaded on the account the chat is then made on', async () => {
    const req = liveRequest({ body: { model: MODEL, max_tokens: 32, messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('anthropic picture').toString('base64') } },
      { type: 'text', text: 'What is on it?' }
    ] }] } })
    const res = bunResponse()

    await handleAnthropicMessages(req, res)

    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
    assert.equal(sent.length, 1)
    assert.equal(sent[0].options.currentAccount, FIRST, 'the chat is made on the account the picture was uploaded from')
  })
})

describe('/v1/images/edits: the picture to edit', () => {
  it('given inline: uploaded on the account the generation is then made on', async () => {
    const req = liveRequest({ body: { model: MODEL, prompt: 'Make it red', image: picture() } })
    const res = bunResponse()

    await handleOpenAIImagesEdit(req, res)

    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
    assert.equal(chats[0], FIRST, 'the chat is created on the account the picture was uploaded from')
    assert.equal(generations[0].account, FIRST, 'and the generation leaves from its page')
    assert.equal(res.statusCode, 200, JSON.stringify(res.body))
  })

  // A file as the route's upload middleware hands it over (multer): the bytes in memory, the field named.
  const uploadedFile = name => ({ fieldname: 'image', originalname: name, buffer: Buffer.from(`the bytes of ${name}`) })

  it('given as an uploaded file: uploaded on the account the generation is then made on', async () => {
    const req = liveRequest({ body: { model: MODEL, prompt: 'Make it red' }, files: [uploadedFile('a.png')] })
    const res = bunResponse()

    await handleOpenAIImagesEdit(req, res)

    assert.deepEqual(uploads.map(call => [call.account.email, call.filename]), [[FIRST.email, 'a.png']])
    assert.equal(chats[0], FIRST)
    assert.equal(generations[0].account, FIRST)
    assert.equal(res.statusCode, 200, JSON.stringify(res.body))
  })

  it('two uploaded files and an inline one: all on that one account', async () => {
    const req = liveRequest({
      body: { model: MODEL, prompt: 'Make it red', image: picture() },
      files: [uploadedFile('a.png'), { ...uploadedFile('b.png'), fieldname: 'other' }, uploadedFile('c.png')]
    })
    const res = bunResponse()

    await handleOpenAIImagesEdit(req, res)

    // The file of another field is not the picture to edit: it is not uploaded.
    assert.deepEqual(uploads.map(call => call.filename), ['a.png', 'c.png', 'upload.png'])
    assert.deepEqual([...new Set(uploads.map(call => call.account.email))], [FIRST.email])
    assert.equal(generations[0].account, FIRST)
  })

  it('given by its link: nothing is uploaded, and the generation takes the account itself', async () => {
    const req = liveRequest({ body: { model: MODEL, prompt: 'Make it red', image: 'https://cdn.example.com/src.png' } })
    const res = bunResponse()

    await handleOpenAIImagesEdit(req, res)

    assert.deepEqual(uploads, [])
    assert.equal(chats[0], FIRST)
    assert.equal(generations[0].account, FIRST)
  })
})

// Since Qwen2API-0mj (2026-11-30): the account of a picture request is taken for the request's model — the
// chat is made on it too. An account out of THIS model's limit is left for another; one out of another
// model's limit uploads as before. Without this, the picture went up from the account the rotator would
// take regardless, and the chat for that model met the limit again on it.
describe('a picture request: the account is taken for the request’s model', () => {
  const pictureOf = () => `data:image/png;base64,${Buffer.from(`picture ${++pictures}`).toString('base64')}`
  const withPicture = () => ({ model: MODEL, messages: [{ role: 'user', content: [
    { type: 'image_url', image_url: { url: pictureOf() } },
    { type: 'text', text: 'What is on it?' }
  ] }] })
  const anthropicWithPicture = () => ({ model: MODEL, max_tokens: 32, messages: [{ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('anthropic picture').toString('base64') } },
    { type: 'text', text: 'What is on it?' }
  ] }] })

  it('/v1/chat/completions: the account the rotator would take is out of this model’s limit — the picture is uploaded, and the chat made, on another', async () => {
    accountManager.accountRotator.recordQuotaExhausted(FIRST.email, null, MODEL)
    const { req, res } = await throughMiddleware(withPicture())

    await handleChatCompletion(req, res)

    assert.deepEqual(uploads.map(call => call.account.email), [SECOND.email], 'not from the account out of the model')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].options.currentAccount, SECOND, 'the chat is made on the account the picture was uploaded from')
  })

  it('/v1/chat/completions: out of ANOTHER model’s limit — uploaded on it, as before', async () => {
    accountManager.accountRotator.recordQuotaExhausted(FIRST.email, null, 'another-model')
    const { req, res } = await throughMiddleware(withPicture())

    await handleChatCompletion(req, res)

    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
    assert.equal(sent[0].options.currentAccount, FIRST)
  })

  it('/v1/messages: the same, through its own request builder', async () => {
    accountManager.accountRotator.recordQuotaExhausted(FIRST.email, null, MODEL)
    const res = bunResponse()

    await handleAnthropicMessages(liveRequest({ body: anthropicWithPicture() }), res)

    assert.deepEqual(uploads.map(call => call.account.email), [SECOND.email], 'not from the account out of the model')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].options.currentAccount, SECOND)
  })
})

// Since Qwen2API-m2o (2026-12-01): the stream's own failover of /v1/messages — a quota frame, or a transport that
// broke, before a single block was shown — makes the round again, and the resend names no account: the rotator took
// another. For a request whose pictures were uploaded from an account's page no other account can serve it
// (Qwen2API-fjk): the model would have answered without seeing them, and nothing would have said so. Bound to the
// account, the stream answers the failure as it is — as it does for the daily-limit notice (Qwen2API-0mj). A request
// that uploaded nothing is switched as before, and that is the control of each case.
describe('/v1/messages: a picture, and the stream’s failover before any block is shown', () => {
  const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
  const answerFrame = content => frame({ choices: [{ delta: { phase: 'answer', content, status: null }, finish_reason: null }] })
  const stopFrame = () => frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
  const answer = content => [answerFrame(content), stopFrame(), 'data: [DONE]\n\n']
  // The quota packet as Qwen sends it in a frame of the answer (tests/upstream-quota-429.test.js).
  const QUOTA = frame({ success: false, data: { code: 'RateLimited', details: "You've reached the upper limit for today's usage." } })
  const streamOf = chunks => {
    async function* gen() { for (const chunk of chunks) yield Buffer.from(chunk) }
    const stream = gen()
    stream.on = () => stream
    return stream
  }
  // A transport that broke before its first byte, as the direct transports report one (tests/daily-limit-retry.test.js).
  const brokenStream = () => {
    async function* gen() {
      yield* []
      throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
    }
    const stream = gen()
    stream.on = () => stream
    return stream
  }
  const anthropicWithPicture = () => ({ model: MODEL, max_tokens: 32, stream: true, messages: [{ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('anthropic picture').toString('base64') } },
    { type: 'text', text: 'What is on it?' }
  ] }] })
  const textOnly = () => ({ model: MODEL, max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'Say pong.' }] })
  /** The first answer is `first`, from the first account; the second, if any, is the second account's `pong`. */
  const answering = first => {
    responder = async () => (sent.length === 1
      ? { status: true, currentAccount: FIRST, response: typeof first === 'function' ? first() : streamOf(first) }
      : { status: true, currentAccount: SECOND, response: streamOf(answer('pong')) })
  }

  for (const [what, first, answered] of [
    ['a quota frame', [QUOTA], 429],
    ['a transport that broke', brokenStream, null]
  ]) {
    it(`${what}: not sent again — the request stays on the account of its upload, and the failure is the way out`, async () => {
      answering(first)
      const res = bunResponse()
      await handleAnthropicMessages(liveRequest({ body: anthropicWithPicture() }), res)

      assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
      assert.equal(sent.length, 1, 'no other account can serve a request with pictures')
      assert.equal(sent[0].options.currentAccount, FIRST)
      assert.doesNotMatch(res.output, /pong/)
      if (answered) {
        // The quota as the first frame: the response was still free, and the client gets the quota's own status.
        assert.equal(res.statusCode, answered, res.output)
        assert.equal(res.headersSent, true)
      } else {
        // A break: the stream was begun, and is ended with its error event — the way a break past the failover's
        // means always went out.
        assert.match(res.output, /event: message_start/)
        assert.match(res.output, /event: error/)
      }
    })

    it(`${what}, on a request that uploaded nothing: sent again on another account, as before`, async () => {
      answering(first)
      const res = bunResponse()
      await handleAnthropicMessages(liveRequest({ body: textOnly() }), res)

      assert.deepEqual(uploads, [])
      assert.equal(sent.length, 2, 'the failover was made')
      assert.deepEqual(sent[1].options.excludeEmails, [FIRST.email])
      assert.equal('currentAccount' in sent[1].options, false, 'the resend lets the rotator take the account')
      assert.match(res.output, /pong/)
      assert.doesNotMatch(res.output, /event: error/)
    })
  }
})

// Since Qwen2API-q9r (2026-12-01): the same road’s own, on /v1/chat/completions. The empty-output compensation — a first
// answer with nothing but reasoning is made once more — named no account: the rotator took another. For a request whose
// pictures were uploaded from an account's page no other account can serve it (Qwen2API-fjk): the model would have
// answered without seeing them, and nothing would have said so. The compensating send names the account of the upload now,
// as the request's own send does. A request that uploaded nothing is sent as before — the control of each case.
describe('/v1/chat/completions: a picture, and the empty-output compensation', () => {
  const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
  const answerFrame = content => frame({ choices: [{ delta: { phase: 'answer', content, status: null }, finish_reason: null }] })
  const stopFrame = () => frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
  const answer = content => [answerFrame(content), stopFrame(), 'data: [DONE]\n\n']
  // An answer that is reasoning alone, ended with `stop`: nothing to show for it.
  const reasoning = () => [
    frame({ choices: [{ delta: { phase: 'think', content: 'Let me look at it.', status: null }, finish_reason: null }] }),
    stopFrame(), 'data: [DONE]\n\n'
  ]
  const streamOf = chunks => {
    async function* gen() { for (const chunk of chunks) yield Buffer.from(chunk) }
    const stream = gen()
    stream.on = () => stream
    return stream
  }
  const withPicture = () => ({ model: MODEL, messages: [{ role: 'user', content: [
    { type: 'text', text: 'What is on it?' },
    { type: 'image_url', image_url: { url: picture() } }
  ] }] })
  const textOnly = () => ({ model: MODEL, messages: [{ role: 'user', content: 'Say pong.' }] })
  /** The first answer is reasoning alone, from the first account; the second is the account that is asked's `pong`. */
  const reasoningFirst = () => {
    responder = async () => (sent.length === 1
      ? { status: true, currentAccount: FIRST, response: streamOf(reasoning()) }
      : { status: true, currentAccount: SECOND, response: streamOf(answer('pong')) })
  }
  for (const [what, stream] of [['with a stream', true], ['without a stream', false]]) {
    it(`${what}: sent again on the account of the upload — the one account whose answer can see the pictures`, async () => {
      reasoningFirst()
      const { req, res } = await throughMiddleware({ ...withPicture(), stream })

      await handleChatCompletion(req, res)

      assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
      assert.equal(sent.length, 2, 'the compensation was made')
      assert.equal(sent[0].options.currentAccount, FIRST)
      assert.equal(sent[1].options.currentAccount, FIRST, 'the compensating send names the account of the upload')
      assert.match(res.output, /pong/)
    })

    it(`${what}, on a request that uploaded nothing: sent again on another account, as before`, async () => {
      reasoningFirst()
      const { req, res } = await throughMiddleware({ ...textOnly(), stream })

      await handleChatCompletion(req, res)

      assert.deepEqual(uploads, [])
      assert.equal(sent.length, 2, 'the compensation was made')
      assert.equal('currentAccount' in sent[0].options, false)
      assert.equal('currentAccount' in sent[1].options, false, 'the resend lets the rotator take the account')
      assert.match(res.output, /pong/)
    })
  }
})

// Since Qwen2API-q9r (2026-12-01): the agent's failover of a turn with tools — a quota frame, a chat challenge — makes
// the turn again on another account, and the runtime never asks whether the request is bound to the account of its
// upload. It does not need to: the turn it would make again is built by createAccountReplayBody
// (utils/agent-account-failover.js), which refuses a request with attachments of any kind — the pictures of this request
// among them — since user media cannot be made again on another account's page (tests/agent-account-failover.test.js, "user
// media prevents unsafe cross-account replay"). Held here as the request's whole road sees it: one send, the failure the
// client's. A request that uploaded nothing is failed over as before — the control.
// Since Qwen2API-h4n (2026-12-02) the daily-limit notice is the one exception: the pictures are uploaded again on the
// next account, and the turn is made there, once — tests/upload-switch.test.js has the whole of it; here its outline.
describe('/v1/chat/completions: a picture, and the agent’s failover in a turn with tools', () => {
  const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
  const answerFrame = content => frame({ choices: [{ delta: { phase: 'answer', content, status: null }, finish_reason: null }] })
  const stopFrame = () => frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
  // A turn the gate accepts: its answer in the wrapper, ended, and the stream's last word.
  const turn = [answerFrame('<agent_final>pong</agent_final>'), stopFrame(), 'data: [DONE]\n\n']
  // The quota packet as Qwen sends it in a frame of the answer (tests/upstream-quota-429.test.js).
  const QUOTA = frame({ success: false, data: { code: 'RateLimited', details: "You've reached the upper limit for today's usage." } })
  // The challenge as the frame says it (tests/agent-account-failover.test.js).
  const CHALLENGE = frame({ success: false, data: { code: 'upstream_waf_challenge' } })
  // qwen's daily-limit notice, as a normal 200 answer says it (utils/upstream-error.js#DAILY_LIMIT_NOTICE).
  const NOTICE = answerFrame("You've reached today's Qwen3.8-Max limit. Upgrade your membership or switch to another model above to continue.")
  const streamOf = chunks => {
    async function* gen() { for (const chunk of chunks) yield Buffer.from(chunk) }
    const stream = gen()
    stream.on = () => stream
    return stream
  }
  const withPicture = () => ({ model: MODEL, messages: [{ role: 'user', content: [
    { type: 'text', text: 'What is on it?' },
    { type: 'image_url', image_url: { url: picture() } }
  ] }] })
  const textOnly = () => ({ model: MODEL, messages: [{ role: 'user', content: 'Say pong.' }] })
  const tools = [{ type: 'function', function: { name: 'get_time', description: 'What time is it?', parameters: { type: 'object', properties: {} } } }]
  /** The first answer is `first`, from the first account; the second, if any, is the second account's turn. */
  const answering = first => {
    responder = async () => (sent.length === 1
      ? { status: true, currentAccount: FIRST, response: streamOf([first]) }
      : { status: true, currentAccount: SECOND, response: streamOf(turn) })
  }
  for (const [what, first, answered] of [
    ['a quota frame', QUOTA, 429],
    ['a chat challenge', CHALLENGE, 503]
  ]) {
    it(`${what}: not sent again — the request stays on the account of its upload, and the failure is the way out`, async () => {
      answering(first)
      const { req, res } = await throughMiddleware({ ...withPicture(), stream: true, tools })
      assert.equal(req.has_tools, true, 'the turn with tools is the agent’s')

      await handleChatCompletion(req, res)

      assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
      assert.equal(sent.length, 1, 'no other account can serve a request with pictures')
      assert.equal(sent[0].options.currentAccount, FIRST)
      assert.doesNotMatch(res.output, /pong/)
      // The response was still free — nothing was committed —, and the client gets the failure's own status.
      assert.equal(res.statusCode, answered, res.output)
    })
  }

  // Since Qwen2API-h4n (2026-12-02): the notice on the account of the upload is the exception — the picture is uploaded
  // again on the next account, and the turn is made there, once. The stream's first frame committed the response with the
  // notice, as before; the turn that replaces it goes on in the client's own stream, and the quota's frame never comes.
  it('the daily-limit notice: the picture uploaded again on the other account, and the turn made there — no 429', async () => {
    answering(NOTICE)
    const { req, res } = await throughMiddleware({ ...withPicture(), stream: true, tools })

    await handleChatCompletion(req, res)

    assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email, SECOND.email])
    assert.equal(sent.length, 2)
    assert.equal(sent[1].options.currentAccount, SECOND, 'the turn is made on the account of the upload again')
    assert.match(res.output, /pong/)
    assert.doesNotMatch(res.output, /"code":"insufficient_quota"/)
  })

  it('a quota frame, without a stream: the same — one send, and the quota’s status', async () => {
    answering(QUOTA)
    const { req, res } = await throughMiddleware({ ...withPicture(), stream: false, tools })

    await handleChatCompletion(req, res)

    assert.equal(sent.length, 1, 'no other account can serve a request with pictures')
    assert.doesNotMatch(res.output, /pong/)
    assert.equal(res.statusCode, 429, res.output)
  })

  for (const stream of [true, false]) {
    it(`a quota frame, on a request that uploaded nothing${stream ? '' : ', without a stream,'}: sent again on another account, as before`, async () => {
      answering(QUOTA)
      const { req, res } = await throughMiddleware({ ...textOnly(), stream, tools })

      await handleChatCompletion(req, res)

      assert.deepEqual(uploads, [])
      assert.equal(sent.length, 2, 'the failover was made')
      assert.equal(sent[1].options.currentAccount, SECOND, 'the failover took the other account itself')
      assert.match(res.output, /pong/)
    })
  }

  // The controller passes the pin on to the runtime. The middleware makes no bound request without attachments — a bound
  // one carries the pictures that bound it —; the handler is asked as it would then be, with the upload's flag set by hand.
  for (const stream of [true, false]) {
    it(`a bound request without attachments in its body${stream ? '' : ', without a stream,'}: not failed over — the controller tells the runtime`, async () => {
      answering(QUOTA)
      const res = bunResponse()
      const req = liveRequest({
        body: { ...textOnly(), stream, tools }, upload_account: FIRST,
        has_tools: true, allowed_tool_names: ['get_time'], tool_choice: 'auto',
        tool_schemas: { get_time: { type: 'object', properties: {} } }, tool_history_calls: []
      })

      await handleChatCompletion(req, res)

      assert.equal(sent.length, 1, 'not sent again')
      assert.equal(sent[0].options.currentAccount, FIRST)
      assert.doesNotMatch(res.output, /pong/)
      assert.equal(res.statusCode, 429, res.output)
    })
  }
})

// Since Qwen2API-0rc (2026-12-02): the correcting rounds of /v1/messages — a round the turn gate refuses (an answer with
// nothing but reasoning here) is made once more, with a hint — named no account: the rotator took another. For a request
// whose pictures were uploaded from an account's page no other account can serve it (Qwen2API-fjk): the resend carries the
// link of the first account's store, and another account is not told to look there — the model would have answered without
// seeing them, and nothing would have said so. The twin of Qwen2API-q9r on this road: that one closed the empty-output
// compensation of /v1/chat/completions, and Qwen2API-m2o stopped only the stream's failover before any block is shown for a
// bound request — a round refused by the gate is no failure of the account, and was made on another all the same.
// The correcting round names the account of the upload now, with a stream and without — the one the request is on when the
// round is asked for, which after the upload switch (Qwen2API-h4n) is the other account's (tests/upload-switch.test.js,
// "... after the switch the request is the second account's"). A request that uploaded nothing is sent as before — the
// control of each case.
describe('/v1/messages: a picture, and the correcting rounds', () => {
  const frame = payload => `data: ${JSON.stringify(payload)}\n\n`
  const answerFrame = content => frame({ choices: [{ delta: { phase: 'answer', content, status: null }, finish_reason: null }] })
  const stopFrame = () => frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
  // An answer that is reasoning alone, ended with `stop`: no visible answer and no call — the gate asks for the round again.
  const reasoning = () => [
    frame({ choices: [{ delta: { phase: 'think', content: 'Let me look at it.', status: null }, finish_reason: null }] }),
    stopFrame(), 'data: [DONE]\n\n'
  ]
  // The call the gate accepts, in the form the hint teaches (utils/agent-turn.js#TOOL_CALL_OPEN).
  const call = () => [answerFrame('[TOOL CALL]{"name":"get_time","arguments":{}}[END TOOL CALL]'), stopFrame(), 'data: [DONE]\n\n']
  const streamOf = chunks => {
    async function* gen() { for (const chunk of chunks) yield Buffer.from(chunk) }
    const stream = gen()
    stream.on = () => stream
    return stream
  }
  const TOOLS = [{ name: 'get_time', description: 'What time is it?', input_schema: { type: 'object', properties: {} } }]
  const question = 'What is on it, and what time is it?'
  const withPicture = stream => ({ model: MODEL, max_tokens: 64, stream, tools: TOOLS, messages: [{ role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('anthropic picture').toString('base64') } },
    { type: 'text', text: question }
  ] }] })
  const textOnly = stream => ({ model: MODEL, max_tokens: 64, stream, tools: TOOLS, messages: [{ role: 'user', content: question }] })
  // The accounts the stand-in answered from, by call.
  let served
  /**
   * The first answer is reasoning alone; every next one is the call. Answered from the account the send names — or, when it
   * names none, from the one the rotator hands it for the body's model, as sendChatRequest does (utils/request.js).
   */
  const reasoningFirst = () => {
    served = []
    responder = async (body, options) => {
      const account = options.currentAccount || accountManager.getAccount(options.excludeEmails || [], body.model || null)
      served.push(account)
      return { status: true, currentAccount: account, response: streamOf(sent.length === 1 ? reasoning() : call()) }
    }
  }
  const eventsOf = output => String(output).split('\n\n')
    .map(block => {
      const event = /(?:^|\n)event: (.+)/.exec(block)
      const data = /(?:^|\n)data: (.+)/.exec(block)
      if (!event || !data) return null
      try { return { event: event[1].trim(), data: JSON.parse(data[1]) } } catch (_) { return null }
    })
    .filter(Boolean)
  /** What reached the client of the call, and that the road ended without an error. */
  const deliveredCall = (stream, res) => {
    if (stream) {
      const events = eventsOf(res.output)
      const block = events.find(item => item.event === 'content_block_start' && item.data.content_block?.type === 'tool_use')
      assert.ok(block, `a tool_use block:\n${res.output}`)
      assert.equal(block.data.content_block.name, 'get_time')
      assert.equal(events.some(item => item.event === 'error'), false, res.output)
      assert.ok(events.some(item => item.event === 'message_stop'), res.output)
    } else {
      assert.equal(res.statusCode, 200, res.output)
      const block = (res.body.content || []).find(item => item.type === 'tool_use')
      assert.ok(block, `a tool_use block: ${res.output}`)
      assert.equal(block.name, 'get_time')
      assert.equal(res.body.stop_reason, 'tool_use')
    }
  }
  for (const [what, stream] of [['with a stream', true], ['without a stream', false]]) {
    it(`${what}: sent again on the account of the upload — the one account whose answer can see the pictures`, async () => {
      reasoningFirst()
      const res = bunResponse()
      await handleAnthropicMessages(liveRequest({ body: withPicture(stream) }), res)

      assert.deepEqual(uploads.map(call => call.account.email), [FIRST.email])
      assert.equal(sent.length, 2, 'the correcting round was made')
      assert.equal(sent[0].options.currentAccount, FIRST)
      assert.equal(sent[1].options.currentAccount, FIRST, 'the correcting round names the account of the upload')
      // The round is asked with the link of the first account's store, and with the hint of the empty answer.
      assert.deepEqual([...new Set(JSON.stringify(sent[1].body).match(/https:\/\/files\.example\.invalid\/\d+\.png/g))], ['https://files.example.invalid/1.png'])
      assert.match(JSON.stringify(sent[1].body), /no visible final answer/)
      assert.deepEqual(served, [FIRST, FIRST])
      deliveredCall(stream, res)
    })

    it(`${what}, on a request that uploaded nothing: sent again on another account, as before`, async () => {
      reasoningFirst()
      const res = bunResponse()
      await handleAnthropicMessages(liveRequest({ body: textOnly(stream) }), res)

      assert.deepEqual(uploads, [])
      assert.equal(sent.length, 2, 'the correcting round was made')
      assert.equal('currentAccount' in sent[0].options, false)
      assert.equal('currentAccount' in sent[1].options, false, 'the resend lets the rotator take the account')
      assert.deepEqual(served, [FIRST, SECOND])
      deliveredCall(stream, res)
    })
  }
})
