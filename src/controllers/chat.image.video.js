const axios = require('axios')
const { logger } = require('../utils/logger.js')
const { setResponseHeaders } = require('./chat.js')
const accountManager = require('../utils/account.js')
const { generateChatID } = require('../utils/request.js')
const sessionPersistence = require('../utils/v2-session-persistence.js')
const { uploadFileToQwenOss } = require('../utils/upload.js')
const { parserModel, oneAccountForRequest, uploadAccountOf } = require('../utils/chat-helpers.js')
const { getDefaultModelByChatType } = require('../models/models-map.js')
const { getSsxmodForAccount } = require('../utils/ssxmod-manager')
const { applyProxyToAxiosConfig, getChatBaseUrl } = require('../utils/proxy-helper');
const { buildRequestHeaders } = require('../utils/header-profile')
const browserEgress = require('../utils/browser-egress.js')
const {
    assertChatChallengeBreakerClosed, bindChatChallengeContext, chatChallengeFrom,
    isWafChallengeError, noteChatChallengeAnswer, releaseChatProbe, ChatCreationError, isTransportInterruption
} = require('../utils/upstream-error.js')
const { ClientGoneError, isClientGone, watchClient, assertClientStays, sleepWhileClientStays, callWhileClientStays } = require('../utils/client-gone.js')

const DATA_URI_REGEX = /^data:(.+);base64,(.*)$/i
const HTTP_URL_REGEX = /^https?:\/\//i
// How long qwen.ai may take with a generation. To axios it is the whole call's
// budget; through the egress it is the silence between two pieces of the answer.
const GENERATION_TIMEOUT_MS = 1000 * 60 * 5

/**
 * A client that goes away takes its upstream with it on the paths of images
 * and video, as it does on the text paths (Qwen2API-3ue.10; the mechanism is
 * utils/client-gone.js, Qwen2API-mxs). The `client` each entry point makes with
 * watchClient(req) is passed down to the reading of the generation call, the
 * lookups in the chat and the polls of the video task. A caller that brings
 * none reads exactly as it did before.
 *
 * The closing is not a failure: every step asks whether the client is still
 * there before it goes on, and lets ClientGoneError out as it is — no error
 * line, no second attempt, no answer built for a client that is gone.
 */

/**
 * Closes `stream` when the client goes away: on the egress this closes the
 * relay, and the worker cancels the fetch inside the page when it sees the
 * relay go. A stream closed this way reports itself as a transport that broke,
 * so whether the closing was for the client is kept here, where it is known,
 * and not guessed from the code downstream.
 * @param {*} stream - The upstream body
 * @param {object|null} client - What watchClient returns
 * @returns {{closed: () => boolean, stop: () => void}}
 */
const closeStreamWithClient = (stream, client) => {
    let closed = false
    const unsubscribe = client
        ? client.onGone(() => {
            closed = true
            if (stream && typeof stream.destroy === 'function') stream.destroy()
        })
        : null
    return {
        closed: () => closed,
        stop: () => { if (unsubscribe) unsubscribe() }
    }
}

/**
 * What a read that failed is once the client is gone: the stream reports its
 * own closing as a transport that broke (ERR_STREAM_PREMATURE_CLOSE and the
 * like) — the code of a failure, and none happened. Whether the closing was
 * for the client is known here, where the stream was closed, and is not
 * guessed from the code; a transport that broke under a client already gone
 * is the same thing by another way. Anything else stays what it was: a quota
 * packet or a challenge is thrown by whoever read it, and is not hidden under
 * the client's leaving.
 */
const failedRead = (error, closing, client) => {
    if (closing.closed() || (client && client.gone() && isTransportInterruption(error))) return new ClientGoneError()
    return error
}

/**
 * The body by its 'data' events, each handed to `onChunk`, until it ends — for
 * as long as the client stays. A client that goes away has the stream closed
 * at once, and the read ends in ClientGoneError: a closed stream never ends.
 */
const readUpstreamEvents = async (responseStream, onChunk, client = null) => {
    const closing = closeStreamWithClient(responseStream, client)
    try {
        await new Promise((resolve, reject) => {
            let settled = false
            const settle = (outcome, value) => {
                if (settled) return
                settled = true
                outcome(value)
            }
            responseStream.on('data', onChunk)
            responseStream.on('end', () => settle(resolve))
            responseStream.on('error', error => settle(reject, error))
            responseStream.on('close', () => {
                // A stream closed for the client never ends: its close is what ends the read.
                if (closing.closed() || (client && client.gone())) settle(reject, new ClientGoneError())
            })
            // The client gone before a byte was read: the stream is closed already, and
            // none of the events above may ever come.
            if (closing.closed()) settle(reject, new ClientGoneError())
        })
        // The body ended just as the client left — under Bun the leaving is reported by
        // nothing but the socket's address, which the watch asks for on its own clock:
        // the read is over, and nobody is left for what it read.
        if (client && client.gone()) throw new ClientGoneError()
    } catch (error) {
        throw failedRead(error, closing, client)
    } finally {
        closing.stop()
    }
}

/**
 * 将上游响应体格式化为便于日志输出的对象
 * @param {*} payload - 原始响应体
 * @returns {*} 可序列化的日志对象
 */
const formatPayloadForLog = (payload) => {
    if (payload === undefined) {
        return null
    }

    if (Buffer.isBuffer(payload)) {
        return payload.toString('utf-8')
    }

    if (typeof payload === 'string') {
        const trimmedPayload = payload.trim()
        if (!trimmedPayload) {
            return ''
        }

        try {
            return JSON.parse(trimmedPayload)
        } catch (e) {
            return trimmedPayload.slice(0, 4000)
        }
    }

    if (typeof payload === 'object' && payload !== null) {
        if (typeof payload.on === 'function') {
            return '[stream]'
        }
        return payload
    }

    return payload
}

/**
 * 提取 Axios 错误的完整日志上下文
 * @param {Error} error - Axios 错误对象
 * @returns {object} 日志上下文
 */
const buildAxiosErrorLog = (error) => ({
    message: error?.message,
    code: error?.code,
    status: error?.response?.status,
    statusText: error?.response?.statusText,
    headers: error?.response?.headers,
    data: formatPayloadForLog(error?.response?.data)
})

/**
 * 图片/视频也走 /api/v2/chat/completions，同样会被 chat challenge 拦截：
 * 转成可重试的 503（带 retry_after），与聊天接口一致。
 */
const imageChallengeError = (challenge) => ({
    error: challenge.publicMessage,
    code: challenge.code,
    status: 503,
    retry_after: challenge.retryAfter
})

const parseUpstreamImageError = (data, source = data) => {
    try {
        const rawPayload = formatPayloadForLog(data)
        let payload = data

        if (Array.isArray(payload) && payload.length > 0) {
            payload = payload[0]
        }

        if (typeof payload === 'string') {
            payload = JSON.parse(payload)
        }

        const challenge = chatChallengeFrom(payload, source)
        if (challenge) {
            logger.error('图片/视频请求被上游 WAF 拦截 (chat challenge)', 'CHAT', '', { raw_response_body: rawPayload })
            return imageChallengeError(challenge)
        }

        // 只有明确 success=false 且带错误码时，才按上游错误包处理，避免误伤正常业务响应
        if (!payload || payload.success !== false || !payload.data?.code) {
            if (Array.isArray(payload?.choices)) noteChatChallengeAnswer(source)
            return null
        }

        const errorData = payload.data
        if (errorData.code === 'RateLimited') {
            const waitHours = errorData.num
            logger.error(`图片/视频生成额度已用尽，需等待约 ${waitHours || '未知'} 小时`, 'CHAT', '', {
                parsed_error: errorData,
                raw_response_body: rawPayload
            })
            return {
                error: `当前账号的该功能使用次数已达上限，${waitHours ? `请等待约 ${waitHours} 小时后再试` : '请稍后再试'}`,
                code: errorData.code,
                wait_hours: waitHours,
                status: 429
            }
        }

        logger.error('请求上游服务时出现错误', 'CHAT', '', {
            parsed_error: errorData,
            raw_response_body: rawPayload
        })
        return {
            error: errorData.details || errorData.code || 'Service error, please try again later',
            code: errorData.code,
            request_id: payload.request_id,
            status: errorData.code === 'Bad_Request' && /internal error/i.test(errorData.details || '') ? 502 : 500
        }
    } catch (e) {
        return null
    }
}

const parseUpstreamImageErrorFromText = (text, source) => {
    try {
        if (!text || typeof text !== 'string') {
            return null
        }

        // 图片接口在额度耗尽时可能返回普通 JSON 文本而不是 SSE，需要在流结束后补做一次识别
        return parseUpstreamImageError(JSON.parse(text), source)
    } catch (e) {
        return null
    }
}

/**
 * 流结束后的兜底：从整段原始文本里找出可识别的上游错误。
 *
 * 不能只试 `JSON.parse(整段)`：上游有时把 JSON 包在 `data:` 前缀里发（额度耗尽的
 * 非流式响应就是这样），整段 JSON.parse 会失败，WAF/业务错误就整个滑过去被当成成功。
 * 这里复用流式路径同一个 parseSsePayloads，两种形态都拆得开。
 * @param {string} text - 上游原始文本
 * @returns {object|null} 上游错误，未识别到则为 null
 */
const parseUpstreamErrorFromRawText = (text, source) => {
    if (!text || typeof text !== 'string') {
        return null
    }

    const trimmed = text.trim()
    if (!trimmed) {
        return null
    }

    // La página de captcha del WAF llega como HTML y no se deja ver por ninguna de las
    // ramas de abajo (no hay `data:`, no es JSON). Se comprueba primero.
    const htmlChallenge = chatChallengeFrom(trimmed, source)
    if (htmlChallenge) {
        logger.error('图片/视频上游返回 WAF/captcha HTML 页面，需人工验证', 'CHAT', '', {
            raw_preview: trimmed.slice(0, 200)
        })
        return imageChallengeError(htmlChallenge)
    }

    const fromWholeText = parseUpstreamImageErrorFromText(trimmed, source)
    if (fromWholeText) {
        return fromWholeText
    }

    for (const payload of parseSsePayloads(trimmed, true).payloads) {
        const parsed = parseUpstreamImageError(payload, source)
        if (parsed) {
            return parsed
        }
    }

    return null
}

// t2v may return HTML or a data:-wrapped frame despite asking Axios for JSON.
const parseUpstreamBody = (data, source = data) => (
    typeof data === 'string' ? parseUpstreamErrorFromRawText(data, source) : parseUpstreamImageError(data, source)
)

/**
 * 收集对象中的所有值
 * @param {*} payload - 任意负载
 * @param {Set<object>} visited - 已访问对象集合
 * @returns {Array<*>} 所有嵌套值
 */
const collectNestedValues = (payload, visited = new Set()) => {
    if (!payload || typeof payload !== 'object') {
        return []
    }

    if (visited.has(payload)) {
        return []
    }
    visited.add(payload)

    if (Array.isArray(payload)) {
        return payload.flatMap(item => [item, ...collectNestedValues(item, visited)])
    }

    return Object.values(payload).flatMap(item => [item, ...collectNestedValues(item, visited)])
}

/**
 * 解析 SSE 缓冲区中的 `data:` 负载
 * @param {string} buffer - SSE 缓冲区
 * @param {boolean} flush - 是否强制解析剩余内容
 * @returns {{ payloads: string[], buffer: string }} 解析结果
 */
const parseSsePayloads = (buffer, flush = false) => {
    const input = flush ? `${buffer}\n\n` : buffer
    const events = input.split(/\r?\n\r?\n/)
    const payloads = []
    const remainBuffer = flush ? '' : (events.pop() || '')

    for (const event of events) {
        const dataLines = event
            .split(/\r?\n/)
            .filter(item => item.trim().startsWith('data:'))
            .map(item => item.replace(/^data:\s*/, '').trim())
            .filter(Boolean)

        if (dataLines.length === 0) {
            continue
        }

        const payload = dataLines.join('\n').trim()
        if (payload && payload !== '[DONE]') {
            payloads.push(payload)
        }
    }

    return {
        payloads,
        buffer: remainBuffer
    }
}

/**
 * 从文本中提取首个资源链接
 * @param {string} text - 文本内容
 * @returns {string|null} 资源链接
 */
const extractResourceUrlFromText = (text) => {
    if (!text || typeof text !== 'string') {
        return null
    }

    const markdownUrl = text.match(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/i)?.[1]
    if (markdownUrl) {
        return markdownUrl
    }

    const downloadUrl = text.match(/\[Download [^\]]+\]\((https?:\/\/[^\s)]+)\)/i)?.[1]
    if (downloadUrl) {
        return downloadUrl
    }

    const plainUrl = text.match(/https?:\/\/[^\s<>"')\]]+/i)?.[0]
    return plainUrl || null
}

/**
 * 从文本中提取视频任务 ID
 * @param {string} text - 文本内容
 * @returns {string|null} 视频任务 ID
 */
const extractVideoTaskIDFromText = (text) => {
    if (!text || typeof text !== 'string') {
        return null
    }

    const patterns = [
        /"task_id"\s*:\s*"([^"]+)"/i,
        /"taskId"\s*:\s*"([^"]+)"/i,
        /task_id\s*[:=]\s*["']?([a-zA-Z0-9._-]+)["']?/i,
        /taskId\s*[:=]\s*["']?([a-zA-Z0-9._-]+)["']?/i,
        /"id"\s*:\s*"([^"]+)"[\s\S]{0,120}"task_status"/i
    ]

    for (const pattern of patterns) {
        const matchedTaskID = text.match(pattern)?.[1]
        if (matchedTaskID && matchedTaskID.trim() !== '') {
            return matchedTaskID.trim()
        }
    }

    return null
}

/**
 * 从文本中提取响应 ID
 * @param {string} text - 文本内容
 * @returns {string[]} 响应 ID 列表
 */
const extractResponseIDsFromText = (text) => {
    if (!text || typeof text !== 'string') {
        return []
    }

    const responseIDs = []
    const patterns = [
        /"response_id"\s*:\s*"([^"]+)"/ig,
        /"responseId"\s*:\s*"([^"]+)"/ig
    ]

    for (const pattern of patterns) {
        let matched
        while ((matched = pattern.exec(text)) !== null) {
            const responseID = matched[1]?.trim()
            if (responseID && !responseIDs.includes(responseID)) {
                responseIDs.push(responseID)
            }
        }
    }

    return responseIDs
}

/**
 * 从上游响应中提取资源链接
 * @param {*} payload - 上游响应负载
 * @returns {string|null} 资源链接
 */
const extractResourceUrlFromPayload = (payload) => {
    if (!payload) {
        return null
    }

    if (Array.isArray(payload)) {
        for (const item of payload) {
            const matchedUrl = extractResourceUrlFromPayload(item)
            if (matchedUrl) {
                return matchedUrl
            }
        }
        return null
    }

    if (typeof payload === 'string') {
        const trimmedPayload = payload.trim()

        if ((trimmedPayload.startsWith('{') || trimmedPayload.startsWith('['))) {
            try {
                const parsedPayload = JSON.parse(trimmedPayload)
                const matchedUrl = extractResourceUrlFromPayload(parsedPayload)
                if (matchedUrl) {
                    return matchedUrl
                }
            } catch (e) {
            }
        }

        return extractResourceUrlFromText(trimmedPayload)
    }

    if (typeof payload !== 'object') {
        return null
    }

    const directCandidates = [
        payload.content,
        payload.url,
        payload.image,
        payload.video,
        payload.video_url,
        payload.videoUrl,
        payload.download_url,
        payload.downloadUrl,
        payload.file_url,
        payload.resource_url,
        payload.resourceUrl,
        payload.output_url,
        payload.result_url,
        payload.final_url,
        payload.finalUrl,
        payload.uri
    ]

    for (const candidate of directCandidates) {
        const matchedUrl = extractResourceUrlFromPayload(candidate)
        if (matchedUrl) {
            return matchedUrl
        }
    }

    const nestedCandidates = [
        payload.data,
        payload.message,
        payload.delta,
        payload.extra,
        payload.choices,
        payload.messages,
        payload.output,
        payload.result,
        payload.results,
        payload.urls,
        payload.files,
        payload.image_list,
        payload.video_list
    ]

    for (const candidate of nestedCandidates) {
        const matchedUrl = extractResourceUrlFromPayload(candidate)
        if (matchedUrl) {
            return matchedUrl
        }
    }

    for (const candidate of collectNestedValues(payload)) {
        const matchedUrl = extractResourceUrlFromPayload(candidate)
        if (matchedUrl) {
            return matchedUrl
        }
    }

    return null
}

/**
 * 从上游响应中提取响应 ID
 * @param {*} payload - 上游响应负载
 * @returns {string[]} 响应 ID 列表
 */
const extractResponseIDsFromPayload = (payload) => {
    if (!payload) {
        return []
    }

    if (Array.isArray(payload)) {
        return payload.flatMap(item => extractResponseIDsFromPayload(item))
    }

    if (typeof payload === 'string') {
        const trimmedPayload = payload.trim()
        if (!trimmedPayload) {
            return []
        }

        try {
            return extractResponseIDsFromPayload(JSON.parse(trimmedPayload))
        } catch (e) {
            return extractResponseIDsFromText(trimmedPayload)
        }
    }

    if (typeof payload !== 'object') {
        return []
    }

    const responseIDs = []
    const pushResponseID = (responseID) => {
        if ((typeof responseID === 'string' || typeof responseID === 'number') && String(responseID).trim() !== '') {
            const normalizedResponseID = String(responseID).trim()
            if (!responseIDs.includes(normalizedResponseID)) {
                responseIDs.push(normalizedResponseID)
            }
        }
    }

    pushResponseID(payload.response_id)
    pushResponseID(payload.responseId)
    pushResponseID(payload?.response?.created?.response_id)
    pushResponseID(payload?.response?.created?.responseId)

    for (const candidate of collectNestedValues(payload)) {
        for (const nestedID of extractResponseIDsFromPayload(candidate)) {
            pushResponseID(nestedID)
        }
    }

    return responseIDs
}

/**
 * 从上游响应中提取视频任务 ID
 * @param {*} payload - 上游响应负载
 * @returns {string|null} 视频任务 ID
 */
const extractVideoTaskIdentifiersFromPayload = (payload) => {
    if (!payload) {
        return []
    }

    if (Array.isArray(payload)) {
        const taskIDs = []
        for (const item of payload) {
            for (const taskID of extractVideoTaskIdentifiersFromPayload(item)) {
                if (!taskIDs.includes(taskID)) {
                    taskIDs.push(taskID)
                }
            }
        }
        return taskIDs
    }

    if (typeof payload === 'string') {
        const trimmedPayload = payload.trim()
        if (!trimmedPayload) {
            return []
        }

        try {
            return extractVideoTaskIdentifiersFromPayload(JSON.parse(trimmedPayload))
        } catch (e) {
            const taskID = extractVideoTaskIDFromText(trimmedPayload)
            return taskID ? [taskID] : []
        }
    }

    if (typeof payload !== 'object') {
        return []
    }

    const taskIDs = []
    const pushTaskID = (taskID) => {
        if ((typeof taskID === 'string' || typeof taskID === 'number') && String(taskID).trim() !== '') {
            const normalizedTaskID = String(taskID).trim()
            if (!taskIDs.includes(normalizedTaskID)) {
                taskIDs.push(normalizedTaskID)
            }
        }
    }

    pushTaskID(payload.task_id)
    pushTaskID(payload.taskId)
    pushTaskID(payload?.wanx?.task_id)
    pushTaskID(payload?.output?.task_id)
    pushTaskID(payload?.result?.task_id)
    pushTaskID(payload?.results?.task_id)
    pushTaskID(payload.response_id)
    pushTaskID(payload.responseId)

    const nestedCandidates = [
        payload.wanx,
        payload.data,
        payload.message,
        payload.delta,
        payload.extra,
        payload.choices,
        payload.messages,
        payload.output,
        payload.result,
        payload.results
    ]

    for (const candidate of nestedCandidates) {
        for (const taskID of extractVideoTaskIdentifiersFromPayload(candidate)) {
            pushTaskID(taskID)
        }
    }

    const isTaskPayload = payload.task_status || payload.status === 'pending' || payload.status === 'running' || payload.type === 'task' || /task/i.test(payload.object || '')
    if (isTaskPayload && (typeof payload.id === 'string' || typeof payload.id === 'number') && String(payload.id).trim() !== '') {
        pushTaskID(payload.id)
    }

    for (const candidate of collectNestedValues(payload)) {
        for (const taskID of extractVideoTaskIdentifiersFromPayload(candidate)) {
            pushTaskID(taskID)
        }
    }

    return taskIDs
}

/**
 * 判断是否属于可重试的上游生成错误
 * @param {object|null} upstreamError - 上游错误
 * @returns {boolean} 是否可重试
 */
const isRetryableUpstreamError = (upstreamError) => {
    if (!upstreamError) {
        return false
    }

    return upstreamError.code === 'Bad_Request' && /internal error/i.test(upstreamError.error || '')
}

/**
 * 向下游发送上游错误
 * @param {object} res - Express 响应对象
 * @param {object} upstreamError - 上游错误
 * @returns {*} 响应结果
 */
const sendUpstreamError = (res, upstreamError) => {
    const { status, ...payload } = upstreamError
    if (Number(payload.retry_after) > 0) res.set({ 'Retry-After': String(payload.retry_after) })
    return res.status(status || 500).json(payload)
}

/**
 * 构造图片消息内容
 * @param {string} contentUrl - 图片链接
 * @returns {string} 图片消息内容
 */
const buildImageContent = (contentUrl) => `![image](${contentUrl})`

/**
 * 构造视频消息内容
 * @param {string} contentUrl - 视频链接
 * @returns {string} 视频消息内容
 */
const buildVideoContent = (contentUrl) => `\n<video controls="controls">\n${contentUrl}\n</video>\n\n[Download Video](${contentUrl})\n`

/**
 * 解析可能为 JSON 字符串的请求字段
 * @param {*} value - 原始值
 * @returns {*} 解析后的值
 */
const parseMaybeJSON = (value) => {
    if (typeof value !== 'string') {
        return value
    }

    const trimmedValue = value.trim()
    if (!trimmedValue) {
        return value
    }

    try {
        return JSON.parse(trimmedValue)
    } catch (e) {
        return value
    }
}

/**
 * 统一转为数组
 * @param {*} value - 原始值
 * @returns {Array<*>} 数组结果
 */
const ensureArray = (value) => {
    const parsedValue = parseMaybeJSON(value)

    if (parsedValue === undefined || parsedValue === null || parsedValue === '') {
        return []
    }

    return Array.isArray(parsedValue) ? parsedValue : [parsedValue]
}

/**
 * 规范化 OpenAI 风格尺寸参数
 * @param {string} size - 原始尺寸
 * @returns {string|undefined} 规范化后的尺寸
 */
const normalizeOpenAIImageVideoSize = (size) => {
    if (!size) {
        return undefined
    }

    const normalizedSizeMap = {
        '1024x1024': '1:1',
        '1536x1024': '4:3',
        '1024x1536': '3:4',
        '1792x1024': '16:9',
        '1024x1792': '9:16'
    }

    return normalizedSizeMap[size] || size
}

/**
 * 统一构造 OpenAI 风格错误响应
 * @param {object} res - Express 响应对象
 * @param {*} error - 错误对象
 * @returns {*} 响应结果
 */
const sendOpenAIErrorResponse = (res, error) => {
    const status = error?.status || 500
    const message = error?.error || error?.message || 'Service error, please try again later'
    if (Number(error?.retry_after) > 0) res.set({ 'Retry-After': String(error.retry_after) })

    return res.status(status).json({
        error: {
            message,
            type: status >= 500 ? 'server_error' : 'invalid_request_error',
            ...(error?.code ? { code: error.code } : {})
        }
    })
}

/**
 * 下载资源并转换为 Base64
 * @param {string} contentUrl - 资源链接
 * @returns {Promise<string>} Base64 内容
 */
const downloadAssetAsBase64 = async (contentUrl, account) => {
    const requestConfig = {
        responseType: 'arraybuffer',
        timeout: 1000 * 60 * 2
    }

    applyProxyToAxiosConfig(requestConfig, account);

    const responseData = await axios.get(contentUrl, requestConfig)
    return Buffer.from(responseData.data).toString('base64')
}

/**
 * 构造 OpenAI 图像响应项
 * @param {string} contentUrl - 图片链接
 * @param {string} responseFormat - 输出格式
 * @returns {Promise<object>} 图像响应项
 */
const buildOpenAIImageResultItem = async (contentUrl, responseFormat) => {
    if (responseFormat === 'b64_json') {
        return {
            b64_json: await downloadAssetAsBase64(contentUrl)
        }
    }

    return {
        url: contentUrl
    }
}

/**
 * 从请求对象中提取内联媒体链接
 * @param {*} value - 原始媒体值
 * @param {string} mediaType - 媒体类型
 * @returns {string|null} 媒体链接
 */
const extractInlineMediaURL = (value, mediaType) => {
    const parsedValue = parseMaybeJSON(value)

    if (typeof parsedValue === 'string') {
        return parsedValue
    }

    if (!parsedValue || typeof parsedValue !== 'object') {
        return null
    }

    if (mediaType === 'video') {
        return parsedValue.url || parsedValue.video || parsedValue.video_url?.url || parsedValue.input_video?.url || parsedValue.input_video?.video_url || null
    }

    return parsedValue.url || parsedValue.image || parsedValue.image_url?.url || null
}

/**
 * 构造内部媒体内容项
 * @param {string} mediaType - 媒体类型
 * @param {string} mediaURL - 媒体链接
 * @returns {object} 内部媒体内容项
 */
const buildInternalMediaItem = (mediaType, mediaURL) => {
    if (mediaType === 'video') {
        return {
            type: 'video',
            video: mediaURL
        }
    }

    return {
        type: 'image',
        image: mediaURL
    }
}

/**
 * 上传 multipart 文件并构造内部媒体内容项
 * @param {object} file - multer 文件对象
 * @param {string} mediaType - 媒体类型
 * @param {(() => object|null)|null} [requestAccount] - 该请求所用的那一个账户（chat-helpers.js#oneAccountForRequest）：
 *   图片从它的页面传上去，生成也在它上面建（Qwen2API-fjk）；不带则照旧由轮换器取
 * @returns {Promise<object>} 内部媒体内容项
 */
const uploadMultipartMediaFile = async (file, mediaType, requestAccount = null, client = null) => {
    if (!file?.buffer) {
        throw new Error('上传文件内容为空')
    }

    const fallbackExtension = mediaType === 'video' ? 'mp4' : 'png'
    const originalFilename = file.originalname || `upload.${fallbackExtension}`
    const uploadAccount = uploadAccountOf(requestAccount)
    const uploadResult = await uploadFileToQwenOss(file.buffer, originalFilename, uploadAccount ? uploadAccount.token : null, uploadAccount, client ? { client } : {})

    if (!uploadResult || uploadResult.status !== 200) {
        throw new Error('文件上传失败')
    }

    return buildInternalMediaItem(mediaType, uploadResult.file_url)
}

/**
 * 将内联媒体参数转换为内部媒体内容项
 * @param {*} value - 原始媒体值
 * @param {string} mediaType - 媒体类型
 * @param {(() => object|null)|null} [requestAccount] - 该请求所用的那一个账户（Qwen2API-fjk），同 uploadMultipartMediaFile
 * @returns {Promise<object|null>} 内部媒体内容项
 */
const normalizeInlineMediaItem = async (value, mediaType, requestAccount = null, client = null) => {
    const mediaURL = extractInlineMediaURL(value, mediaType)
    if (!mediaURL) {
        return null
    }

    if (HTTP_URL_REGEX.test(mediaURL)) {
        return buildInternalMediaItem(mediaType, mediaURL)
    }

    const matchedDataURI = mediaURL.match(DATA_URI_REGEX)
    if (!matchedDataURI) {
        return buildInternalMediaItem(mediaType, mediaURL)
    }

    const mimeType = matchedDataURI[1]
    const base64Content = matchedDataURI[2]
    const fileExtension = mimeType?.split('/')[1] || (mediaType === 'video' ? 'mp4' : 'png')
    const uploadAccount = uploadAccountOf(requestAccount)
    const uploadResult = await uploadFileToQwenOss(Buffer.from(base64Content, 'base64'), `upload.${fileExtension}`, uploadAccount ? uploadAccount.token : null, uploadAccount, client ? { client } : {})

    if (!uploadResult || uploadResult.status !== 200) {
        throw new Error('文件上传失败')
    }

    return buildInternalMediaItem(mediaType, uploadResult.file_url)
}

/**
 * 收集请求中的媒体内容项
 * @param {object} req - Express 请求对象
 * @param {string} fieldName - 字段名
 * @param {string} mediaType - 媒体类型
 * @param {(() => object|null)|null} [requestAccount] - 该请求所用的那一个账户（Qwen2API-fjk），同 uploadMultipartMediaFile
 * @returns {Promise<Array<object>>} 媒体内容项列表
 */
const collectRequestMediaItems = async (req, fieldName, mediaType, requestAccount = null, client = null) => {
    const mediaItems = []
    const matchedFiles = (req.files || []).filter(file => file.fieldname === fieldName)

    for (const file of matchedFiles) {
        mediaItems.push(await uploadMultipartMediaFile(file, mediaType, requestAccount, client))
    }

    for (const value of ensureArray(req.body?.[fieldName])) {
        const normalizedMediaItem = await normalizeInlineMediaItem(value, mediaType, requestAccount, client)
        if (normalizedMediaItem) {
            mediaItems.push(normalizedMediaItem)
        }
    }

    return mediaItems
}

/**
 * 解析请求模型，未显式传入时按能力选择默认模型
 * @param {string} model - 请求模型
 * @param {string} chatType - 聊天类型
 * @returns {Promise<string>} 可直接发送到上游的模型 ID
 */
const resolveRequestedModel = async (model, chatType) => {
    if (model) {
        return parserModel(model)
    }

    const defaultModel = await getDefaultModelByChatType(chatType)
    return defaultModel || parserModel(model)
}

/**
 * 读取视频上游流并提取任务信息
 * @param {*} responseStream - 上游响应流
 * @param {object|null} [client] - 该请求客户端的离开信号（utils/client-gone.js#watchClient）
 * @returns {Promise<{ upstreamError: object|null, contentUrl: string|null, videoTaskID: string|null, videoTaskCandidates: string[], responseIDs: string[], rawPreview: string }>} 解析结果
 * @throws {ClientGoneError} 客户端已离开，上游流已随之关闭
 */
const readVideoUpstreamResult = async (responseStream, client = null) => {
    if (!responseStream || typeof responseStream.on !== 'function') {
        const videoTaskCandidates = extractVideoTaskIdentifiersFromPayload(responseStream)
        const responseIDs = extractResponseIDsFromPayload(responseStream)
        return {
            upstreamError: parseUpstreamBody(responseStream, responseStream),
            contentUrl: extractResourceUrlFromPayload(responseStream),
            videoTaskID: videoTaskCandidates[0] || null,
            videoTaskCandidates,
            responseIDs,
            rawPreview: typeof responseStream === 'string' ? responseStream.slice(0, 400) : ''
        }
    }

    const decoder = new TextDecoder('utf-8')
    let rawText = ''
    let buffer = ''
    let upstreamError = null
    let contentUrl = null
    const videoTaskCandidates = []
    const responseIDs = []
    const pushVideoTaskCandidate = (taskID) => {
        if (taskID && !videoTaskCandidates.includes(taskID)) {
            videoTaskCandidates.push(taskID)
        }
    }
    const pushResponseID = (responseID) => {
        if (responseID && !responseIDs.includes(responseID)) {
            responseIDs.push(responseID)
        }
    }

    const applyPayload = (payload) => {
        if (!upstreamError) {
            upstreamError = parseUpstreamImageError(payload, responseStream)
        }

        if (!contentUrl) {
            contentUrl = extractResourceUrlFromPayload(payload)
        }

        for (const taskID of extractVideoTaskIdentifiersFromPayload(payload)) {
            pushVideoTaskCandidate(taskID)
        }

        for (const responseID of extractResponseIDsFromPayload(payload)) {
            pushResponseID(responseID)
        }
    }

    const onChunk = (chunk) => {
        const decoded = decoder.decode(chunk, { stream: true })
        rawText += decoded
        buffer += decoded

        const parsedResult = parseSsePayloads(buffer)
        buffer = parsedResult.buffer

        for (const payload of parsedResult.payloads) {
            applyPayload(payload)
        }
    }

    // For as long as the client stays: gone, the stream is closed and this throws ClientGoneError.
    await readUpstreamEvents(responseStream, onChunk, client)

    const flushedResult = parseSsePayloads(buffer, true)
    for (const payload of flushedResult.payloads) {
        applyPayload(payload)
    }

    const trimmedRawText = rawText.trim()
    if (!upstreamError) {
        upstreamError = parseUpstreamErrorFromRawText(trimmedRawText, responseStream)
    }

    if (!contentUrl) {
        contentUrl = extractResourceUrlFromPayload(trimmedRawText)
    }

    for (const taskID of extractVideoTaskIdentifiersFromPayload(trimmedRawText)) {
        pushVideoTaskCandidate(taskID)
    }

    return {
        upstreamError,
        contentUrl,
        videoTaskID: videoTaskCandidates[0] || null,
        videoTaskCandidates,
        responseIDs,
        rawPreview: trimmedRawText.slice(0, 400)
    }
}

/**
 * 读取图片上游流并提取响应信息
 * @param {*} responseStream - 上游响应流
 * @param {object|null} [client] - 该请求客户端的离开信号（utils/client-gone.js#watchClient）
 * @returns {Promise<{ upstreamError: object|null, contentUrl: string|null, responseIDs: string[], rawPreview: string }>} 解析结果
 * @throws {ClientGoneError} 客户端已离开，上游流已随之关闭
 */
const readImageUpstreamResult = async (responseStream, client = null) => {
    if (!responseStream || typeof responseStream.on !== 'function') {
        return {
            upstreamError: parseUpstreamBody(responseStream, responseStream),
            contentUrl: extractResourceUrlFromPayload(responseStream),
            responseIDs: extractResponseIDsFromPayload(responseStream),
            rawPreview: typeof responseStream === 'string' ? responseStream.slice(0, 400) : ''
        }
    }

    const decoder = new TextDecoder('utf-8')
    let rawText = ''
    let buffer = ''
    let upstreamError = null
    let contentUrl = null
    const responseIDs = []
    const pushResponseID = (responseID) => {
        if (responseID && !responseIDs.includes(responseID)) {
            responseIDs.push(responseID)
        }
    }

    const applyPayload = (payload) => {
        if (!upstreamError) {
            upstreamError = parseUpstreamImageError(payload, responseStream)
        }

        if (!contentUrl) {
            contentUrl = extractResourceUrlFromPayload(payload)
        }

        for (const responseID of extractResponseIDsFromPayload(payload)) {
            pushResponseID(responseID)
        }
    }

    const onChunk = (chunk) => {
        const decoded = decoder.decode(chunk, { stream: true })
        rawText += decoded
        buffer += decoded

        const parsedResult = parseSsePayloads(buffer)
        buffer = parsedResult.buffer

        for (const payload of parsedResult.payloads) {
            applyPayload(payload)
        }
    }

    // For as long as the client stays: gone, the stream is closed and this throws ClientGoneError.
    await readUpstreamEvents(responseStream, onChunk, client)

    const flushedResult = parseSsePayloads(buffer, true)
    for (const payload of flushedResult.payloads) {
        applyPayload(payload)
    }

    const trimmedRawText = rawText.trim()
    if (!upstreamError) {
        upstreamError = parseUpstreamErrorFromRawText(trimmedRawText, responseStream)
    }

    if (!contentUrl) {
        contentUrl = extractResourceUrlFromPayload(trimmedRawText)
    }

    for (const responseID of extractResponseIDsFromPayload(trimmedRawText)) {
        pushResponseID(responseID)
    }

    return {
        upstreamError,
        contentUrl,
        responseIDs,
        rawPreview: trimmedRawText.slice(0, 400)
    }
}

/**
 * 拉取聊天详情
 * @param {string} chatID - 对话 ID
 * @param {string} token - 访问令牌（直接路径用）
 * @param {Object} account - 账户对象：egress 模式下调用从它的页面发出（直接路径不用它，账号按 token 查）
 * @param {AbortSignal|null} [signal] - Since Qwen2API-0d3: the client's leaving as a signal (made per call by utils/client-gone.js#callWhileClientStays).
 *   A client that goes away while the call is out cancels the call to the worker at once, and the call ends in ClientGoneError
 * @returns {Promise<object|null>} 聊天详情
 * @throws {ChatCreationError} egress 模式：signin-worker 没能承载调用；或 qwen.ai 拒绝了会话 /
 *   返回了 WAF challenge 页面，而恢复无济于事——拒绝重复了一次，或恢复被节流、无从进行
 *   （Qwen2API-03v）。qwen.ai 自己的其它回答（含非 2xx）照旧读作 null。直接路径照旧把任何失败读作 null
 * @throws {ClientGoneError} the client went away while the call was out (Qwen2API-0d3)
 */
const getChatDetail = async (chatID, token, account, signal = null) => {
    try {
        const chatBaseUrl = getChatBaseUrl()
        // From the account's page, on the page's own session (Qwen2API-03v): the
        // app's token is no Bearer qwen.ai takes, and plain Node TLS is not let through.
        if (browserEgress.enabled()) {
            const response = await browserEgress.egressJson({ account, url: `${chatBaseUrl}/api/v2/chats/${chatID}`, signal })
            return response.data || null
        }
        // 通过 token 反查 account 解析账号级代理（找不到则回退到全局 PROXY_URL）
        const directAccount = accountManager.getAccountByToken(token)
        // Antidetect: per-account fingerprint headers replace static block
        const ssxmod = getSsxmodForAccount(directAccount)
        const headers = buildRequestHeaders(directAccount, {
            chatBaseUrl,
            token,
            ssxmodItna: ssxmod.ssxmod_itna,
            ssxmodItna2: ssxmod.ssxmod_itna2,
            extra: {
                'Authorization': `Bearer ${token}`
            }
        })

        const requestConfig = {
            headers
        }

        applyProxyToAxiosConfig(requestConfig, directAccount);

        const responseData = await axios.get(`${chatBaseUrl}/api/v2/chats/${chatID}`, requestConfig)
        return responseData.data || null
    } catch (error) {
        // The client went away while the call was out (Qwen2API-0d3): no failure of the lookup, and nothing is said of it.
        if (isClientGone(error)) throw error
        logger.error(`获取聊天详情失败 (${chatID})`, 'CHAT', '', buildAxiosErrorLog(error))
        // What qwen.ai answered is what it answered, and the caller polls on as
        // it always did. What the egress could not get answered — the session
        // refused twice, a challenge twice, a worker that could not carry the
        // call — is not "not ready yet": read as null it would be polled for
        // the twenty minutes a video task is given (Qwen2API-03v).
        if (browserEgress.enabled() && error instanceof ChatCreationError) throw error
        return null
    }
}

/**
 * 从聊天详情中提取资源与任务信息
 * @param {*} chatDetail - 聊天详情
 * @param {string[]} responseIDs - 响应 ID 列表
 * @returns {{ contentUrl: string|null, videoTaskCandidates: string[] }} 提取结果
 */
const extractVideoInfoFromChatDetail = (chatDetail, responseIDs = []) => {
    const responseIDSet = new Set(responseIDs.filter(Boolean))
    const allMessages = []

    const messageMap = chatDetail?.data?.chat?.history?.messages
    if (messageMap && typeof messageMap === 'object') {
        allMessages.push(...Object.values(messageMap))
    }

    const messages = chatDetail?.data?.chat?.messages
    if (Array.isArray(messages)) {
        allMessages.push(...messages)
    }

    const pushUnique = (list, value) => {
        if (value && !list.includes(value)) {
            list.push(value)
        }
    }

    let contentUrl = null
    const videoTaskCandidates = []

    const candidateMessages = allMessages.filter(message => {
        if (!message || typeof message !== 'object') {
            return false
        }

        const responseID = message.response_id || message.responseId || message.id
        if (responseIDSet.size === 0) {
            return true
        }

        return responseID && responseIDSet.has(String(responseID))
    })

    for (const message of candidateMessages) {
        if (!contentUrl) {
            contentUrl = extractResourceUrlFromPayload(message)
        }

        for (const taskID of extractVideoTaskIdentifiersFromPayload(message)) {
            pushUnique(videoTaskCandidates, taskID)
        }
    }

    return {
        contentUrl,
        videoTaskCandidates
    }
}

// qwen.ai's silence on a poll, once it has crossed the egress: a call the
// worker could not get answered (`upstream_transport_error`) because qwen.ai
// said nothing for the call's whole budget (`egress_timeout`) or the road to
// it failed (`egress_failed`) — qwen.ai's doing or the road's, as the text
// path reads the same two (UPSTREAM_FAULTS in browser-egress.js). It is not
// the worker's refusal, which is every other code: a page that closed or
// hung, its limit of pages, a worker that is not there (no code at all); nor
// a session refused or a challenge page, which are the session's to recover.
const POLL_SILENCE = new Set(['egress_timeout', 'egress_failed'])
const isPollSilence = error => error?.code === 'upstream_transport_error' && POLL_SILENCE.has(error.workerCode)

// How many polls in a row qwen.ai may let go unanswered before the request is
// given up. A video is generated for minutes and polled six to fifteen times:
// one slow leg of qwen.ai must not lose the generation that is already paid
// for — the client would only ask for it again (Qwen2API-03v).
const MAX_SILENT_POLLS = 2

/**
 * qwen.ai's silence from one poll to the next of a request. A poll answered —
 * done or not done, by qwen.ai itself — starts the count over.
 * @returns {{skipped: function(Error): boolean, answered: function(): void}}
 */
const pollSilence = () => {
    let inARow = 0
    return {
        // Whether the poll that failed as `error` went unanswered: counted,
        // said in the log, and the caller is on to its next poll as after
        // "not done". False for anything else — the worker's refusal, and the
        // silence past the allowance — which is the caller's to fail with.
        skipped: error => {
            if (!isPollSilence(error)) return false
            inARow += 1
            if (inARow > MAX_SILENT_POLLS) {
                logger.warn(`опрос не отвечен ${inARow} раза подряд: qwen.ai молчит (${error.workerCode}) — запрос завершается отказом`, 'CHAT')
                return false
            }
            logger.warn(`опрос пропущен: qwen.ai молчит через страницу (${error.workerCode}), ${inARow} из ${MAX_SILENT_POLLS} подряд`, 'CHAT')
            return true
        },
        answered: () => {
            inARow = 0
        }
    }
}

/**
 * 解析图片生成结果链接
 * @param {*} responseData - 上游响应
 * @param {string} chatID - 会话 ID
 * @param {string} token - 当前账号令牌
 * @param {Object} account - 当前账号：egress 模式下聊天详情从它的页面取（Qwen2API-03v）
 * @param {object|null} [client] - 该请求客户端的离开信号（utils/client-gone.js#watchClient）
 * @returns {Promise<string>} 图片链接
 * @throws {ClientGoneError} 客户端已离开：上游随之关闭，补取与轮询不再继续
 */
const resolveImageResultContentUrl = async (responseData, chatID, token, account, client = null) => {
    const { upstreamError, contentUrl: upstreamContentUrl, responseIDs, rawPreview } = await readImageUpstreamResult(responseData, client)
    if (upstreamError) {
        throw upstreamError
    }

    let contentUrl = upstreamContentUrl

    if (!contentUrl && chatID) {
        logger.info(`图片上游未直接返回链接，尝试从聊天详情补取，chat_id=${chatID} responseIDs=${JSON.stringify(responseIDs)}`, 'CHAT')

        const silence = pollSilence()
        // Since Qwen2API-0d3: the client's going ends the lookup that is out at once too — the call to the worker is cancelled for it
        // (getChatDetail takes a signal, utils/client-gone.js#callWhileClientStays), and comes back as ClientGoneError, not as a poll
        // qwen.ai let go by. Until then it was waited out to the worker's answer, for a client that was gone.
        for (let attempt = 1; attempt <= 5; attempt++) {
            assertClientStays(client)
            let chatDetail
            try {
                chatDetail = await callWhileClientStays(client, signal => getChatDetail(chatID, token, account, signal))
            } catch (error) {
                // qwen.ai let this lookup go by: the pause, and the next lookup, as after "not ready yet".
                if (!silence.skipped(error)) throw error
                await sleepWhileClientStays(800, client)
                continue
            }
            assertClientStays(client)
            silence.answered()
            const extractedInfo = extractVideoInfoFromChatDetail(chatDetail, responseIDs)
            if (extractedInfo.contentUrl) {
                contentUrl = extractedInfo.contentUrl
                break
            }

            await sleepWhileClientStays(800, client)
        }
    }

    if (!contentUrl) {
        logger.warn(`图片上游响应未解析出图片链接，responseIDs=${JSON.stringify(responseIDs)} preview=${rawPreview}`, 'CHAT')
        throw new Error('上游未返回图片链接')
    }

    return contentUrl
}

/**
 * 解析视频生成结果链接
 * @param {*} responseStream - 上游响应流
 * @param {string} token - 当前账号令牌
 * @param {string} chatID - 会话 ID
 * @param {Object} account - 当前账号：egress 模式下聊天详情和任务状态从它的页面取（Qwen2API-03v）
 * @param {object|null} [client] - 该请求客户端的离开信号（utils/client-gone.js#watchClient）
 * @returns {Promise<string>} 视频链接
 * @throws {ClientGoneError} 客户端已离开：上游随之关闭，补取与轮询不再继续
 */
const resolveVideoResultContentUrl = async (responseStream, token, chatID, account, client = null) => {
    const { upstreamError, contentUrl: upstreamContentUrl, videoTaskCandidates, responseIDs, rawPreview } = await readVideoUpstreamResult(responseStream, client)
    if (upstreamError) {
        throw upstreamError
    }

    // Qwen accepted the video task; do not hold the sole probe throughout polling.
    if (upstreamContentUrl || videoTaskCandidates.length > 0) noteChatChallengeAnswer(responseStream)

    if (upstreamContentUrl) {
        return upstreamContentUrl
    }

    let resolvedContentUrl = upstreamContentUrl
    let resolvedTaskCandidates = [...videoTaskCandidates]

    // One count of qwen.ai's silence for the whole request. Between the lookups
    // in the chat and the polls of the task it makes no difference — a lookup
    // is left only by an answer, which starts the count over. It runs on where
    // a count per loop would be lost: from one task candidate to the next,
    // when the first has been polled out to its sixtieth "not done".
    const silence = pollSilence()
    // Since Qwen2API-0d3: the client's going ends the call that is out at once too — a lookup in the chat, a poll of the task: the call to
    // the worker is cancelled for it (getChatDetail, getVideoTaskStatus take a signal, utils/client-gone.js#callWhileClientStays), and comes
    // back as ClientGoneError, not as a poll qwen.ai let go by. Until then it was waited out to the worker's answer, for a client that was gone.

    if (!resolvedContentUrl && resolvedTaskCandidates.length === 0 && chatID) {
        logger.info(`视频上游未直接返回任务信息，尝试从聊天详情补取，chat_id=${chatID} responseIDs=${JSON.stringify(responseIDs)}`, 'CHAT')

        for (let attempt = 1; attempt <= 5; attempt++) {
            assertClientStays(client)
            let chatDetail
            try {
                chatDetail = await callWhileClientStays(client, signal => getChatDetail(chatID, token, account, signal))
            } catch (error) {
                // qwen.ai let this lookup go by: the pause, and the next lookup, as after "nothing there yet".
                if (!silence.skipped(error)) throw error
                await sleepWhileClientStays(1200, client)
                continue
            }
            assertClientStays(client)
            silence.answered()
            const extractedInfo = extractVideoInfoFromChatDetail(chatDetail, responseIDs)

            if (!resolvedContentUrl && extractedInfo.contentUrl) {
                resolvedContentUrl = extractedInfo.contentUrl
            }

            for (const taskID of extractedInfo.videoTaskCandidates) {
                if (!resolvedTaskCandidates.includes(taskID)) {
                    resolvedTaskCandidates.push(taskID)
                }
            }

            if (resolvedContentUrl || resolvedTaskCandidates.length > 0) {
                break
            }

            await sleepWhileClientStays(1200, client)
        }
    }

    if (resolvedContentUrl) {
        return resolvedContentUrl
    }

    if (resolvedTaskCandidates.length === 0) {
        logger.warn(`视频上游响应未解析出任务信息，contentUrl=${resolvedContentUrl || '空'} candidates=${JSON.stringify(resolvedTaskCandidates)} responseIDs=${JSON.stringify(responseIDs)} preview=${rawPreview}`, 'CHAT')
        throw new Error('上游未返回视频任务 ID 或视频链接')
    }

    logger.info(`视频任务候选ID: ${JSON.stringify(resolvedTaskCandidates)}`, 'CHAT')

    const maxAttempts = 60
    const delay = 20 * 1000

    for (const taskCandidate of resolvedTaskCandidates) {
        logger.info(`开始轮询视频任务ID: ${taskCandidate}`, 'CHAT')

        for (let i = 0; i < maxAttempts; i++) {
            // A client that left is not polled for any longer, and not waited the twenty seconds for.
            assertClientStays(client)
            let content
            try {
                content = await callWhileClientStays(client, signal => getVideoTaskStatus(taskCandidate, token, account, signal))
            } catch (error) {
                // One poll qwen.ai let go by is one of the task's sixty, as its "not done" is.
                if (!silence.skipped(error)) throw error
                await sleepWhileClientStays(delay, client)
                continue
            }
            assertClientStays(client)
            silence.answered()
            if (content) {
                return content
            }

            await sleepWhileClientStays(delay, client)
        }
    }

    logger.error(`视频任务 ${JSON.stringify(resolvedTaskCandidates)} 轮询超时`, 'CHAT')
    throw {
        status: 504,
        error: '视频生成超时，请稍后再试'
    }
}

/**
 * 统一执行图片/视频请求
 * @param {object} payload - 内部请求体
 * @param {object|null} [client] - 该请求客户端的离开信号（utils/client-gone.js#watchClient）：客户端走了，
 *   上游随之关闭，补取与轮询停止，并以 ClientGoneError 结束
 * @param {object|null} [requestAccount] - 该请求所用的那一个账户（chat-helpers.js#oneAccountForRequest#chosen）：
 *   请求的图片是从它的页面传上去的，生成也在它上面建（Qwen2API-fjk）；不带（没有上传的请求）则照旧由轮换器取
 * @returns {Promise<{ model: string, chatType: string, contentUrl: string, content: string }>} 执行结果
 * @throws {ClientGoneError} 客户端已离开——不是错误：调用方原样放行
 */
const generateImageVideoResult = async (payload, client = null, requestAccount = null) => {
    const { model, messages, size, chat_type } = payload
    // 一次取出账户对象，确保 token 与 proxy 走同一个账号
    const account = requestAccount || accountManager.getAccount()
    // May move below: the chat can be created on a recovered session.
    let token = account ? account.token : null
    let breakerContext = null

    try {
        const reqBody = {
            "stream": false,
            "version": "2.1",
            "incremental_output": true,
            "chat_id": null,
            "model": model,
            "messages": [
                {
                    "role": "user",
                    "content": "",
                    "files": [],
                    "chat_type": chat_type,
                    "feature_config": {
                        "output_schema": "phase"
                    }
                }
            ]
        }

        const userPrompt = messages?.[messages.length - 1]?.content
        if (!userPrompt) {
            throw {
                status: 400,
                error: '缺少有效的提示词'
            }
        }

        try {
            breakerContext = assertChatChallengeBreakerClosed(account)
        } catch (challenge) {
            throw imageChallengeError(challenge)
        }

        // A client that is gone already is not made a chat for. One that goes away while the chat is being made ends the call at
        // once (Qwen2API-0d3): the chats/new out on the page is cancelled on its way to the worker, as a direct one is on axios.
        assertClientStays(client)
        const chatID = await callWhileClientStays(client, signal => generateChatID(token, model, account, chat_type, { signal }))

        if (!chatID) {
            throw new Error('生成 chat_id 失败')
        }

        // Nor is one that left while the chat was being made sent a generation
        // that takes seconds to minutes: nobody would read it.
        assertClientStays(client)

        // Creating the chat may have recovered the session and rotated its
        // token (Qwen2API-3ue.2): the generation rides the token the store holds.
        token = sessionPersistence.sessionToken(account, token)

        reqBody.chat_id = chatID

        const messagesHistory = messages.filter(item => item.role === 'user' || item.role === 'assistant')
        const selectedImageList = []

        if (chat_type === 'image_edit') {
            for (const item of messagesHistory) {
                if (item.role === 'assistant') {
                    const matches = [...String(item.content || '').matchAll(/!\[image\]\((.*?)\)/g)]
                    for (const match of matches) {
                        selectedImageList.push(match[1])
                    }
                } else if (Array.isArray(item.content) && item.content.length > 0) {
                    for (const content of item.content) {
                        if (content.type === 'image') {
                            selectedImageList.push(content.image)
                        }
                    }
                }
            }
        }

        if (chat_type === 't2i' || chat_type === 't2v') {
            if (Array.isArray(userPrompt)) {
                reqBody.messages[0].content = userPrompt.map(item => item.type === 'text' ? item.text : '').join('\n\n')
            } else {
                reqBody.messages[0].content = userPrompt
            }
        } else if (chat_type === 'image_edit') {
            if (!Array.isArray(userPrompt)) {
                if (messagesHistory.length === 1) {
                    reqBody.messages[0].chat_type = 't2i'
                } else if (selectedImageList.length >= 1) {
                    reqBody.messages[0].files.push({
                        "type": "image",
                        "url": selectedImageList[selectedImageList.length - 1]
                    })
                }
                reqBody.messages[0].content += userPrompt
            } else {
                const texts = userPrompt.filter(item => item.type === 'text')
                if (texts.length === 0) {
                    throw {
                        status: 400,
                        error: '图片编辑请求缺少文本提示词'
                    }
                }

                for (const item of texts) {
                    reqBody.messages[0].content += item.text
                }

                const files = userPrompt.filter(item => item.type === 'image')
                if (files.length === 0) {
                    reqBody.messages[0].chat_type = 't2i'
                }

                for (const item of files) {
                    reqBody.messages[0].files.push({
                        "type": "image",
                        "url": item.image
                    })
                }
            }
        }

        if (chat_type === 't2i' || chat_type === 't2v') {
            if (size !== undefined && size !== null) {
                reqBody.size = size
            } else if (typeof userPrompt === 'string' && userPrompt.indexOf('@4:3') !== -1) {
                reqBody.size = '4:3'
            } else if (typeof userPrompt === 'string' && userPrompt.indexOf('@3:4') !== -1) {
                reqBody.size = '3:4'
            } else if (typeof userPrompt === 'string' && userPrompt.indexOf('@16:9') !== -1) {
                reqBody.size = '16:9'
            } else if (typeof userPrompt === 'string' && userPrompt.indexOf('@9:16') !== -1) {
                reqBody.size = '9:16'
            }
        }

        const chatBaseUrl = getChatBaseUrl()
        // The Accept header depends on whether the upstream call streams, so the
        // flag has to be resolved before the headers are built. Declaring it after
        // this block put it in the temporal dead zone and threw
        // "Cannot access 'upstreamStream' before initialization" on every call.
        const newChatType = reqBody.messages[0]?.chat_type
        const upstreamStream = newChatType === 't2i' || newChatType === 'image_edit'
        const completionsUrl = `${chatBaseUrl}/api/v2/chat/completions?chat_id=${chatID}`

        logger.info('发送图片视频请求', 'CHAT')
        logger.info(`选择图片: ${selectedImageList[selectedImageList.length - 1] || '未选择图片，切换生成图/视频模式'}`, 'CHAT')
        logger.info(`使用提示: ${reqBody.messages[0].content}`, 'CHAT')

        reqBody.stream = upstreamStream

        logger.info(`图片视频流策略: upstream=${upstreamStream} downstream=${payload.stream === true}`, 'CHAT')

        // The direct call's config, built for the direct call alone: through the
        // egress (Qwen2API-03v) the generation leaves from the account's page
        // as the page's own completions call, and none of it is used.
        const directCallConfig = () => {
            // Antidetect: per-account fingerprint headers replace static block
            const ssxmod = getSsxmodForAccount(account)
            const headers = buildRequestHeaders(account, {
                chatBaseUrl,
                token,
                ssxmodItna: ssxmod.ssxmod_itna,
                ssxmodItna2: ssxmod.ssxmod_itna2,
                accept: upstreamStream ? 'application/json, text/plain, */*' : 'application/json',
                extra: {
                    'authorization': `Bearer ${token}`,
                    'bx-v': '2.5.36'
                }
            })
            const requestConfig = {
                headers,
                responseType: newChatType === 't2v' ? 'json' : (upstreamStream ? 'stream' : 'text'),
                timeout: GENERATION_TIMEOUT_MS
            }
            applyProxyToAxiosConfig(requestConfig, account);
            return requestConfig
        }

        const viaPage = browserEgress.completionsEnabled()
        let directConfig = null
        const sendGeneration = async () => {
            if (!viaPage) {
                directConfig = directConfig || directCallConfig()
                return axios.post(completionsUrl, reqBody, directConfig)
            }
            // The video's answer is read whole, as the direct path asks Axios for it.
            const response = await relayedGeneration({
                url: completionsUrl, body: reqBody, account, whole: newChatType === 't2v', client
            })
            // The egress may have recovered the session on the way (Qwen2API-3ue.3):
            // a call that follows on the direct road (chats/new direct, completions
            // through the page) rides the token the store holds now, as in request.js.
            token = sessionPersistence.sessionToken(account, token)
            return response
        }

        let responseData = null
        const maxUpstreamAttempts = 2

        for (let attempt = 1; attempt <= maxUpstreamAttempts; attempt++) {
            try {
                responseData = await sendGeneration()

                bindChatChallengeContext(responseData.data, breakerContext)
                const inlineUpstreamError = parseUpstreamBody(responseData.data, breakerContext)
                // Ya contado como strike: no dejar que el resolver lo vuelva a parsear y contar.
                if (inlineUpstreamError?.code === 'upstream_waf_challenge') throw inlineUpstreamError
                if (attempt < maxUpstreamAttempts && isRetryableUpstreamError(inlineUpstreamError)) {
                    logger.warn(`图片/视频请求上游返回业务错误包，准备第 ${attempt + 1} 次重试，请求ID: ${inlineUpstreamError.request_id || '未知'}`, 'CHAT')
                    await sleepWhileClientStays(800, client)
                    continue
                }

                break
            } catch (error) {
                // The client went away (a video's answer is read whole inside the call): nothing failed, and nobody is left for a second attempt.
                if (isClientGone(error)) throw error
                logger.error('图片/视频请求失败', 'CHAT', '', buildAxiosErrorLog(error))
                const upstreamError = parseUpstreamBody(error.response?.data, breakerContext)
                if (isWafChallengeError(upstreamError)) throw upstreamError
                if (attempt < maxUpstreamAttempts && isRetryableUpstreamError(upstreamError)) {
                    logger.warn(`图片/视频请求上游返回瞬时内部错误，准备第 ${attempt + 1} 次重试`, 'CHAT')
                    await sleepWhileClientStays(800, client)
                    continue
                }

                throw error
            }
        }

        if (newChatType === 't2i' || newChatType === 'image_edit') {
            const contentUrl = await resolveImageResultContentUrl(responseData.data, chatID, token, account, client)
            noteChatChallengeAnswer(breakerContext)
            return {
                model,
                chatType: newChatType,
                contentUrl,
                content: buildImageContent(contentUrl)
            }
        }

        if (newChatType === 't2v') {
            const contentUrl = await resolveVideoResultContentUrl(responseData.data, token, chatID, account, client)
            noteChatChallengeAnswer(breakerContext)
            return {
                model,
                chatType: newChatType,
                contentUrl,
                content: buildVideoContent(contentUrl)
            }
        }

        throw new Error('不支持的图片/视频类型')
    } catch (error) {
        // The client went away: its upstream is closed and nothing failed (utils/client-gone.js).
        // The probe is given back, as for any request that ended before qwen.ai answered.
        if (isClientGone(error)) {
            releaseChatProbe(breakerContext)
            throw error
        }
        if (error instanceof ChatCreationError) {
            releaseChatProbe(breakerContext)
            throw {
                status: error.status, error: error.publicMessage, code: error.code, chatCreation: true,
                // A challenge's wait, where the failure brings one (Qwen2API-03v): SDKs back off by it.
                ...(Number(error.retryAfter) > 0 ? { retry_after: error.retryAfter } : {})
            }
        }
        logger.error('图片/视频主流程异常', 'CHAT', '', buildAxiosErrorLog(error))

        // The egress could not carry the generation, or qwen.ai refused its session
        // twice: said to the client as what it is (Qwen2API-03v) — as a chats/new
        // failure is, so that a streaming client gets the status too, not the
        // failure's text as its picture. Any other HTTP status of qwen.ai's is
        // classified below, as a direct one is.
        if (browserEgress.completionsEnabled()) {
            const failure = browserEgress.callFailure(error)
            if (failure) {
                releaseChatProbe(breakerContext)
                throw { ...failure, chatCreation: true }
            }
        }

        if (error?.error) {
            if (!isWafChallengeError(error)) releaseChatProbe(breakerContext)
            throw error
        }

        const upstreamError = parseUpstreamBody(error.response?.data, breakerContext)
        if (upstreamError) {
            if (!isWafChallengeError(upstreamError)) releaseChatProbe(breakerContext)
            throw upstreamError
        }

        releaseChatProbe(breakerContext)
        throw {
            status: 500,
            error: error?.message || 'Service error, please try again later'
        }
    }
}

/**
 * 主要的聊天完成处理函数
 * @param {object} req - Express 请求对象
 * @param {object} res - Express 响应对象
 */
const handleImageVideoCompletion = async (req, res) => {
    const downstreamStream = req.body.stream === true
    let keepAliveTimer = null
    // Watched until the response is over: a client that goes away takes its upstream
    // with it, on the signal of req and its socket (utils/client-gone.js).
    const client = watchClient(req)

    try {
        if (downstreamStream && req.body.chat_type === 't2v') {
            setResponseHeaders(res, true)
            keepAliveTimer = setInterval(() => {
                if (!res.writableEnded) {
                    res.write(`: keep-alive\n\n`)
                }
            }, 15000)
        }

        const result = await generateImageVideoResult(req.body, client, req.upload_account)

        if (keepAliveTimer) {
            clearInterval(keepAliveTimer)
        }
        return returnResponse(res, result.model, result.content, downstreamStream)
    } catch (error) {
        if (keepAliveTimer) {
            clearInterval(keepAliveTimer)
        }

        // The client went away: its upstream is closed with it, and there is nobody to
        // answer — not a failure of the picture or of the video.
        if (isClientGone(error)) return

        logger.error('图片视频资源处理错误', 'CHAT', '', error)

        if (error?.chatCreation) {
            const failure = { status: error.status, error: error.error, code: error.code }
            if (Number(error.retry_after) > 0) failure.retry_after = error.retry_after
            if (!res.headersSent) {
                res.set({ 'Content-Type': 'application/json' })
                return sendUpstreamError(res, failure)
            }
            // A video's keep-alive may already have committed SSE while creating the chat.
            res.write(`data: ${JSON.stringify({ error: { message: failure.error, code: failure.code, type: 'server_error' } })}\n\n`)
            return res.end('data: [DONE]\n\n')
        }

        // chat challenge 且尚未提交：返回真正的 503 + Retry-After（t2v 预设了 text/event-stream，需改回 JSON），
        // 而不是把错误文本当成 200 的流式正文。
        if (downstreamStream && !res.headersSent && error?.code === 'upstream_waf_challenge') {
            res.set({ 'Content-Type': 'application/json' })
            return sendUpstreamError(res, error)
        }

        if (downstreamStream) {
            return returnResponse(res, req.body.model, error?.error || error?.message || 'Service error, please try again later', true)
        }

        return sendUpstreamError(res, error?.error ? error : {
            status: 500,
            error: error?.message || 'Service error, please try again later'
        })
    } finally {
        // The socket outlives the request on keep-alive: its closing later is not this client leaving.
        client.dispose()
    }
}

/**
 * 返回响应
 * @param {*} res
 * @param {string} model
 * @param {string} content
 * @param {boolean} stream
 */
const returnResponse = (res, model, content, stream) => {
    if (!res.headersSent) {
        setResponseHeaders(res, stream)
    }

    logger.info(`返回响应: ${content}`, 'CHAT')

    if (stream) {
        const responseID = `chatcmpl-${new Date().getTime()}`
        const streamBody = {
            "id": responseID,
            "object": "chat.completion.chunk",
            "created": new Date().getTime(),
            "model": model,
            "choices": [
                {
                    "index": 0,
                    "delta": {
                        "role": "assistant",
                        "content": content
                    },
                    "finish_reason": null
                }
            ]
        }

        const finishBody = {
            "id": responseID,
            "object": "chat.completion.chunk",
            "created": new Date().getTime(),
            "model": model,
            "choices": [
                {
                    "index": 0,
                    "delta": {},
                    "finish_reason": "stop"
                }
            ]
        }

        res.write(`data: ${JSON.stringify(streamBody)}\n\n`)
        res.write(`data: ${JSON.stringify(finishBody)}\n\n`)
        res.write(`data: [DONE]\n\n`)
        res.end()
    } else {
        res.json({
            "id": `chatcmpl-${new Date().getTime()}`,
            "object": "chat.completion",
            "created": new Date().getTime(),
            "model": model,
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": content
                    },
                    "finish_reason": "stop"
                }
            ]
        })
    }
}

/**
 * 处理 OpenAI 风格的图片生成端点
 * @param {object} req - Express 请求对象
 * @param {object} res - Express 响应对象
 * @returns {Promise<void>}
 */
const handleOpenAIImagesGeneration = async (req, res) => {
    // Watched until the response is over, as in handleImageVideoCompletion (utils/client-gone.js).
    const client = watchClient(req)
    try {
        if (!req.body?.prompt) {
            return sendOpenAIErrorResponse(res, {
                status: 400,
                error: 'prompt 是必填参数'
            })
        }

        const model = await resolveRequestedModel(req.body.model, 't2i')
        const result = await generateImageVideoResult({
            model,
            messages: [
                {
                    role: 'user',
                    content: req.body.prompt
                }
            ],
            size: normalizeOpenAIImageVideoSize(req.body.size),
            chat_type: 't2i',
            stream: false
        }, client)

        const imageData = await buildOpenAIImageResultItem(result.contentUrl, req.body.response_format)

        res.json({
            created: Math.floor(Date.now() / 1000),
            data: [imageData]
        })
    } catch (error) {
        // The client went away: not a failure of the endpoint.
        if (isClientGone(error)) return
        logger.error('OpenAI 图片生成端点处理失败', 'CHAT', '', error)
        return sendOpenAIErrorResponse(res, error)
    } finally {
        client.dispose()
    }
}

/**
 * 处理 OpenAI 风格的图片编辑端点
 * @param {object} req - Express 请求对象
 * @param {object} res - Express 响应对象
 * @returns {Promise<void>}
 */
const handleOpenAIImagesEdit = async (req, res) => {
    // Watched until the response is over, as in handleImageVideoCompletion (utils/client-gone.js).
    const client = watchClient(req)
    // The account this request is made on, taken once for all of it: the picture is uploaded
    // from its page, and the generation is made on it too (Qwen2API-fjk).
    const uploadAccount = oneAccountForRequest()
    try {
        // Under the watch too: a client that goes away takes the upload of its pictures with it (Qwen2API-4l1).
        const imageItems = await collectRequestMediaItems(req, 'image', 'image', uploadAccount.get, client)
        if (imageItems.length === 0) {
            return sendOpenAIErrorResponse(res, {
                status: 400,
                error: 'image 是必填参数'
            })
        }

        const model = await resolveRequestedModel(req.body.model, 'image_edit')
        const prompt = req.body.prompt || '请基于上传图片完成编辑'
        const result = await generateImageVideoResult({
            model,
            messages: [
                {
                    role: 'user',
                    content: [
                        {
                            type: 'text',
                            text: prompt
                        },
                        ...imageItems
                    ]
                }
            ],
            size: normalizeOpenAIImageVideoSize(req.body.size),
            chat_type: 'image_edit',
            stream: false
        }, client, uploadAccount.chosen())

        const imageData = await buildOpenAIImageResultItem(result.contentUrl, req.body.response_format)

        res.json({
            created: Math.floor(Date.now() / 1000),
            data: [imageData]
        })
    } catch (error) {
        // The client went away: not a failure of the endpoint.
        if (isClientGone(error)) return
        logger.error('OpenAI 图片编辑端点处理失败', 'CHAT', '', error)
        return sendOpenAIErrorResponse(res, error)
    } finally {
        client.dispose()
    }
}

/**
 * 处理 OpenAI 风格的视频生成端点
 * @param {object} req - Express 请求对象
 * @param {object} res - Express 响应对象
 * @returns {Promise<void>}
 */
const handleOpenAIVideoGeneration = async (req, res) => {
    // Watched until the response is over, as in handleImageVideoCompletion (utils/client-gone.js).
    const client = watchClient(req)
    try {
        if (!req.body?.prompt) {
            return sendOpenAIErrorResponse(res, {
                status: 400,
                error: 'prompt 是必填参数'
            })
        }

        const model = await resolveRequestedModel(req.body.model, 't2v')
        const result = await generateImageVideoResult({
            model,
            messages: [
                {
                    role: 'user',
                    content: req.body.prompt
                }
            ],
            size: normalizeOpenAIImageVideoSize(req.body.size),
            chat_type: 't2v',
            stream: false
        }, client)

        res.json({
            id: `video_${new Date().getTime()}`,
            object: 'video',
            created: Math.floor(Date.now() / 1000),
            model,
            status: 'completed',
            data: [
                {
                    url: result.contentUrl
                }
            ]
        })
    } catch (error) {
        // The client went away: not a failure of the endpoint.
        if (isClientGone(error)) return
        logger.error('OpenAI 视频生成端点处理失败', 'CHAT', '', error)
        return sendOpenAIErrorResponse(res, error)
    } finally {
        client.dispose()
    }
}


/**
 * 查询视频任务状态；任务未完成时返回 null
 * @param {string} videoTaskID - 视频任务 ID
 * @param {string} token - 访问令牌（直接路径用）
 * @param {Object} account - 账户对象：egress 模式下调用从它的页面发出（直接路径不用它，账号按 token 查）
 * @returns {Promise<string|null>} 已完成时的视频链接
 * @throws {ChatCreationError} egress 模式：signin-worker 没能承载调用；或 qwen.ai 拒绝了会话 /
 *   返回了 WAF challenge 页面，而恢复无济于事——拒绝重复了一次，或恢复被节流、无从进行
 *   （Qwen2API-03v）。qwen.ai 自己的其它回答（含非 2xx）照旧读作 null。直接路径照旧把任何失败读作 null
 * @throws {ClientGoneError} the client went away while the call was out (Qwen2API-0d3)
 */
const getVideoTaskStatus = async (videoTaskID, token, account, signal = null) => {
    try {
        const chatBaseUrl = getChatBaseUrl()
        // From the account's page, on the page's own session (Qwen2API-03v).
        let data
        if (browserEgress.enabled()) {
            const response = await browserEgress.egressJson({
                account, url: `${chatBaseUrl}/api/v1/tasks/status/${videoTaskID}`, signal
            })
            data = response.data
        } else {
            // 通过 token 反查 account 解析账号级代理（找不到则回退到全局 PROXY_URL）
            const directAccount = accountManager.getAccountByToken(token)
            // Antidetect: per-account fingerprint headers replace static block
            const ssxmod = getSsxmodForAccount(directAccount)
            const headers = buildRequestHeaders(directAccount, {
                chatBaseUrl,
                token,
                ssxmodItna: ssxmod.ssxmod_itna,
                ssxmodItna2: ssxmod.ssxmod_itna2,
                extra: {
                    'Authorization': `Bearer ${token}`
                }
            })

            const requestConfig = {
                headers
            }

            applyProxyToAxiosConfig(requestConfig, directAccount);

            data = (await axios.get(`${chatBaseUrl}/api/v1/tasks/status/${videoTaskID}`, requestConfig)).data
        }

        if (data?.task_status == "success") {
            const contentUrl = extractResourceUrlFromPayload(data)
            logger.info('获取视频任务状态成功', 'CHAT', contentUrl || data?.content)
            return contentUrl
        }
        logger.info(`获取视频任务 ${videoTaskID} 状态: ${data?.task_status}`, 'CHAT')
        return null
    } catch (error) {
        // The client went away while the poll was out (Qwen2API-0d3): no failure of the poll, and nothing is said of it.
        if (isClientGone(error)) throw error
        logger.error(`查询视频任务状态失败 (${videoTaskID})`, 'CHAT', '', buildAxiosErrorLog(error))
        // As in getChatDetail: null is "the task is not done", and only qwen.ai
        // can say that. A call the egress could not get answered would be
        // polled for the rest of the task's twenty minutes (Qwen2API-03v).
        if (browserEgress.enabled() && error instanceof ChatCreationError) throw error
        return null
    }
}

/**
 * A relayed answer read to its end (Qwen2API-03v). The streaming /egress hands
 * the body on as a stream where the direct path had it whole: a video's, which
 * t2v asks Axios for as JSON. Parsed where it parses, the text otherwise —
 * the parsing below takes a string as it takes an object, and qwen.ai is known
 * to answer this call with a page or a data:-wrapped frame despite the ask.
 * @param {*} responseStream - The body, a Readable
 * @param {object|null} [client] - What watchClient returns: a client that goes away has the body closed
 * @returns {Promise<*>} The answer as JSON, or as text
 * @throws {ClientGoneError} The body was closed because the client went away (utils/client-gone.js)
 */
const readWholeAnswer = async (responseStream, client = null) => {
    const closing = closeStreamWithClient(responseStream, client)
    const chunks = []
    try {
        for await (const chunk of responseStream) chunks.push(Buffer.from(chunk))
    } catch (error) {
        throw failedRead(error, closing, client)
    } finally {
        closing.stop()
    }
    const text = Buffer.concat(chunks).toString('utf8')
    try {
        return JSON.parse(text)
    } catch (e) {
        return text
    }
}

/**
 * 图片/视频的生成调用，从账号的常驻页面发出（Qwen2API-03v）
 * @param {string} url - completions 地址（带 chat_id）
 * @param {object} body - v2.1 请求体
 * @param {Object} account - 当前账号：从它的页面发出
 * @param {boolean} whole - 视频的响应整个读完；图片的照旧作为流交给调用方
 * @param {object|null} [client] - 该请求客户端的离开信号：客户端走了，读着的响应随之关闭
 * @returns {Promise<{status: number, statusText: string, headers: Object, data: *}>} axios 形状的响应
 * @throws {ClientGoneError} 视频的响应读到一半客户端离开
 */
const relayedGeneration = async ({ url, body, account, whole, client = null }) => {
    // The same fetch the text completions are (Qwen2API-3ue.9), through the one
    // seam that sends it: qwen.ai refuses this address to an XMLHttpRequest,
    // whole-answer or not.
    const response = await browserEgress.postCompletions({
        url, body: JSON.stringify(body), account, timeoutMs: GENERATION_TIMEOUT_MS
    })
    // An image's answer is handed on as the stream it is: whoever reads it closes it for a
    // client that goes away (readImageUpstreamResult), a video's is read whole here.
    return {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        data: whole ? await readWholeAnswer(response.data, client) : response.data
    }
}

module.exports = {
    handleImageVideoCompletion,
    handleOpenAIImagesGeneration,
    handleOpenAIImagesEdit,
    handleOpenAIVideoGeneration,
    // 暴露内部辅助以便测试
    parseUpstreamImageError,
    getChatDetail,
    getVideoTaskStatus
}
