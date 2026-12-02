'use strict'

/*
 * The upload switch of a request bound to the account of its upload (Qwen2API-h4n, 2026-12-02).
 *
 * A request whose pictures were uploaded from an account's page is served by that account and no other
 * (Qwen2API-fjk): the request names it to its send, and no switch is made for it — not the whole retry's for a
 * session qwen.ai refused (Qwen2API-27f), not the one for the daily-limit notice (Qwen2API-0mj). The notice was
 * the costly one. Seen live on prod, 01.12.2026 01:10:06 UTC (image e97e71f): getstsToken and the upload on one
 * account, chats/new, and the answer was qwen's daily-limit notice of qwen3.8-max. The pair "account + model"
 * went out of rotation, the request could not leave the account, and the client got 429 insufficient_quota to
 * wait an hour for — while other accounts were free for the model.
 *
 * So when that account answers with the notice, the same pictures are uploaded again on the next account that
 * has no mark for the model, and the request is made there — from its start, as the whole retry makes it.
 *
 * The bytes. The upload sends them from the application: the token is asked for from the account's page, the
 * bytes go from here to the store (utils/upload.js#uploadFileToQwenOss). They are the client's data URI decoded
 * (utils/chat-helpers.js#normalizeMediaContentItem), and they are in no message by the time the notice comes —
 * the notice is the answer's text, read at the end of completions, and the request's body has held the links
 * alone since its middleware. So every upload a request makes is kept with its bytes by the one that makes it
 * (`uploads`, chat-helpers.js#normalizeMediaContentItem); the controller holds the list while the request is and
 * lets it go when the request is over — and here, once the pictures are uploaded again.
 *
 * A picture the cache answers is not an upload of this request's: normalizeMediaContentItem returns it before any
 * account is taken, so it binds nobody, and its link is left as it was in the first request.
 *
 * Once a request. The switch is the request's ONE re-ask, on the budget the whole retry goes by
 * (utils/whole-answer-retry.js#takeUploadSwitch): a death of the attempt after it gets no retry, and the notice
 * on the account it switched to is answered as the 429 it is. On the whole retry's own conditions — the client
 * there and told nothing, the request young enough — which the retry asks before this is called.
 *
 * What is not done here, and the answer is the notice's own error, as it was before:
 *   nothing_kept   the request names an account and kept no bytes: bound by hand, not by the middleware —
 *                  which keeps every upload.
 *   no_account     every other account is kept from the model; with every account out of the model for the
 *                  quota's sake, the error carries the wait of the soonest mark, as the request module's refusal
 *                  does (request.js#quotaRefusalFor).
 *   upload_failed  the upload on the other account failed: its own lines are in the log.
 * The client going away is let out as it is, ClientGoneError, whatever the upload said of it: before an upload
 * (as every step asks, utils/client-gone.js#assertClientStays), after one that failed under a client that is gone
 * — nothing failed, and nobody is left to answer.
 */

const { logger } = require('./logger')
const { isClientGone, assertClientStays, ClientGoneError } = require('./client-gone')
const { generateUUID } = require('./tools.js')
const { withQuotaWait } = require('./upstream-error.js')
// The module, not a binding: its upload is replaced in tests (tests/upload-account.test.js).
const uploadModule = require('./upload.js')
const { quotaRefusalFor } = require('./request.js')
const accountManager = require('./account.js')

// What the log lines are found by (tools/egress-log-watch.js, tools/prod-host/hour-stats.js).
const LOG = 'daily_limit_reupload'
const NOT_MADE = '附件重新上传未进行'

/**
 * `value` with every link of `links` — the ones the request's uploads were given — standing as the one of its
 * upload again. A link is an address of the store qwen made for this very upload: it is nowhere in the body
 * but where the application put it.
 * @param {*} value
 * @param {Map<string, string>} links
 * @returns {*}
 */
const withLinks = (value, links) => {
    if (typeof value === 'string') return links.get(value) || value
    if (Array.isArray(value)) return value.map(item => withLinks(item, links))
    if (value && typeof value === 'object') {
        const out = {}
        for (const [key, item] of Object.entries(value)) out[key] = withLinks(item, links)
        return out
    }
    return value
}

const notMade = (why) => logger.warn(`${NOT_MADE} (${LOG}, 原因: ${why})`, 'UPLOAD')

/**
 * Uploads the pictures of a request again, on the next account that has no mark for its model (Qwen2API-h4n) —
 * for a request bound to the account of its upload whose answer was the daily-limit notice.
 * @param {object} request
 * @param {Array<object>|null} request.uploads - What the request uploaded on `account`, as
 *   chat-helpers.js#normalizeMediaContentItem kept them: `{ mediaType, mimeType, filename, bytes, url }`
 * @param {{email?: string, token?: string}|null} request.account - The account of the upload, the one that gave the notice
 * @param {string|null} request.model - The upstream model of the request (upstreamModelOf): the next account is
 *   taken for it, as every send takes one
 * @param {object|null} [request.client] - What watchClient(req) returns: a client that goes away while an upload
 *   is out ends it (utils/upload.js#uploadFileToQwenOss), and nothing more is uploaded
 * @param {Error} notice - The error of the notice, as the caller is to answer it where nothing is done here
 * @returns {Promise<{account: object, body: (body: object) => object}|null>} The account the pictures are on now,
 *   and the request's body as it goes to it — or null: nothing was done, and the notice is answered as it was.
 *   With no account left and every one of them out of the model, the wait of the soonest mark is put on `notice`.
 * @throws {ClientGoneError} the client went away while an upload was out
 */
const uploadAgain = async ({ uploads, account, model, client = null }, notice) => {
    // Gone already: no account is taken and nothing is uploaded for a client that left.
    assertClientStays(client)
    const kept = (Array.isArray(uploads) ? uploads : []).filter(entry =>
        entry && typeof entry.url === 'string' && entry.url && Buffer.isBuffer(entry.bytes) && entry.bytes.length > 0)
    if (kept.length === 0) {
        notMade('nothing_kept')
        return null
    }
    // Taken for the model, as the request's own send would take one: the rotator passes over every account marked
    // for it — the one that gave the notice among them, its mark written as the notice was read —, and the account
    // of the upload is passed over by its name as well: the name says so where the mark did not take. The same
    // account back — one without a name to pass it over by — is no next account either.
    const next = accountManager.getAccount([account?.email].filter(Boolean), model)
    if (!next || next === account) {
        notMade('no_account')
        const refusal = quotaRefusalFor(model)
        if (refusal) withQuotaWait(notice, refusal.failure)
        return null
    }
    // One upload per link: the same picture twice in a request shares the link of its one upload.
    const links = new Map()
    let files = 0
    let bytes = 0
    // An upload that did not go through: the client's leaving, where it left meanwhile, and the switch's own word
    // otherwise — the notice is answered as it was.
    const failed = (error = null) => {
        if (isClientGone(error) || client?.gone() === true) throw new ClientGoneError()
        notMade('upload_failed')
        return null
    }
    try {
        for (const entry of kept) {
            if (links.has(entry.url)) continue
            // The type's own name (image/png → png), the name's ending, and the kind's stand-in.
            const named = String(entry.filename || '')
            const extension = String(entry.mimeType || '').split('/')[1] ||
                (named.includes('.') ? named.split('.').pop() : '') || (entry.mediaType === 'video' ? 'mp4' : 'png')
            const uploaded = await uploadModule.uploadFileToQwenOss(
                entry.bytes, `${generateUUID()}.${extension}`, next.token, next, client ? { client } : {}
            )
            if (!uploaded || uploaded.status !== 200 || typeof uploaded.file_url !== 'string' || !uploaded.file_url) {
                return failed()
            }
            links.set(entry.url, uploaded.file_url)
            files += 1
            bytes += entry.bytes.length
        }
    } catch (error) {
        return failed(error)
    }
    // The request is on the other account from here: its old uploads are nobody's now.
    uploads.length = 0
    logger.warn(
        `附件重新上传 (${LOG})：${files} 个文件（${bytes} 字节）上传到账户 ${next.email || 'unknown'}，请求改在该账户上进行`,
        'UPLOAD'
    )
    return { account: next, body: body => withLinks(body, links) }
}

module.exports = {
    uploadAgain,
    withLinks,
    UPLOAD_SWITCH_LOG: LOG
}
