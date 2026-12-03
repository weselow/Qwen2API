const axios = require('axios')
const { StringDecoder } = require('node:string_decoder')
const config = require('../config')
const store = require('./v2-session-store')
const { SigninError } = require('./signin-error')
const { accountRemoved, ACCOUNT_REMOVED } = require('./account-registry')
const { resolveProxyUrl } = require('./proxy-helper')
const { proxyLabelOf } = require('./proxy-label')

/**
 * HTTP client for the signin-worker sidecar (jik.3). The worker owns real
 * Chromium profiles; this module asks it to acquire or renew a chat.qwen.ai
 * session and hands the harvested token + cookies to the session store. Since
 * Qwen2API-3ue.2 it also carries qwen.ai API calls into the account's resident
 * page (/egress) — streamed since Qwen2API-3ue.3 (egressStream) — and it
 * tells the worker when the app drops an account (Qwen2API-2l0, forgetAccount).
 * Since Qwen2API-3bo a streamed call is ended by the caller's signal while the
 * worker has not answered yet — closed, as a relay the app is done with is: the
 * connection going is the worker's one word for the app giving a call up.
 * Since Qwen2API-0d3 a whole-answer call is ended by it too (postWorker: the
 * request is cancelled at once, not at its budget's end) — the app's side of
 * it, for the worker does not watch the connection of a whole-answer call, and
 * the fetch in the page goes on to qwen.ai's answer as it did.
 *
 * Credentials travel only in request bodies over the internal network and are
 * never logged: error paths log worker status codes, never payloads. Since
 * Qwen2API-byl they log the worker's message of a failure too — its first line,
 * masked (workerSaid) — for that is where the browser's word of the failure
 * stands, net::ERR_…: without it the wave of 2026-12-01 read the same whoever
 * cut it, the proxy or qwen.ai.
 *
 * Since Qwen2API-byl every call of an account also says which proxy the account
 * is behind, by the letter `v2-acc.sh state` prints for it (`proxyLabel`):
 * the worker's lines of a failure name the proxy that way and no other.
 *
 * Since Qwen2API-wuw (2026-12-03) what a line of the log quotes of a text is
 * cut by code points (cut, below): a sign above U+FFFF is one sign, not two
 * code units, and half of one printed as U+FFFD.
 */

// Worker error codes -> public sign-in error codes.
const CODE_FOR_WORKER_CODE = {
    invalid_credentials: 'signin_rejected',
    captcha_stuck: 'signin_verification_required',
    form_not_found: 'signin_verification_required',
    signin_timeout: 'signin_transport_error',
    browser_error: 'signin_upstream_error',
    // The worker paces full sign-ins; retryAfterMs says when it has a slot.
    signin_paced: 'signin_busy',
    no_profile: 'signin_session_lost',
    session_expired: 'signin_session_lost'
}

// Worker codes meaning "the persisted browser profile can no longer
// authenticate" — the caller should fall back to a full password sign-in.
const SESSION_LOST_CODES = new Set(['no_profile', 'session_expired'])

// What the worker's message of a failure may not carry into a line of the app's log (Qwen2API-byl): an
// address, the credentials of a URL, a Bearer or a JWT. The worker masks its own words before it sends them
// (signin-worker/lib/net-failures.js); this is the second mask, for the app's log is the one that must hold.
const ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g
const USERINFO = /\/\/[^/\s@]+@/g
const CREDENTIAL = /\bBearer\s+\S+|eyJ[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{5,2048}/gi
// Of what the worker said, the first line, and no more than this.
const WORKER_SAID_CHARS = 160
const WORKER_SAID_NOTHING = 'Signin worker rejected the request.'

// A cut of a text by code points (Qwen2API-wuw; the tools of tools/prod-host cut so since Qwen2API-1g4):
// `slice` counts code units, a sign above U+FFFF is two of them, and half of one prints as U+FFFD. The same
// line as signin-worker/lib/egress-fetch.js; what is cut, and how many signs are kept, is as it was. Only what
// the cut can keep is read — the first `to` signs lie within `2 * to` code units.
const cut = (text, from, to) => Array.from(from >= 0 && to >= 0 ? text.slice(0, 2 * to) : text).slice(from, to).join('')

/**
 * What the worker said of a failure, as a line of the app's log may show it
 * (Qwen2API-byl): the first line, at most 160 characters, on one line, masked.
 * Until 2026-12-01 a stub stood here whatever the worker had said, and with it
 * the browser's word of the failure was lost on the way to the log.
 * @param {*} message - `message` of the worker's answer
 * @returns {string} the stub when the worker said nothing
 */
function workerSaid(message) {
  if (typeof message !== 'string') return WORKER_SAID_NOTHING
  const said = cut(message.split(/\r?\n/, 1)[0]
    .replace(USERINFO, '//<credential>@')
    .replace(ADDRESS, '<address>')
    .replace(CREDENTIAL, '<credential>')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .trim(), 0, WORKER_SAID_CHARS)
  return said || WORKER_SAID_NOTHING
}

// The application's accounts, in the order /api/getAllAccounts lists them: by them the letter of a proxy is
// counted (proxy-label.js). account.js says where to read them (setAccountList) — it cannot be required from
// here, for it requires this module.
let accountList = null

/**
 * Tell this module where the application's accounts are read (Qwen2API-byl).
 * @param {() => Object[]} listAccounts - The accounts, in the order the application lists them
 */
function setAccountList(listAccounts) {
  accountList = listAccounts
}

/**
 * The letter of the account's proxy, for the worker's lines (Qwen2API-byl), when there is one to send.
 * Nothing of it may cost a call: a list that cannot be read is as none.
 * @param {Object} account
 * @returns {Object} `{ proxyLabel }`, or `{}` when there is nothing to say
 */
function proxyLabel(account) {
  if (!accountList) return {}
  try {
    const label = proxyLabelOf(account, accountList())
    return label ? { proxyLabel: label } : {}
  } catch {
    return {}
  }
}

function workerHeaders() {
    const headers = {}
    if (config.signinWorkerToken) headers.authorization = `Bearer ${config.signinWorkerToken}`
    return headers
}

/**
 * What a failed call to the worker means in the app's terms: a SigninError
 * carrying the worker's own code (workerCode) for the log.
 * @param {Error & {response?: object}} error - As axios rejected it
 * @param {boolean} [timedOut] - A budget this module ran itself ran out
 * @param {boolean} [cancelled] - The app's own signal ended the call (Qwen2API-3bo; a whole-answer call too since Qwen2API-0d3)
 */
function workerFailure(error, timedOut = false, cancelled = false) {
    if (error.response) {
        const code = error.response.data?.code
        const failure = new SigninError(
            CODE_FOR_WORKER_CODE[code] || 'signin_upstream_error',
            error.response.status >= 500 ? 502 : error.response.status,
            workerSaid(error.response.data?.message),
            error.response.status
        )
        failure.sessionLost = SESSION_LOST_CODES.has(code)
        if (Number.isFinite(error.response.data?.retryAfterMs)) {
            failure.retryAfterMs = error.response.data.retryAfterMs
        }
        failure.workerCode = typeof code === 'string' ? code : null
        return failure
    }
    // The same code either way (callers branch on it); the log line should not blame a worker that is up and still working.
    if (timedOut || error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
        const failure = new SigninError('signin_transport_error', 502, 'Signin worker did not answer in time.')
        // Not a refusal: whatever the worker was asked goes on without the app.
        failure.timedOut = true
        return failure
    }
    if (cancelled) {
        // Not a fault of the worker's either (Qwen2API-3bo): the app ended the call itself, for a client that went away.
        const failure = new SigninError('signin_transport_error', 502, 'Signin worker call cancelled.')
        failure.cancelled = true
        return failure
    }
    return new SigninError('signin_transport_error', 502, 'Signin worker unreachable.')
}

/**
 * POST to the worker and return the axios response. Every worker failure
 * leaves as a SigninError carrying the worker's own code (workerCode) for the log.
 * @param {string} path
 * @param {Object} payload
 * @param {number} [timeoutMs] - Defaults to the configured worker budget: a
 *   full sign-in may wait in the worker's login line before it runs (Qwen2API-43a)
 * @param {Object} [options]
 * @param {AbortSignal} [options.signal] - Since Qwen2API-0d3 (2026-12-02): the app's own signal, for a client that went away while
 *   the call was out — as egressStream takes it since Qwen2API-3bo. Aborting it cancels the request at once, not at its budget's
 *   end, and the call ends in a SigninError with `cancelled`: the app gave the call up, nothing failed. A signal already ended
 *   when the call is made: the worker is not asked. What ends here is the app's side alone — the worker watches the connection of
 *   a streamed call and not of a whole-answer one, so the call in the page goes on to qwen.ai's answer or its timer
 * @returns {Promise<import('axios').AxiosResponse>}
 * @throws {SigninError} the worker refused, or could not be reached; the call was ended here, by the caller's signal (`cancelled`)
 */
async function postWorker(path, payload, timeoutMs = config.signinWorkerTimeoutMs, { signal } = {}) {
    const controller = new AbortController()
    // Since Qwen2API-0d3 (2026-12-02): the app's own signal, as egressStream takes it — through a controller of this call's own: axios
    // listens to a signal nobody else does, and the listener on the caller's comes off with the call, however it ended, so that a
    // signal living through many calls (a request's polls) collects none.
    let left = false
    const onLeft = () => {
        left = true
        controller.abort()
    }
    if (signal?.aborted) onLeft()
    else signal?.addEventListener('abort', onLeft, { once: true })
    let response
    try {
        response = await axios.post(`${config.signinWorkerUrl}${path}`, payload, {
            headers: workerHeaders(),
            timeout: timeoutMs,
            maxRedirects: 0,
            signal: controller.signal
        })
    } catch (error) {
        throw workerFailure(error, false, left)
    } finally {
        signal?.removeEventListener('abort', onLeft)
    }
    return response
}

async function callWorker(path, payload) {
    const response = await postWorker(path, payload)
    const { token, expiresAt, cookies } = response.data || {}
    if (typeof token !== 'string' || !token || !Array.isArray(cookies) || !Number.isFinite(expiresAt)) {
        throw new SigninError('signin_upstream_error', 502, 'Signin worker returned a malformed session.',
            response.status)
    }
    return { token, expiresAt, cookies }
}

// No call that a request makes reaches the worker for an account the app has
// removed (account-registry.js, Qwen2API-u50); the worker's own forget and
// the sign-in that adds an account are not a request's. What such a call ends
// with is not a lost session — no password sign-in follows it — nor the kind
// of failure a retry mends: the request ends there, and nothing is charged to
// the account.
const refuseRemoved = email => {
    if (!accountRemoved(email)) return
    throw Object.assign(new SigninError(ACCOUNT_REMOVED, 409, 'The account was removed from the app.'),
        { workerCode: 'account_removed', notAccountFault: true })
}

/**
 * Full interactive sign-in; returns a jar-backed session for the store.
 * The worker answers from the session it already holds while that one is
 * live; `force` asks for a real sign-in regardless (Qwen2API-43a), for a
 * session that was just refused upstream.
 */
async function acquireSession(email, password, account, { force = false } = {}) {
    const harvested = await callWorker('/session', {
        email,
        password,
        proxy: resolveProxyUrl(account),
        ...proxyLabel(account),
        ...(force ? { force: true } : {})
    })
    return { token: harvested.token, expiresAt: harvested.expiresAt, jar: store.jarFromCookies(harvested.cookies) }
}

/**
 * Silent renewal from the persisted profile; sessionLost errors mean "re-login".
 * @param {Object} [options]
 * @param {boolean} [options.force] - the session was refused upstream: reload
 *   the page live instead of answering from the worker's cache (Qwen2API-3ue.2)
 * @throws {SigninError} signin_account_removed — the app no longer has the account
 */
async function renewSession(email, account, { force = false } = {}) {
    refuseRemoved(email)
    const payload = { email, proxy: resolveProxyUrl(account), ...proxyLabel(account) }
    if (force) payload.force = true
    const harvested = await callWorker('/renew', payload)
    return { token: harvested.token, expiresAt: harvested.expiresAt, jar: store.jarFromCookies(harvested.cookies) }
}

// What /forget takes at the worker before the worker's own waits are over:
// the streams on the page get their moment to finish (20 s by default,
// RESIDENT_STREAM_WAIT_MS of the worker), then the whole-answer calls in
// flight (5 s), then the page closes (5 s). A sign-in or renewal still
// running for the account, or standing in the worker's line of page loads,
// is not waited for here: the worker finishes the job without the app.
const FORGET_TIMEOUT_MS = 35000

/**
 * The app dropped the account: the worker forgets it too (Qwen2API-2l0) — the
 * session it cached, with its silent-renew timer, and the resident page. An
 * account the worker never saw is forgotten all the same. Whether the browser
 * profile goes with it is the worker's own setting: deleted at once, or after
 * a pause (`deferred`, Qwen2API-t8s) that any request the worker then takes
 * for the account takes back — the sign-in of an adding again, a call.
 * @param {string} email
 * @param {number} [timeoutMs]
 * @returns {Promise<{session: boolean, page: boolean, profile: 'kept'|'deleted'|'deferred'|'absent'|'left',
 *   pending?: 'login'|'renewal'}>}
 *   what the worker dropped; `profile` says what became of the browser profile;
 *   `pending` when the worker gave up waiting for a sign-in or a renewal that
 *   kept starting for the account — it may leave a session behind after all
 * @throws {SigninError} the worker refused or did not answer
 */
async function forgetAccount(email, timeoutMs = FORGET_TIMEOUT_MS) {
    const answer = (await postWorker('/forget', { email }, timeoutMs)).data
    if (answer?.ok !== true || typeof answer.session !== 'boolean' || typeof answer.page !== 'boolean' ||
        !['kept', 'deleted', 'deferred', 'absent', 'left'].includes(answer.profile) ||
        (answer.pending !== undefined && !['login', 'renewal'].includes(answer.pending))) {
        throw new SigninError('signin_upstream_error', 502, 'Signin worker returned a malformed forget.')
    }
    const forgotten = { session: answer.session, page: answer.page, profile: answer.profile }
    if (answer.pending !== undefined) forgotten.pending = answer.pending
    return forgotten
}

// What the worker's own budget does not cover on /egress: opening the
// account's page if nobody has yet (Chromium start, chat root, a settled token).
const EGRESS_OPEN_MARGIN_MS = 60000

/**
 * One qwen.ai API call from inside the account's resident page
 * (Qwen2API-3ue.2). The worker answers 200 whenever the call left the page:
 * qwen.ai's status and body travel inside, along with the browser's live jar.
 * The HTTP budget is the worker's own on top of the call: an account's call
 * can wait behind that account's sign-in, and then for its page to open.
 * Giving up earlier would not stop the worker — it would leave a chat behind
 * and have the client's retry create another. Since Qwen2API-0d3 that is what a
 * client that went away makes of it all the same: its call is not waited out
 * here (`signal`), and what the worker was asked goes on without the app.
 *
 * @param {string} email
 * @param {Object} [account] - Account (its proxy opens the page)
 * @param {Object} request
 * @param {string} request.url - Absolute, or rooted at the chat origin
 * @param {string} [request.method]
 * @param {Object<string,string>} [request.headers]
 * @param {string} [request.body] - Passed through as text
 * @param {number} [request.timeoutMs] - Budget for the call inside the page
 * @param {Object} [options]
 * @param {AbortSignal} [options.signal] - Since Qwen2API-0d3 (2026-12-02): the send's signal (request.js#postChatRequest; of a poll, made
 *   from the client's watch — utils/client-gone.js#callWhileClientStays). A client that went away while the call was out cancels the
 *   request to the worker at once (postWorker); listened to until the worker answered. The call in the page is not the app's to
 *   cancel: the worker does not watch the connection of a whole-answer call, and the page goes on to qwen.ai's answer or its timer
 * @returns {Promise<{status:number, headers:Object, body:string, url:string, redirected:boolean, cookies:Object[]}>}
 * @throws {SigninError} the call was ended here, by the caller's signal (`cancelled`, Qwen2API-0d3);
 *   signin_account_removed — the app no longer has the account (refuseRemoved)
 */
async function egress(email, account, { url, method = 'POST', headers = {}, body, timeoutMs = 30000 }, { signal } = {}) {
    refuseRemoved(email)
    const answer = (await postWorker('/egress', {
        email, url, method, headers, body, timeoutMs, proxy: resolveProxyUrl(account), ...proxyLabel(account)
    }, timeoutMs + config.signinWorkerTimeoutMs + EGRESS_OPEN_MARGIN_MS, { signal })).data
    if (!Number.isInteger(answer?.status) || typeof answer.body !== 'string' || !Array.isArray(answer.cookies)) {
        throw new SigninError('signin_upstream_error', 502, 'Signin worker returned a malformed egress.')
    }
    return answer
}

// A worker refusal to a streamed call arrives as a stream of its own: its
// JSON is a few hundred bytes.
const ERROR_BODY_LIMIT = 16384

// What each event of the relay has to look like (signin-worker/server.js#relayEgress).
const RELAY_EVENTS = {
    head: event => Number.isInteger(event.status) && event.headers !== null && typeof event.headers === 'object',
    chunk: event => typeof event.data === 'string',
    end: () => true,
    error: event => typeof event.code === 'string'
}

// A line that is not an event — an old worker answering whole, a relay out of
// shape. The egress's fault: never the account's, and not a thing a retry mends.
// (The line itself stays out of the message: it may be a piece of an answer.)
const malformedRelay = detail => Object.assign(
    new Error(`Signin worker returned a malformed egress stream (${detail}).`),
    { code: 'EGRESS_RELAY_MALFORMED', workerCode: 'relay_malformed', notAccountFault: true }
)

const relayEvent = line => {
    let event
    try {
        event = JSON.parse(line)
    } catch { /* not an event: reported below */ }
    const shape = event && typeof event === 'object' && Object.hasOwn(RELAY_EVENTS, event.type)
        ? RELAY_EVENTS[event.type]
        : null
    if (!shape || !shape(event)) {
        throw malformedRelay(event && typeof event.type === 'string' ? `event type ${event.type}` : 'not an event')
    }
    return event
}

/**
 * The worker's relay as an async iterator of its events, one JSON object per
 * line (signin-worker/server.js#relayEgress). An `error` event is yielded
 * like any other: what it means for the caller is the caller's to say.
 *
 * Ending the iteration early is what tells the worker to stop: `return()`
 * lands in the finally, which closes the connection — and the worker, seeing
 * it go, aborts the fetch inside the page.
 */
async function* relayFrames(relay) {
    const decoder = new StringDecoder('utf8')
    let pending = ''
    try {
        for await (const chunk of relay) {
            pending += typeof chunk === 'string' ? chunk : decoder.write(chunk)
            for (;;) {
                const newline = pending.indexOf('\n')
                if (newline < 0) break
                const line = pending.slice(0, newline).trim()
                pending = pending.slice(newline + 1)
                if (line) yield relayEvent(line)
            }
        }
        const rest = (pending + decoder.end()).trim()
        if (rest) yield relayEvent(rest)
    } finally {
        relay.destroy?.()
    }
}

/**
 * The failure of a streamed call, in the terms of every other worker failure
 * (workerFailure) — which needs the worker's JSON, and to a streamed call
 * the worker sends that as a stream too.
 */
async function streamWorkerFailure(error, timedOut, cancelled = false) {
    const body = error.response?.data
    if (body && typeof body[Symbol.asyncIterator] === 'function') {
        const chunks = []
        let size = 0
        try {
            for await (const chunk of body) {
                size += chunk.length
                chunks.push(chunk)
                if (size >= ERROR_BODY_LIMIT) break
            }
        } catch { /* the body is all there was to read */ }
        try {
            error.response.data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
            error.response.data = null
        }
    }
    return workerFailure(error, timedOut, cancelled)
}

/**
 * One qwen.ai API call from inside the account's resident page, its answer
 * relayed as it arrives (Qwen2API-3ue.3): the streaming /egress. Resolves once
 * the worker took the call; the answer comes through `frames`.
 *
 * The budget is the whole-answer call's, and it covers nothing after the
 * worker started: a stream lasts as long as qwen.ai keeps talking, and its
 * silence is the worker's own timer to police (request.timeoutMs, inside the page).
 *
 * The app cancelling is it closing the relay: `frames` ending early, or
 * `close()`, destroys the connection, and the worker aborts the fetch inside
 * the page when it sees it go.
 *
 * Since Qwen2API-3bo (2026-12-01) `signal` does the same while there is no
 * relay to close yet — until the worker answers, and its answer is qwen.ai's
 * head (signin-worker/server.js#relayEgress): the connection goes, and the
 * worker, seeing it go, cuts the request inside the page instead of keeping
 * the page busy to the head on an answer nobody would read. Listened to until
 * the relay is handed over; from there closing it is the caller's.
 *
 * @param {string} email
 * @param {Object} [account] - Account (its proxy opens the page)
 * @param {Object} request - What egress() takes
 * @param {number} [request.timeoutMs] - How long qwen.ai may fall silent between two chunks
 * @param {object} [options]
 * @param {number} [options.budgetMs] - How long the worker may take to start
 *   the relay; by default the call's silence budget, the worker's own budget
 *   and the page's open, as for egress()
 * @param {AbortSignal} [options.signal] - Since Qwen2API-3bo (2026-12-01): the send's signal, a client that went away
 *   (browser-egress.js#openCompletions). Aborting it while the relay is waited for ends the call and closes the
 *   connection. Not listened to once the relay is handed over: `close()` from there
 * @returns {Promise<{frames: AsyncGenerator<Object>, close: () => void}>}
 * @throws {SigninError} the worker could not take the call; the call was ended here, by the budget (`timedOut`) or by
 *   the caller's signal (`cancelled`, Qwen2API-3bo); signin_account_removed — the app no longer has the account
 *   (refuseRemoved)
 */
async function egressStream(email, account, { url, method = 'POST', headers = {}, body, timeoutMs = 30000 },
    { budgetMs, signal } = {}) {
    refuseRemoved(email)
    const controller = new AbortController()
    let expired = false
    const timer = setTimeout(() => {
        expired = true
        controller.abort()
    }, budgetMs ?? (timeoutMs + config.signinWorkerTimeoutMs + EGRESS_OPEN_MARGIN_MS))
    // Since Qwen2API-3bo (2026-12-01): the app's own signal, for a client that went away while the call was out. The
    // worker answers with qwen.ai's head and nothing sooner, and takes no other word that the app gave the call up than
    // the connection going (signin-worker/server.js#relayEgress): so it is closed while the relay is still waited for,
    // and the request inside the page is cut at once — not left to wait the head out on an answer nobody would read
    // (on prod, 29.11: 120–170 s).
    let left = false
    const onLeft = () => {
        left = true
        controller.abort()
    }
    if (signal?.aborted) onLeft()
    else signal?.addEventListener('abort', onLeft, { once: true })
    let response
    try {
        response = await axios.post(`${config.signinWorkerUrl}/egress`, {
            email, url, method, headers, body, timeoutMs, proxy: resolveProxyUrl(account), stream: true, ...proxyLabel(account)
        }, {
            headers: workerHeaders(),
            responseType: 'stream',
            timeout: 0,
            maxRedirects: 0,
            signal: controller.signal
        })
    } catch (error) {
        throw await streamWorkerFailure(error, expired, left)
    } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onLeft)
    }
    const relay = response.data
    return {
        frames: relayFrames(relay),
        // For a relay that is never read, or read no further: the same closing of the connection.
        close: () => {
            controller.abort()
            relay.destroy?.()
        }
    }
}

module.exports = {
    acquireSession, renewSession, forgetAccount, egress, egressStream, setAccountList,
    EGRESS_OPEN_MARGIN_MS, FORGET_TIMEOUT_MS
}
