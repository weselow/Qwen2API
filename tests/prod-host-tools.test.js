const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { spawnSync } = require('node:child_process')

// The reading tools of tools/prod-host (Qwen2API-skb, item 8; after a reading review of 28.11) print what a log
// holds of an account only masked: an address, be its local part short or long; a JWT; a password and a key in
// a URL — and a match that cuts an address shows the masked pieces. They run as commands, on files made for them.
const tools = path.join(__dirname, '..', 'tools', 'prod-host')
const read = name => fs.readFileSync(path.join(tools, name), 'utf8')
const tool = (name, args) => spawnSync(process.execPath, [path.join(tools, name), ...args], { encoding: 'utf8' })
const run = (name, args) => {
    const result = tool(name, args)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
}
const scratch = t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen2api-tools-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}

test('print.js masks an address be its local part short or long, a JWT, a password in a URL and a key of a URL — and keeps the rest', t => {
    const file = path.join(scratch(t), 'app.log')
    fs.writeFileSync(file, [
        '2026-11-28 10:00:00 [INFO] [V2SESSION] ✅ v2 会话已续期 (ab@example.com, 触发原因: x)',
        'x@example.com abcde@example.co.uk eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig',
        'https://example.com/a?key=SECRET123&x=1 http://user:pass@example.com/r?sign=abc',
        'no address here: chatCreationTransport=browser, key: value',
        '\u001b[2m2026-11-28 10:00:01\u001b[0m colored'
    ].join('\n'))
    assert.equal(run('print.js', [file]), [
        '2026-11-28 10:00:00 [INFO] [V2SESSION] ✅ v2 会话已续期 (ab***@example.com, 触发原因: x)',
        'x***@example.com abc***@example.co.uk <jwt>',
        'https://example.com/a?key=<redacted>&x=1 http://user:<redacted>@example.com/r?sign=<redacted>',
        'no address here: chatCreationTransport=browser, key: value',
        '2026-11-28 10:00:01 colored'
    ].join('\n') + '\n')
    // A sign cut in the middle by the log's own cut does not turn the whole output to garbage: it is read softly.
    const cut = path.join(path.dirname(file), 'cut.log')
    fs.writeFileSync(cut, Buffer.concat([Buffer.from('before '), Buffer.from([0xE2, 0x9C]), Buffer.from(' after')]))
    const shown = run('print.js', [cut, '1', '1'])
    assert.ok(shown.startsWith('before ') && shown.includes(' after'), JSON.stringify(shown))
    // Lines are chosen by number.
    assert.equal(run('print.js', [file, '4', '4']).split('\n')[0], 'no address here: chatCreationTransport=browser, key: value')
})

test('ctx.js masks a line before it searches it: a match that cuts an address shows its masked pieces', t => {
    const file = path.join(scratch(t), 'app.log')
    fs.writeFileSync(file, 'line one john@example.com end\nline two ab@example.com end\nnothing\n')
    const out = run('ctx.js', [file, 'example\\.com end', 10, 0, 5])
    // Ten characters before each match: the end of the masked address, not the address.
    assert.match(out, /1: ne joh\*\*\*@⟦example\.com end⟧/)
    assert.match(out, /2: two ab\*\*\*@⟦example\.com end⟧/)
    // The local part is never whole, be it long or short, and the sign before the domain is masked.
    assert.doesNotMatch(out, /john|hn@|ab@/)
    assert.match(out, /: 2 matches\]/)
})

test('hour-stats.js and count.js read a directory that has the masked copies only — what fetch-logs.sh keeps — and count.js says its usage without a directory', t => {
    const dir = scratch(t)
    fs.writeFileSync(path.join(dir, 'worker.masked.log'), '2026-11-28T10:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(dir, 'app.masked.log'), [
        '2026-11-28 10:00:01 [INFO] [REQUEST] 🌐 发送聊天请求',
        // A whole answer asked for once more, and — since Qwen2API-6qx — a stream too: begun, and delivered.
        '2026-11-28 10:00:02 [WARN] [REQUEST] ⚠️ 非流式整体重试 (原因: chats_new_timeout)',
        '2026-11-28 10:00:03 [INFO] [REQUEST] 📝 非流式整体重试成功 (原因: chats_new_timeout)',
        '2026-11-28 10:00:04 [WARN] [REQUEST] ⚠️ 流式整体重试 (原因: upstream_5xx, 502)',
        '2026-11-28 10:00:05 [INFO] [REQUEST] 📝 流式整体重试成功 (原因: upstream_5xx, 502)',
        '2026-11-28 10:00:06 [WARN] [REQUEST] ⚠️ 流式整体重试 (原因: upstream_broke, egress_failed)',
        // Since Qwen2API-jy9: a request switched for the daily-limit notice as long as another account was left for
        // the model; the delivered line says how many switches it took.
        '2026-11-28 10:00:07 [WARN] [REQUEST] ⚠️ 非流式整体重试 (原因: daily_limit_notice)',
        '2026-11-28 10:00:08 [WARN] [REQUEST] ⚠️ 非流式整体重试 (原因: daily_limit_notice)',
        '2026-11-28 10:00:09 [INFO] [REQUEST] 📝 非流式整体重试成功 (原因: daily_limit_notice, 2 switches)',
        '2026-11-28 10:00:10 [WARN] [REQUEST] ⚠️ 流式整体重试 (原因: daily_limit_notice)',
        '2026-11-28 10:00:11 [INFO] [REQUEST] 📝 流式整体重试成功 (原因: daily_limit_notice, 1 switch)'
    ].join('\n') + '\n')
    const stats = run('hour-stats.js', [dir])
    assert.match(stats, /requests \(发送聊天请求\): 1/)
    assert.match(stats, /jk9 retries started: 6 /)
    assert.match(stats, /jk9 retries delivered: 4 .*\["daily_limit_notice",2\]/, 'the switches are no part of the reason')
    assert.match(stats, /6qx stream retries started: 3 \| delivered: 2/)
    assert.match(stats, /jy9 notice switches of the delivered: 3 over 2 request\(s\) \| more than one switch: 1/)
    assert.match(run('count.js', [dir]), /egress-stream heads all:/)
    const usage = tool('count.js', [])
    assert.equal(usage.status, 2)
    assert.match(usage.stderr, /usage: node count\.js <log dir>/)
})

// Since Qwen2API-056 (2026-11-30): hour-stats.js has a line of the daily limit (Qwen2API-0mj), read by the counter's
// patterns — the notice, the rotator's two marks, every account out for the model, and the three ways the request is
// asked again. What the app logs is as tests/egress-log-watch.test.js has it.

test('hour-stats.js: the daily limit line counts the notice, the rotator\'s two marks apart, every account out, and the three ways of asking again — with their times', t => {
    const dir = scratch(t)
    const at = (second, level, module, message) => `2026-11-30 10:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')} [${level}] [${module}] ${message}`
    fs.writeFileSync(path.join(dir, 'worker.masked.log'), '2026-11-30T10:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(dir, 'app.masked.log'), [
        at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求'),
        at(10, 'WARN', 'UPSTREAM', '⚠️ Qwen 日限额通知 (daily_limit_notice)：账户 one@example.invalid 的模型 qwen3.8-max 今日额度已用尽，该模型暂停轮询 60 分钟'),
        at(10, 'WARN', 'ACCOUNT', '⚠️ 账户 one@example.invalid 模型 qwen3.8-max 额度已耗尽，该模型暂停轮询 60 分钟'),
        // The request asked again as a whole answer: one begun line for every switch (Qwen2API-jy9), and a delivered
        // line that says how many there were.
        at(10, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: daily_limit_notice)'),
        at(11, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: daily_limit_notice)'),
        at(12, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: daily_limit_notice, 2 switches)'),
        at(30, 'WARN', 'UPSTREAM', '⚠️ Qwen 日限额通知 (daily_limit_notice)：账户 two@example.invalid 的模型 qwen3.7-plus 今日额度已用尽，该模型暂停轮询 60 分钟'),
        at(30, 'WARN', 'ANTHROPIC', '⚠️ Anthropic 流式日限额静默重试 (daily_limit_retry)：换一个该模型可用的账户重发本轮'),
        at(33, 'INFO', 'ANTHROPIC', '📝 Anthropic 流式日限额静默重试成功 (daily_limit_retry_ok)：另一账户答复了本轮，客户端未见限额通知'),
        at(45, 'WARN', 'ACCOUNT', '⚠️ 账户 three@example.invalid 额度已耗尽，暂停轮询 60 分钟'),
        at(50, 'WARN', 'AGENT', '⚠️ Agent attempt 1/3: insufficient_quota (daily_limit_retry); retrying with a different healthy account'),
        at(60, 'WARN', 'REQUEST', '⚠️ 模型 qwen3.8-max 的额度在所有可用账户上已用尽，最早 3599 秒后恢复'),
        // A whole retry of another reason: not the notice's.
        at(70, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: upstream_5xx, 502)'),
        at(80, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: daily_limit_notice)'),
        at(81, 'INFO', 'REQUEST', '📝 流式整体重试成功 (原因: daily_limit_notice, 1 switch)'),
        // As the logs have it from before Qwen2API-jy9: one switch, and a delivered line that does not say.
        at(90, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: daily_limit_notice)'),
        at(91, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: daily_limit_notice)')
    ].join('\n') + '\n')
    const stats = run('hour-stats.js', [dir])
    assert.match(stats, /daily limit: noticed 2 \| every account out for the model: 1 \| marked: a model 1, an account 1 \| asked again: in the Anthropic stream 1 \(delivered 1\), in an agent's turn 1, the request's whole retry: begun 4 \(a switch each\), delivered 3\)\n/)
    assert.match(stats, / {2}noticed at: 10:00:10 10:00:30 \| every account out at: 10:01:00 \| a model marked at: 10:00:10 \| an account marked at: 10:00:45\n/)
    // Nothing of the limit in the logs: the line is there and says zero — a window without it is told from a tool that does not look.
    const quiet = scratch(t)
    fs.writeFileSync(path.join(quiet, 'worker.masked.log'), '2026-11-30T10:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(quiet, 'app.masked.log'), `${at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求')}\n`)
    assert.match(run('hour-stats.js', [quiet]), /daily limit: noticed 0 \| every account out for the model: 0 \| marked: a model 0, an account 0 \| asked again: in the Anthropic stream 0 \(delivered 0\), in an agent's turn 0, the request's whole retry: begun 0 \(a switch each\), delivered 0\)\n {2}noticed at: {2}\| every account out at: {2}\| a model marked at: {2}\| an account marked at: \n/)
})

// Since Qwen2API-27f (2026-12-01): hour-stats.js has a line of a session sign-ins do not mend, read by the counter's patterns — the
// rotator's mark (an account out of rotation for half an hour after two sign-ins in a row whose session was refused), and the request's
// whole retry made for the refusal: a begun line for every switch, and a delivered line that says how many. What the app logs is as
// tests/egress-log-watch.test.js has it.

test('hour-stats.js: the refused-session line counts the accounts put out of rotation and the switches of the whole retry — with their times', t => {
    const dir = scratch(t)
    const at = (second, level, module, message) => `2026-12-01 10:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')} [${level}] [${module}] ${message}`
    fs.writeFileSync(path.join(dir, 'worker.masked.log'), '2026-12-01T10:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(dir, 'app.masked.log'), [
        at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求'),
        // The prod cycle of 01.12.2026 by one request, with what Qwen2API-27f makes of it: asked again, delivered.
        at(10, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_session_unauthorized, status=502'),
        at(10, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: session_refused)'),
        at(11, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: session_refused, 1 switch)'),
        // Two accounts refuse one request, a stream; a third answers.
        at(30, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_session_unauthorized, status=502'),
        at(30, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: session_refused)'),
        at(30, 'ERROR', 'CHAT', '❌ Qwen chat creation failed: category=upstream_session_unauthorized, status=502'),
        at(30, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: session_refused)'),
        at(31, 'INFO', 'REQUEST', '📝 流式整体重试成功 (原因: session_refused, 2 switches)'),
        // The rotator puts the first of them out of rotation: once per mark.
        at(40, 'WARN', 'ACCOUNT', '⚠️ 账户 ske@example.invalid 会话连续 2 次在完整登录后被拒 (session_refused)，暂停轮询 30 分钟，至 10:40 UTC'),
        // A whole retry of another reason: not this one's.
        at(70, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: upstream_5xx, 502)'),
        at(71, 'INFO', 'REQUEST', '📝 流式整体重试成功 (原因: upstream_5xx, 502)')
    ].join('\n') + '\n')
    const stats = run('hour-stats.js', [dir])
    assert.match(stats, /refused session: accounts put out of rotation 1 \| asked again on another account: begun 3 \(a switch each\), delivered 2\)\n {2}put out at: 10:00:40\n/)
    // The switches are tallied with the other retries, by their reason, and the delivered ones without the count of switches.
    assert.match(stats, /jk9 retries started: 4 .*"session_refused",3/)
    assert.match(stats, /jk9 retries delivered: 3 .*"session_refused",2/)
    // Nothing of it in the logs: the line is there and says zero.
    const quiet = scratch(t)
    fs.writeFileSync(path.join(quiet, 'worker.masked.log'), '2026-12-01T10:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(quiet, 'app.masked.log'), `${at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求')}\n`)
    assert.match(run('hour-stats.js', [quiet]), /refused session: accounts put out of rotation 0 \| asked again on another account: begun 0 \(a switch each\), delivered 0\)\n {2}put out at: \n/)
})

// Since Qwen2API-h4n (2026-12-02): hour-stats.js has a line of the upload switch — a request bound to the account of its upload
// meeting the daily-limit notice there has its pictures uploaded again on the next account for the model, and is asked once
// more there. The lines are the counter's (tools/egress-log-watch.js): the upload's own, the whole retry made for it, and the
// three ways it is not made. What the app logs is as tests/egress-log-watch.test.js has it.

test('hour-stats.js: the upload-switch line counts the pictures uploaded again, the whole retry made for it, and the ways it is not made — with their times', t => {
    const dir = scratch(t)
    const at = (second, level, module, message) => `2026-12-02 10:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')} [${level}] [${module}] ${message}`
    fs.writeFileSync(path.join(dir, 'worker.masked.log'), '2026-12-02T10:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(dir, 'app.masked.log'), [
        at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求'),
        // The fact of 01.12 as Qwen2API-h4n makes of it: the notice on the account of the upload, the pictures uploaded
        // again, the request asked once more there, and delivered.
        at(10, 'WARN', 'UPSTREAM', '⚠️ Qwen 日限额通知 (daily_limit_notice)：账户 ske@example.invalid 的模型 qwen3.8-max 今日额度已用尽，该模型暂停轮询 60 分钟'),
        at(10, 'WARN', 'UPLOAD', '⚠️ 附件重新上传 (daily_limit_reupload)：2 个文件（183421 字节）上传到账户 ab***@example.invalid，请求改在该账户上进行'),
        at(10, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: daily_limit_reupload)'),
        at(12, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: daily_limit_reupload)'),
        // Inside a stream of /v1/messages: the upload's line, and the stream's own — no line of the whole retry.
        at(30, 'WARN', 'UPLOAD', '⚠️ 附件重新上传 (daily_limit_reupload)：1 个文件（451 字节）上传到账户 cd***@example.invalid，请求改在该账户上进行'),
        at(30, 'WARN', 'ANTHROPIC', '⚠️ Anthropic 流式日限额静默重试 (daily_limit_retry)：换一个该模型可用的账户重发本轮'),
        at(33, 'INFO', 'ANTHROPIC', '📝 Anthropic 流式日限额静默重试成功 (daily_limit_retry_ok)：另一账户答复了本轮，客户端未见限额通知'),
        // Not made: no account left for the model; an upload that failed.
        at(50, 'WARN', 'UPLOAD', '⚠️ 附件重新上传未进行 (daily_limit_reupload, 原因: no_account)'),
        at(50, 'WARN', 'REQUEST', '⚠️ 模型 qwen3.8-max 的额度在所有可用账户上已用尽，最早 3599 秒后恢复'),
        at(70, 'WARN', 'UPLOAD', '⚠️ 附件重新上传未进行 (daily_limit_reupload, 原因: upload_failed)'),
        // A whole retry of another reason: not this one's.
        at(80, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: daily_limit_notice)'),
        at(81, 'INFO', 'REQUEST', '📝 流式整体重试成功 (原因: daily_limit_notice, 1 switch)')
    ].join('\n') + '\n')
    const stats = run('hour-stats.js', [dir])
    assert.match(stats, /daily limit, pictures uploaded again on another account \(Qwen2API-h4n\): re-uploaded 2 \(3 files\) \| the request's whole retry: begun 1, delivered 1 \| not made: nothing kept 0, no account 1, upload failed 1\n/)
    assert.match(stats, / {2}re-uploaded at: 10:00:10 10:00:30 \| delivered at: 10:00:12\n/)
    // The whole retry is tallied with the other retries, by its reason — one begun, one delivered, beside the notice's; the
    // upload's lines are not retries.
    assert.match(stats, /jk9 retries started: 2 \[\["daily_limit_reupload",1\],\["daily_limit_notice",1\]\]/)
    assert.match(stats, /jk9 retries delivered: 2 \[\["daily_limit_reupload",1\],\["daily_limit_notice",1\]\]/)
    // Nothing of it in the logs: the line is there and says zero.
    const quiet = scratch(t)
    fs.writeFileSync(path.join(quiet, 'worker.masked.log'), '2026-12-02T10:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(quiet, 'app.masked.log'), `${at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求')}\n`)
    assert.match(run('hour-stats.js', [quiet]), /daily limit, pictures uploaded again on another account \(Qwen2API-h4n\): re-uploaded 0 \(0 files\) \| the request's whole retry: begun 0, delivered 0 \| not made: nothing kept 0, no account 0, upload failed 0\n {2}re-uploaded at: {2}\| delivered at: \n/)
})

// Since Qwen2API-v0t (2026-12-02): hour-stats.js has a line of the upload's own error lines (src/utils/upload.js) —
// what the switch's upload_failed above points at, and what any failed upload is said by. The lines are the counter's
// (tools/egress-log-watch.js, app.uploadFailed.*). What the app logs is as tests/egress-log-watch.test.js has it.

test('hour-stats.js: the uploads-failed line counts the STS token call and the flow\'s line, each by its own lines — with their times', t => {
    const dir = scratch(t)
    const at = (second, level, module, message) => `2026-12-02 11:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')} [${level}] [${module}] ${message}`
    fs.writeFileSync(path.join(dir, 'worker.masked.log'), '2026-12-02T11:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(dir, 'app.masked.log'), [
        at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求'),
        // The switch's upload_failed and the lines it points at: the token call failed twice, and the flow's line says the upload once.
        at(10, 'WARN', 'UPLOAD', '⚠️ 附件重新上传未进行 (daily_limit_reupload, 原因: upload_failed)'),
        at(10, 'ERROR', 'UPLOAD', '❌ 请求STS Token失败 (重试: 0)'),
        at(10, 'ERROR', 'UPLOAD', '❌ 请求STS Token失败 (重试: 1)'),
        at(10, 'ERROR', 'UPLOAD', '❌ 文件上传流程失败'),
        // A plain upload of a request with a picture, failed the same way: the flow's line alone says it whole.
        at(40, 'ERROR', 'UPLOAD', '❌ 请求STS Token失败 (重试: 0)'),
        at(40, 'ERROR', 'UPLOAD', '❌ 文件上传流程失败')
    ].join('\n') + '\n')
    const stats = run('hour-stats.js', [dir])
    assert.match(stats, /uploads failed \(Qwen2API-v0t\): the STS token call 3 \| the flow's line 2\n/)
    assert.match(stats, / {2}sts failed at: 11:00:10 11:00:10 11:00:40 \| flow failed at: 11:00:10 11:00:40\n/)
    // Nothing of it in the logs: the line is there and says zero.
    const quiet = scratch(t)
    fs.writeFileSync(path.join(quiet, 'worker.masked.log'), '2026-12-02T11:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(quiet, 'app.masked.log'), `${at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求')}\n`)
    assert.match(run('hour-stats.js', [quiet]), /uploads failed \(Qwen2API-v0t\): the STS token call 0 \| the flow's line 0\n {2}sts failed at: {2}\| flow failed at: \n/)
})

// Since Qwen2API-cqe (2026-12-02): hour-stats.js has a line of the quota said by an error frame — the daily limit's wall by
// another word, `quota_limit` under a 200, on the road without a stream of /v1/chat/completions. The lines are the counter's
// (tools/egress-log-watch.js): the recognition — app.quotaFrame, by the code on the line —, and the whole retry made for it —
// app.wholeAnswerRetry.quota_frame, a begun line for every switch —, with the delivered line that says how many there were
// (app.quotaFrameRetry.*). What the app logs is as tests/egress-log-watch.test.js has it.

test('hour-stats.js: the quota-frame line counts the answers that carried the frame — by code — and the switches of the whole retry made for them — with their times', t => {
    const dir = scratch(t)
    const at = (second, level, module, message) => `2026-12-02 12:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')} [${level}] [${module}] ${message}`
    const recognized = (second, account, code) => at(second, 'WARN', 'UPSTREAM', `⚠️ Qwen 以错误帧报告额度耗尽 (quota_frame)：账户 ${account} 的模型 qwen3.7-plus，code ${code}`)
    const marked = (second, account) => at(second, 'WARN', 'ACCOUNT', `⚠️ 账户 ${account} 模型 qwen3.7-plus 额度已耗尽，该模型暂停轮询 60 分钟`)
    fs.writeFileSync(path.join(dir, 'worker.masked.log'), '2026-12-02T12:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(dir, 'app.masked.log'), [
        at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求'),
        // The fact of 02.12 as Qwen2API-cqe makes of it: the frame on one account, the request asked again on another, delivered.
        recognized(10, 'one@example.invalid', 'quota_limit'), marked(10, 'one@example.invalid'),
        at(10, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: quota_frame)'),
        at(12, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: quota_frame, 1 switch)'),
        // The old word of the wall, on two accounts of one request: two switches, delivered.
        recognized(30, 'two@example.invalid', 'RateLimited'), marked(30, 'two@example.invalid'),
        recognized(31, 'ab***@example.invalid', 'RateLimited'), marked(31, 'ab***@example.invalid'),
        at(30, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: quota_frame)'),
        at(31, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: quota_frame)'),
        at(33, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: quota_frame, 2 switches)'),
        // The last account: the request asked away from once more, and the request module's own refusal ends it. No delivery.
        recognized(50, 'cd***@example.invalid', 'quota_limit'), marked(50, 'cd***@example.invalid'),
        at(50, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: quota_frame)'),
        at(50, 'WARN', 'REQUEST', '⚠️ 模型 qwen3.7-plus 的额度在所有可用账户上已用尽，最早 3599 秒后恢复'),
        // A whole retry of another reason: not this one's.
        at(70, 'WARN', 'REQUEST', '⚠️ 流式整体重试 (原因: daily_limit_notice)'),
        at(71, 'INFO', 'REQUEST', '📝 流式整体重试成功 (原因: daily_limit_notice, 1 switch)')
    ].join('\n') + '\n')
    const stats = run('hour-stats.js', [dir])
    assert.match(stats, /quota by an error frame \(Qwen2API-cqe\): answered with it 4 \[\["quota_limit",2\],\["RateLimited",2\]\] \| asked again on another account: begun 4 \(a switch each\), delivered 2; their switches 3 over 2 request\(s\), more than one: 1\n/)
    assert.match(stats, / {2}answered with it at: 12:00:10 12:00:30 12:00:31 12:00:50 \| delivered at: 12:00:12 12:00:33\n/)
    // The switches are tallied with the other retries, by their reason; the delivered ones without the count of switches.
    assert.match(stats, /jk9 retries started: 5 \[\["quota_frame",4\],\["daily_limit_notice",1\]\]/)
    assert.match(stats, /jk9 retries delivered: 3 \[\["quota_frame",2\],\["daily_limit_notice",1\]\]/)
    // Nothing of it in the logs: the line is there and says zero.
    const quiet = scratch(t)
    fs.writeFileSync(path.join(quiet, 'worker.masked.log'), '2026-12-02T12:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(quiet, 'app.masked.log'), `${at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求')}\n`)
    assert.match(run('hour-stats.js', [quiet]), /quota by an error frame \(Qwen2API-cqe\): answered with it 0 \[\] \| asked again on another account: begun 0 \(a switch each\), delivered 0; their switches 0 over 0 request\(s\), more than one: 0\n {2}answered with it at: {2}\| delivered at: \n/)
})

test('hour-stats.js: the chats/new road the whole retry takes, a switch that had nowhere to start, and the retry not made for a client gone — by the counter\'s patterns (Qwen2API-zps)', t => {
    const dir = scratch(t)
    const at = (second, level, module, message) => `2026-12-01 10:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')} [${level}] [${module}] ${message}`
    fs.writeFileSync(path.join(dir, 'worker.masked.log'), '2026-12-01T10:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(dir, 'app.masked.log'), [
        at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求'),
        // The road: the worker's refusal by the one code a chats_new_timeout retry follows, and the request asked
        // again — begun, and delivered. A begun line of another reason stays another road's.
        at(10, 'ERROR', 'CHAT', '❌ CHAT_CREATION_TRANSPORT=browser: chats/new через signin-worker не прошёл (egress_timeout): signin-worker egress: egress_timeout'),
        at(10, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: chats_new_timeout)'),
        at(11, 'INFO', 'REQUEST', '📝 非流式整体重试成功 (原因: chats_new_timeout)'),
        at(20, 'ERROR', 'CHAT', '❌ CHAT_CREATION_TRANSPORT=browser: chats/new через signin-worker не прошёл (egress_timeout): signin-worker egress: egress_timeout'),
        at(21, 'WARN', 'REQUEST', '⚠️ 非流式整体重试 (原因: upstream_5xx, 502)'),
        // The switch that had nowhere to start: the three lines of one run. One of another request's, alone.
        at(30, 'WARN', 'ACCOUNT', '⚠️ 没有未排除且可用的账户，停止重试'),
        at(30, 'ERROR', 'ACCOUNT', '❌ 所有账户令牌都不可用'),
        at(30, 'ERROR', 'TOKEN', '❌ 无法获取有效的访问令牌'),
        at(40, 'ERROR', 'ACCOUNT', '❌ 所有账户令牌都不可用'),
        // The retry not made for a client gone, with and without the stream's word.
        at(50, 'WARN', 'REQUEST', '⚠️ 非流式整体重试不需要 (原因: client_left)'),
        at(51, 'WARN', 'REQUEST', '⚠️ 流式整体重试不需要 (原因: client_left)')
    ].join('\n') + '\n')
    const stats = run('hour-stats.js', [dir])
    assert.match(stats, /chats\/new road: the worker could not carry 2 \| asked again for it: begun 1, delivered 1\n/)
    // The lines are counted as lines are: the lone second line of another request's is a line of the same shape.
    assert.match(stats, /switch nowhere \(a pass-over emptied the pool\): excluded 1 \| no tokens 2 \| no token to send on 1\n/)
    assert.match(stats, /retries not made, the client gone while the attempt was out \(client_left\): 2\n/)
    // Nothing of it in the logs: the lines are there and say zero.
    const quiet = scratch(t)
    fs.writeFileSync(path.join(quiet, 'worker.masked.log'), '2026-12-01T10:00:00.000Z request POST /egress -> 200 850ms\n')
    fs.writeFileSync(path.join(quiet, 'app.masked.log'), `${at(0, 'INFO', 'REQUEST', '🌐 发送聊天请求')}\n`)
    const empty = run('hour-stats.js', [quiet])
    assert.match(empty, /chats\/new road: the worker could not carry 0 \| asked again for it: begun 0, delivered 0\n/)
    assert.match(empty, /switch nowhere \(a pass-over emptied the pool\): excluded 0 \| no tokens 0 \| no token to send on 0\n/)
    assert.match(empty, /retries not made, the client gone while the attempt was out \(client_left\): 0\n/)
})

test('hour-stats.js: the line of a refresh that failed ends with what the page said of it (Qwen2API-xt4) — tallied by what stands in its bracket, as before, and printed with the line, a sign over the code unit of the cut whole', t => {
    const dir = scratch(t)
    const stamp = '2026-11-28T10:00:00.000Z'
    // The sign of the logger standing over the code unit 150 of the line — the tool prints a line of the worker from 11 to 150.
    const head = `${stamp} token-refresh failed (refused, status 200, code Bad_Request, 900 ms) — proxy A (message: `
    const sign = '🌐', tail = ' Invalid request header)'
    const edge = head + 'm'.repeat(149 - head.length) + sign + tail
    // By code units the cut keeps the sign's first half, alone; by code points the sign, whole.
    assert.ok(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])$/.test(edge.slice(11, 150)), 'the sign stands over the code unit of the cut')
    const maskedMessage = `${stamp} token-refresh failed (refused, status 401, code unauthorized, 12 ms) — proxy B (message: Login expired for <address> (<ip>); sign in again)`
    fs.writeFileSync(path.join(dir, 'worker.masked.log'), [
        edge,
        maskedMessage,
        // A line from before the image: as it was.
        `${stamp} token-refresh failed (network_error, 8183 ms) — proxy C, net::ERR_CONNECTION_RESET auth.qwen.ai/api/v2/auths/refresh`
    ].join('\n') + '\n')
    fs.writeFileSync(path.join(dir, 'app.masked.log'), '')
    const stats = run('hour-stats.js', [dir])
    // The tally is by what stands in the bracket after the marker — the milliseconds as N: the message stands after it, and no key changes.
    assert.match(stats, /token-refresh failed: 3\n {2}1 × \(refused, status 200, code Bad_Request, N ms\)\n {2}1 × \(refused, status 401, code unauthorized, N ms\)\n {2}1 × \(network_error, N ms\)\n/)
    // Each line is printed from its 11th sign to its 150th, its message with it; the sign over the code unit of the cut comes out
    // whole, and is not cut in half.
    assert.ok(stats.includes(`    ${edge.slice(11, 149)}${sign}\n`), stats)
    assert.ok(stats.includes(`    ${Array.from(maskedMessage).slice(11, 150).join('')}\n`), stats)
    assert.equal(stats.includes('\uFFFD'), false, stats)
})

// Qwen2API-9gu, item 6 (2026-11-28): the start record of cpu-watch.js told the number of processors under the name
// `hz`, which is a tick rate. It is `cpus` now. The script reads /proc, so it does not run outside Linux: the
// record is taken out of the file and made as the script makes it.

test('cpu-watch.js: the start record names the number of processors `cpus`, and nothing of it is `hz`', () => {
    const source = read('cpu-watch.js')
    // The number is compared with the machine's own: where the machine tells none, the comparison would say nothing.
    assert.ok(os.cpus().length > 0, 'this machine tells its processors')
    const line = source.split('\n').find(text => text.includes("kind: 'start'"))
    const literal = /\bJSON\.stringify\((\{.*\})\)/.exec(line)[1]
    // As the script makes it, with the processes of two accounts seen; read back from JSON, as its reader has it.
    const record = JSON.parse(JSON.stringify(vm.runInNewContext(`(${literal})`, { prev: new Map([['account-01234567', 10], ['account-89abcdef', 5]]), require })))
    assert.deepEqual(record, { at: 0, kind: 'start', accounts: ['account-01234567', 'account-89abcdef'], procs: 2, cpus: os.cpus().length })
    // The commands only: the header’s comment says what the field was called.
    assert.doesNotMatch(source.split('\n').filter(text => !text.startsWith('//')).join('\n'), /\bhz\b/)
})

// Since Qwen2API-056 (2026-11-30): fetch-logs.sh removes the directory it had the host make once everything of it is
// here. Here ssh runs the script it is given on this machine, with /root/ made a directory of the test's, and scp
// copies from it; docker and stat answer as the host's would — the stack is not touched. The repository is a scratch
// one with the five files the script reads; its v2-save-logs.sh is the repository copy with /root/ made the host of
// the test's, for it runs as a file of its own.
// The shell the scripts are written for, as tests/prod-host-scripts.test.js tells it.

const probed = spawnSync('bash', ['-c', 'uname -s'], { encoding: 'utf8' })
const bashHere = probed.status === 0 && !(process.platform === 'win32' && /linux/i.test(probed.stdout))

test('fetch-logs.sh: a fetch that ends well removes the directory on the host; KEEP_HOST=1 leaves it; a failure at any exit leaves it and says so; a directory that is not what the script made is left with the reason and exit 7', { skip: bashHere ? false : 'no bash here to run it' }, t => {
    const dir = scratch(t)
    const here = name => path.join(dir, name).replace(/\\/g, '/')
    const host = here('host')
    fs.mkdirSync(host)
    const copy = here('repo/tools/prod-host')
    fs.mkdirSync(copy, { recursive: true })
    for (const name of ['print.js', 'hour-stats.js']) fs.copyFileSync(path.join(tools, name), path.join(copy, name))
    fs.copyFileSync(path.join(tools, '..', 'egress-log-watch.js'), `${here('repo/tools')}/egress-log-watch.js`)
    const saved = read('v2-save-logs.sh').replace(/\/root\//g, () => '${FAKE_ROOT}/')
    assert.notEqual(saved, read('v2-save-logs.sh'), 'v2-save-logs.sh names /root/ — made the host of the test\'s')
    fs.writeFileSync(path.join(copy, 'v2-save-logs.sh'), saved)
    // What the two containers wrote (a generation through the pages), and an app's log with not one line of the app's.
    const workerLog = here('worker.log'), appLog = here('app.log'), noLog = here('none.log')
    fs.writeFileSync(workerLog, [
        '2026-11-30T10:00:01.000Z request POST /egress -> 200 850ms',
        '2026-11-30T10:00:02.000Z egress /api/v2/chats/new -> 200 (1/16 pages)'
    ].join('\n') + '\n')
    fs.writeFileSync(appLog, [
        '2026-11-30 10:00:01 [INFO] [REQUEST] 🌐 发送聊天请求',
        '2026-11-30 10:00:02 [INFO] [V2SESSION] ✅ v2 会话已续期 (ab@example.com, 触发原因: timer)'
    ].join('\n') + '\n')
    fs.writeFileSync(noLog, '')
    // The script as it is, with its helpers put in after its first line of code: ssh and scp go to the host of the
    // test's; docker answers from the two files; stat says what FAKE_OWNER and FAKE_MODE say. Each ssh is written
    // down by what it was asked to export.
    const lines = read('fetch-logs.sh').split('\n')
    const anchor = 'set -u'
    assert.equal(lines.filter(line => line === anchor).length, 1, `one line «${anchor}» in fetch-logs.sh`)
    const script = path.join(copy, 'fetch-logs.sh')
    fs.writeFileSync(script, lines.flatMap(line => line === anchor ? [line, ...[
        'ssh() {',
        '  local cmd=${*: -1}; cmd=${cmd% bash -s}',
        `  printf '%s\\n' "$cmd" >> "${here('ssh.calls')}"`,
        '  case "${FAKE_SSH_FAIL:-}" in 1) return 255 ;; remove) case "$cmd" in NAME=*) return 255 ;; esac ;; esac',
        // FAKE_REMOVE_ABSENT: the directory is gone by the time the removal asks for it.
        '  case "$cmd" in NAME=*) [ -z "${FAKE_REMOVE_ABSENT:-}" ] || rm -rf "$FAKE_ROOT/v2-logs-${cmd#NAME=}" ;; esac',
        '  ( eval "export $cmd"; sed "s#/root/#$FAKE_ROOT/#g" | bash -s )',
        '}',
        'scp() {',
        '  local dst=${*: -1} src',
        '  [ "${FAKE_SCP_FAIL:-0}" != 1 ] || return 1',
        '  for src in "${@: -5:4}"; do src=${src#*:}; cp -f "$FAKE_ROOT/${src#/root/}" "$dst" || return 1; done',
        '  [ -z "${FAKE_CORRUPT:-}" ] || printf \'garbage\' >> "$dst/$FAKE_CORRUPT"',
        '  return 0',
        '}',
        'docker() {',
        '  case "$1" in',
        `    ps) printf '%s\\n' 'qwen2api-m04skwsg8kck8ckwkc04ssss-abc123' 'signin-worker-m04skwsg8kck8ckwkc04ssss-abc123' ;;`,
        '    logs) case "$2" in *signin-worker*) cat "$FAKE_WORKER" ;; *) cat "$FAKE_APP" ;; esac ;;',
        '    inspect) [ -z "${FAKE_EXTRA:-}" ] || : > "$FAKE_ROOT/v2-logs-$NAME/$FAKE_EXTRA"; printf \'%s\\n\' \'registry.example/qwen2api:abc1234\' ;;',
        '  esac',
        '}',
        'stat() {',
        '  case "$2" in %U) printf \'%s\\n\' "${FAKE_OWNER:-root}" ;; %a) printf \'%s\\n\' "${FAKE_MODE:-700}" ;; *) command stat "$@" ;; esac',
        '}',
        'export -f docker stat',
        'export FAKE_WORKER FAKE_APP FAKE_OWNER FAKE_MODE'
    ]] : [line]).join('\n'))
    const env = { ...process.env, PROD_HOST: 'fake', FAKE_ROOT: host, FAKE_WORKER: workerLog, FAKE_APP: appLog }
    const out = name => here(`out/${name}`)
    // The out dir is the second argument: every run writes under it, into a directory of its name.
    const run = (name, extra = {}) => spawnSync('bash', [script, name, here('out')], { encoding: 'utf8', env: { ...env, ...extra } })
    const hostDir = name => path.join(host, `v2-logs-${name}`)
    const asked = () => fs.existsSync(here('ssh.calls')) ? fs.readFileSync(here('ssh.calls'), 'utf8').split('\n').filter(Boolean) : []
    const removals = () => asked().filter(call => call.startsWith('NAME=')).length
    const hostScript = path.join(host, 'v2-save-logs.sh')
    fs.copyFileSync(path.join(copy, 'v2-save-logs.sh'), hostScript)
    // The last line of every failure before the removal: what is on the host stays, and how it goes.
    const kept = (name, why) => `left on the host: /root/v2-logs-${name}${why} — it goes by a fetch that ends well (this script again), or by hand after a look: rm -rf -- /root/v2-logs-${name}\n`

    // A fetch that ends well: the four files are here and as the host printed them, the counter and the statistics
    // are written, the raw pair is gone — and so is the directory on the host.
    const ok = run('ok')
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`)
    assert.match(ok.stdout, /app\.log MATCH [0-9a-f]{64}/)
    assert.match(ok.stdout, /=== remove on the host: v2-logs-ok\n.*removed \S*\/v2-logs-ok\nremove rc=0/)
    assert.match(ok.stdout, /removed on the host: \/root\/v2-logs-ok\n$/)
    assert.equal(fs.existsSync(hostDir('ok')), false, 'the directory on the host is gone')
    for (const file of ['ok/worker.masked.log', 'ok/app.masked.log', 'ok.counter.txt', 'ok.stats.txt']) assert.ok(fs.existsSync(out(file)), file)
    for (const name of ['worker.log', 'app.log']) assert.equal(fs.existsSync(out(`ok/${name}`)), false, `the raw ${name} is gone`)
    assert.equal(removals(), 1, 'one removal asked of the host')
    assert.match(fs.readFileSync(out('ok/app.masked.log'), 'utf8'), /ab\*\*\*@example\.com/)

    // KEEP_HOST=1: everything here, and the directory on the host left — the host is not asked to remove it.
    const keptByFlag = run('kept', { KEEP_HOST: '1' })
    assert.equal(keptByFlag.status, 0, keptByFlag.stdout)
    assert.ok(fs.existsSync(hostDir('kept')), 'the directory stays')
    assert.match(keptByFlag.stdout, /left on the host by KEEP_HOST=1: \/root\/v2-logs-kept\n$/)
    assert.equal(removals(), 1, 'no second removal asked')

    // A failure at each exit before the removal: the directory stays — wanted for the retry and for the look —, the
    // host is not asked to remove it, and the output says so.
    const mismatch = run('mismatch', { FAKE_CORRUPT: 'app.log' })
    const before = removals()
    assert.equal(mismatch.status, 1, mismatch.stdout)
    assert.ok(fs.existsSync(hostDir('mismatch')), 'a fetch whose sums did not match leaves the directory')
    assert.match(mismatch.stdout, /app\.log MISMATCH/)
    // What the output ends with on a mismatch: the files it kept, then the last line of every failure.
    assert.ok(mismatch.stdout.endsWith(`=== kept: ${out('mismatch')} (masked copies), ${out('mismatch')}.counter.txt, ${out('mismatch')}.stats.txt\n${kept('mismatch', ' — the sums did not match')}`), mismatch.stdout.slice(-400))
    // The host's v2-save-logs.sh is not one the script knows: nothing is run on the host; a directory of an earlier
    // run is as it was.
    fs.appendFileSync(hostScript, '# changed on the host\n')
    fs.mkdirSync(hostDir('unknown')); fs.writeFileSync(path.join(hostDir('unknown'), 'marker'), 'earlier\n')
    const unknown = run('unknown')
    fs.copyFileSync(path.join(copy, 'v2-save-logs.sh'), hostScript)
    assert.equal(unknown.status, 3, unknown.stdout)
    assert.equal(fs.readFileSync(path.join(hostDir('unknown'), 'marker'), 'utf8'), 'earlier\n')
    assert.ok(unknown.stdout.endsWith(kept('unknown', ' (as an earlier run left it, if there is one)')), unknown.stdout.slice(-400))
    // ssh failed: whether the directory was made is not known — it stays as it is.
    fs.mkdirSync(hostDir('sshfail'))
    const sshFail = run('sshfail', { FAKE_SSH_FAIL: '1' })
    assert.equal(sshFail.status, 4, sshFail.stdout)
    assert.ok(fs.existsSync(hostDir('sshfail')))
    assert.ok(sshFail.stdout.endsWith(kept('sshfail', ' (if this run made it: ssh failed)')), sshFail.stdout.slice(-400))
    // scp failed, and a log without one line of its side's: the host made the directory, and it stays.
    const scpFail = run('scpfail', { FAKE_SCP_FAIL: '1' })
    assert.equal(scpFail.status, 5, scpFail.stdout)
    assert.ok(fs.existsSync(hostDir('scpfail')), 'made by the host before scp failed')
    assert.ok(scpFail.stdout.endsWith(kept('scpfail', '')), scpFail.stdout.slice(-400))
    const noLines = run('empty', { FAKE_APP: noLog })
    assert.equal(noLines.status, 6, noLines.stdout)
    assert.ok(fs.existsSync(hostDir('empty')))
    assert.ok(noLines.stdout.endsWith(kept('empty', '')), noLines.stdout.slice(-400))
    assert.equal(removals(), before, 'no removal asked of the host on a failure')

    // The counter fell of its own — its code 3 (Qwen2API-zps): everything of the directory is here, but the pair
    // on the host is wanted for the run that reads it. The host is not asked to remove it, and the output says so
    // with exit 7; a verdict — 0, 1 or 2 — is a counter that passed, and removes as before (the run «ok» above).
    // process.exit(3) stands for the fall: the code of it is all the script reads.
    fs.writeFileSync(`${here('repo/tools')}/egress-log-watch.js`, 'process.exit(3)\n')
    const fell = run('fell')
    assert.equal(fell.status, 7, fell.stdout)
    assert.ok(fs.existsSync(hostDir('fell')), 'the counter that fell keeps the directory on the host')
    assert.match(fell.stdout, /counter exit=3/)
    assert.ok(fell.stdout.endsWith(`NOT REMOVED on the host: /root/v2-logs-fell — the counter fell (exit 3) and said nothing of the window; it goes by a fetch that ends well (this script again), or by hand after a look: rm -rf -- /root/v2-logs-fell\n`), fell.stdout.slice(-400))
    fs.copyFileSync(path.join(tools, '..', 'egress-log-watch.js'), `${here('repo/tools')}/egress-log-watch.js`)
    const again = run('again')
    assert.equal(again.status, 0, again.stdout)
    assert.equal(fs.existsSync(hostDir('again')), false, 'with the counter back, the next fetch removes as before')

    // A directory that is not what the script made is left, with the reason: a fifth entry; another owner; another
    // mode; a link where a directory should be; and — asked of the removal alone, run as the host runs it — a name
    // that is not a plain word. The logs are here all the same: exit 7, and the kept files are in their place.
    const extra = run('extra', { FAKE_EXTRA: 'extra.txt' })
    assert.equal(extra.status, 7, extra.stdout)
    assert.ok(fs.existsSync(path.join(hostDir('extra'), 'extra.txt')), 'the directory with the fifth entry stays')
    assert.match(extra.stdout, /STOP \S*\/v2-logs-extra: 1 entries other than the four files\nremove rc=4/)
    assert.match(extra.stdout, /NOT REMOVED on the host: \/root\/v2-logs-extra — the reason is above\./)
    assert.ok(fs.existsSync(out('extra.counter.txt')), 'the counter was written all the same')
    const foreign = run('foreign', { FAKE_OWNER: 'someone' })
    assert.equal(foreign.status, 7, foreign.stdout)
    assert.ok(fs.existsSync(hostDir('foreign')))
    assert.match(foreign.stdout, /STOP \S*\/v2-logs-foreign: owner someone, mode 700\nremove rc=4/)
    const open = run('open', { FAKE_MODE: '755' })
    assert.equal(open.status, 7, open.stdout)
    assert.ok(fs.existsSync(hostDir('open')))
    assert.match(open.stdout, /STOP \S*\/v2-logs-open: owner root, mode 755\nremove rc=4/)
    const elsewhere = here('elsewhere')
    fs.mkdirSync(elsewhere); fs.writeFileSync(path.join(elsewhere, 'untouched.txt'), 'still here\n')
    const link = hostDir('link')
    fs.symlinkSync(elsewhere, link, process.platform === 'win32' ? 'junction' : 'dir')
    const linked = run('link')
    assert.equal(linked.status, 7, linked.stdout)
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link stays')
    assert.equal(fs.readFileSync(path.join(elsewhere, 'untouched.txt'), 'utf8'), 'still here\n', 'and what it points to')
    assert.match(linked.stdout, /STOP \S*\/v2-logs-link: not a plain directory\nremove rc=4/)
    // The removal itself not reaching the host: the logs are here, the directory stays, and it is exit 7.
    const unreachable = run('unreachable', { FAKE_SSH_FAIL: 'remove' })
    assert.equal(unreachable.status, 7, unreachable.stdout)
    assert.ok(fs.existsSync(hostDir('unreachable')))
    assert.match(unreachable.stdout, /remove rc=255/)
    // The directory gone by the time the removal asks for it: no error, and the output does not claim a removal.
    const gone = run('gone', { FAKE_REMOVE_ABSENT: '1' })
    assert.equal(gone.status, 0, gone.stdout)
    assert.match(gone.stdout, /absent \S*\/v2-logs-gone\nremove rc=0/)
    assert.match(gone.stdout, /nothing to remove on the host: \/root\/v2-logs-gone — it was already gone\n$/)
    // The name, checked on the host too — the removal as the host runs it, alone: a name that is not a plain word is
    // refused before anything is looked at; a directory that is not there is no error.
    const text = read('fetch-logs.sh')
    const removal = /<<'REMOVE'[^\n]*\n([\s\S]*?)\nREMOVE\n/.exec(text)
    assert.ok(removal, 'the removal the host runs')
    const alone = here('remove.sh')
    fs.writeFileSync(alone, removal[1].replace(/\/root\//g, () => `${host}/`) + '\n')
    fs.mkdirSync(hostDir('two words'))
    const refused = spawnSync('bash', [alone], { encoding: 'utf8', env: { ...process.env, NAME: 'two words' } })
    assert.equal(refused.status, 3, refused.stdout)
    assert.equal(refused.stdout, 'NAME-REFUSED\n')
    assert.ok(fs.existsSync(hostDir('two words')), 'nothing was looked at, nothing removed')
    const absent = spawnSync('bash', [alone], { encoding: 'utf8', env: { ...process.env, NAME: 'absent' } })
    assert.equal(absent.status, 0, absent.stdout)
    assert.match(absent.stdout, /^absent \S*\/v2-logs-absent\n$/)
    // The four must be regular files, and the listing that counts the rest must have succeeded: a look-alike among
    // the four stops the removal, and so does a find that cannot run. Here stat is the test's own, as in the script
    // run — on this machine the owner is not root.
    const withHostCommands = (name, commands) => spawnSync('bash', ['-c', `${commands} export -f stat find; NAME=${name} bash "${alone}"`], { encoding: 'utf8' })
    const statOfTheHost = 'stat() { case "$2" in %U) printf \'%s\\n\' root ;; %a) printf \'%s\\n\' 700 ;; *) command stat "$@" ;; esac; }; '
    fs.mkdirSync(hostDir('lookalike'))
    for (const file of ['worker.log', 'worker.masked.log', 'app.masked.log']) fs.writeFileSync(path.join(hostDir('lookalike'), file), 'x')
    fs.symlinkSync(elsewhere, path.join(hostDir('lookalike'), 'app.log'), process.platform === 'win32' ? 'junction' : 'dir')
    const lookalike = withHostCommands('lookalike', statOfTheHost)
    assert.equal(lookalike.status, 4, lookalike.stdout)
    assert.match(lookalike.stdout, /^STOP \S*\/v2-logs-lookalike: app\.log is not a regular file\n$/)
    assert.ok(fs.existsSync(path.join(hostDir('lookalike'), 'worker.log')), 'nothing removed')
    assert.equal(fs.readFileSync(path.join(elsewhere, 'untouched.txt'), 'utf8'), 'still here\n')
    fs.mkdirSync(hostDir('unlisted'))
    for (const file of ['worker.log', 'app.log', 'worker.masked.log', 'app.masked.log']) fs.writeFileSync(path.join(hostDir('unlisted'), file), 'x')
    const unlisted = withHostCommands('unlisted', `${statOfTheHost}find() { return 127; }; `)
    assert.equal(unlisted.status, 4, unlisted.stdout)
    assert.match(unlisted.stdout, /^STOP \S*\/v2-logs-unlisted: could not list it\n$/)
    assert.ok(fs.existsSync(path.join(hostDir('unlisted'), 'app.log')), 'a listing that failed removes nothing')
    // And at the very start of the script: a name that is not a plain word is refused before the host is asked
    // anything.
    const calls = asked().length
    assert.equal(run('not a word').status, 2)
    assert.equal(asked().length, calls, 'the host was not asked')
})

// Qwen2API-1g4 (2026-12-03): the cuts of the JS tools of the directory count code points. An emoji is a sign
// above U+FFFF — two code units — and `slice` counts code units: it cuts one in half, and the half comes out
// as U+FFFD. The app's logger puts an emoji in every third line of its log (🌐, 📝, 🔄: 33 to 39 code units
// into the line), and ctx.js, whose header said «по символам», cut the logger's emoji in half in 213 of the 279
// matches of one search on a saved window. The caps of hour-stats.js, count.js and window-look.js met none in
// three windows — free text all the same, cut by code points now, as the shell scripts that read the same lines
// cut by characters since Qwen2API-fsp. The cut is one line, a copy in each of the four, as cutc is in the
// scripts. print.js cuts no text; cpu-watch.js cuts the name of a profile folder and the line of /proc — ASCII
// by construction.

const CUT = "const cut = (text, from, to) => Array.from(text).slice(from, to).join('');"
// The cuts by code points: the tool, the call as it stands in it, and how many times it stands.
const CODE_POINT_CUTS = [
    ['ctx.js', 'cut(l, Math.max(0, at - b), at)'], ['ctx.js', 'cut(l, end, end + a)'],
    ['count.js', 'cut(mask(x.l), 20, 170)'],
    ['hour-stats.js', 'cut(x.l, 11, 150)'], ['hour-stats.js', 'cut(W[i].l, 25, 110)'], ['hour-stats.js', 'cut(r.l, 25, 90)'],
    ['hour-stats.js', 'cut(u.l, 25, 130)'], ['hour-stats.js', 'cut(norm(x.l.slice(25)), 0, 100)'], ['hour-stats.js', 'cut(norm(x.l.slice(21)), 0, 110)', 2],
    ['window-look.js', ', 0, 190)'], ['window-look.js', 'cut(l, 0, width || 300)'], ['window-look.js', ', 0, 80)']
]
// Every slice of a string that stays by code units in the four, by what it is given: the arguments of the
// command line and the cut's own array; a timestamp, a time and an hour; the head of a line up to a match in
// ctx.js; in hour-stats.js what follows a timestamp for a test of it, what stands from a marker to the end, the
// hour of a request and the arrays of its tallies; in window-look.js the arrays of its heads, of its rows and
// of its window, and its totals line — the slice of the whole-retry lines, which show() never printed, is
// out since Qwen2API-r0b. A new slice fails here until it is one of these — or goes through the cut.
const UNIT_SLICES = {
    'ctx.js': ['2', 'from, to', '0, m.index'],
    'count.js': ['2', 'from, to', '0, 24', '0, 10', '11, 19'],
    'hour-stats.js': ['2', 'from, to', '0, 24', '0, 10', '11, 19', "x.l.indexOf('token-refresh failed')", '25', '25', '25', '0, 12', '11, 15', '21', '21', '0, 14'],
    'window-look.js': ['2', 'from, to', '0, 2', '0, top || 40', '-tail', '0, 900', '-40']
}

test('the JS tools of the directory cut by code points: the cut is defined once in each of the four, the same line, every cut of a line of text goes through it, and a slice of a string stays by code units only where the table of them says what it is given', () => {
    for (const [name, said] of Object.entries(UNIT_SLICES)) {
        const lines = read(name).split('\n')
        assert.equal(lines.filter(line => line === CUT).length, 1, `${name}: the cut is defined once, as the others have it`)
        const code = lines.filter(line => !line.startsWith('//')).join('\n')
        for (const [of, call, times = 1] of CODE_POINT_CUTS) {
            if (of === name) assert.equal(code.split(call).length - 1, times, `${name}: ${call} stands ${times === 1 ? 'once' : `${times} times`}`)
        }
        // Every slice of the file outside its comments, by what it is given.
        const slices = [...code.matchAll(/\.slice\(([^()]*(?:\([^()]*\))?[^()]*)\)/g)].map(match => match[1])
        assert.deepEqual(slices.sort(), [...said].sort(), `${name}: the slices by code units are those of the table, and no other`)
    }
})

// A sign over the code unit of a cut: `head` — ASCII — then the sign, then `tail`. The sign's first code unit is
// the one at head.length: a cut by code points that ends there keeps the sign, the same cut by code units keeps
// its first half — which prints as U+FFFD.
const overTheUnit = (head, sign, tail = ' tail') => head + sign + tail
const LONE_HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
// Signs above U+FFFF: two of the logger's, and one of the plane 2.
const SIGNS = [['the logger’s 🌐', '🌐'], ['the logger’s 📝', '📝'], ['a sign of the plane 2', '\u{20000}']]

test('ctx.js counts its context by code points: a sign over the code unit of the cut — b signs before the match, a after it — comes out whole; the cut by code units kept half of it', t => {
    const file = path.join(scratch(t), 'app.log')
    for (const [what, sign] of SIGNS) {
        const before = `tag ${sign}0123456789MATCH`, after = `MATCH0123456789${sign} end`
        // Eleven signs of context on each side of the match: the sign and ten digits. By code units the cut
        // ended between the halves of the sign before the match, and began between them after it.
        assert.ok(LONE_HALF.test(before.slice(5, 16)) && LONE_HALF.test(after.slice(5, 16)), `${what}: the sign stands over the code unit of the cut`)
        fs.writeFileSync(file, `${before}\n${after}\n`)
        const out = run('ctx.js', [file, 'MATCH', 11, 11, 5])
        assert.equal(out, `1: ${sign}0123456789⟦MATCH⟧\n2: ⟦MATCH⟧0123456789${sign}\n[${file}: 2 matches]\n`, what)
    }
})

test('count.js cuts the line of the tokens to refresh by code points: a sign over the code unit 170 comes out whole; the cut by code units kept half of it', t => {
    const dir = scratch(t)
    fs.writeFileSync(path.join(dir, 'worker.masked.log'), '2026-11-28T10:00:00.000Z request POST /egress -> 200 850ms\n')
    for (const [what, sign] of SIGNS) {
        const head = '2026-11-28 10:00:01 [INFO] [TOKEN] 发现 3 个令牌需要刷新: '.padEnd(169, 'x')
        fs.writeFileSync(path.join(dir, 'app.masked.log'), `${overTheUnit(head, sign)}\n`)
        assert.ok(LONE_HALF.test(overTheUnit(head, sign).slice(20, 170)), `${what}: the sign stands over the code unit of the cut`)
        const out = run('count.js', [dir])
        assert.ok(out.includes(`  10:00:01 ${head.slice(20)}${sign}\n`), `${what}:\n${out}`)
        assert.ok(!out.includes('\uFFFD'), `${what}: no sign is cut in half`)
    }
})

test('hour-stats.js cuts by code points: a sign over the code unit of each of its cuts — the refreshes, the call after one, the refresh in the line of that call, a refusal, the shapes of the other lines of the worker and of the app’s errors and warnings — comes out whole', t => {
    const dir = scratch(t)
    for (const [what, sign] of SIGNS) {
        const stamp = '2026-11-28T10:00:00.000Z', app = '2026-11-28 10:00:02 '
        // A head of a line for each cut, ASCII up to the sign: the sign's first code unit is the last the cut
        // by code units keeps. The other line of the worker and the lines of the app are cut after their
        // timestamp is dropped — 25 and 21 code units —, so there the count is from it.
        const heads = {
            long: `${stamp} token-refresh ok (100 ms, 5 min left) `.padEnd(149, 'x'),
            short: `${stamp} token-refresh ok (100 ms, 5 min left) `.padEnd(89, 'x'),
            call: `${stamp} egress /api/v2/chats/new -> 200 (5 ms) `.padEnd(109, 'x'),
            refusal: `${stamp} egress /api/v2/chats/new -> 200 (1200 ms) — code unauthorized `.padEnd(129, 'x'),
            unknown: `${stamp} ${'y'.repeat(99)}`,
            error: `${app}[ERROR] [CHAT] ${'y'.repeat(95)}`,
            warning: `${app}[WARN] [CHAT] ${'y'.repeat(96)}`
        }
        // The bounds of each cut as the tool has them: by code units it keeps half the sign.
        const bounds = { long: [11, 150], short: [25, 90], call: [25, 110], refusal: [25, 130], unknown: [25, 125], error: [21, 131], warning: [21, 131] }
        const line = name => {
            const made = overTheUnit(heads[name], sign)
            const [from, to] = bounds[name]
            assert.ok(LONE_HALF.test(made.slice(from, to)), `${what}, ${name}: the sign stands over the code unit of the cut`)
            return made
        }
        fs.writeFileSync(path.join(dir, 'worker.masked.log'), ['short', 'long', 'call', 'refusal', 'unknown'].map(line).join('\n') + '\n')
        fs.writeFileSync(path.join(dir, 'app.masked.log'), ['error', 'warning'].map(line).join('\n') + '\n')
        const out = run('hour-stats.js', [dir])
        assert.ok(out.includes(`    ${heads.long.slice(11)}${sign}\n`), `${what}: the refresh line, 11 to 150\n${out}`)
        assert.ok(out.includes(`  after 10:00:00 ${heads.short.slice(25)}${sign} -> +0 ms ${heads.call.slice(25)}${sign}\n`), `${what}: the refresh in the line of the call after it, 25 to 90, and that call, 25 to 110\n${out}`)
        assert.ok(out.includes(`    10:00:00 ${heads.refusal.slice(25)}${sign}\n`), `${what}: the refusal, 25 to 130\n${out}`)
        assert.ok(out.includes(`  1 × ${'y'.repeat(99)}${sign}\n`), `${what}: the shape of the line of the worker the tool does not know\n${out}`)
        assert.ok(out.includes(`  1 × ERROR] [CHAT] ${'y'.repeat(95)}${sign}\n`), `${what}: the shape of the error\n${out}`)
        assert.ok(out.includes(`  1 × WARN] [CHAT] ${'y'.repeat(96)}${sign}\n`), `${what}: the shape of the warning\n${out}`)
        assert.ok(!out.includes('\uFFFD'), `${what}: no sign is cut in half`)
    }
})

test('window-look.js cuts by code points: a sign over the code unit of its shape, of a line show() prints and of the request line after a cancelled stream comes out whole', t => {
    const dir = scratch(t)
    const file = path.join(dir, 'look.txt')
    for (const [what, sign] of SIGNS) {
        // The shape of an app line: the timestamp gone, its numbers as N — the first 190 signs of what is left.
        const error = overTheUnit(`2026-11-28 10:00:02 [ERROR] [CHAT] ${'y'.repeat(189 - 'N:N:N [ERROR] [CHAT] '.length)}`, sign)
        assert.ok(LONE_HALF.test(error.replace(/^\S+\s+/, '').replace(/\d+/g, 'N').slice(0, 190)), `${what}: the sign stands over the code unit of the cut of the shape`)
        // A line mid_stream, shown with a width of 260.
        const mid = overTheUnit('2026-11-28 10:00:03 [WARN] [CHAT] mid_stream '.padEnd(259, 'y'), sign)
        // A stream cancelled without a head line, begun inside the window, and the request line that follows
        // it: its timestamp dropped, the first 80 signs of the rest.
        const request = 'request POST /egress -> 200 5ms '.padEnd(79, 'y')
        const after = overTheUnit(`2026-11-28T10:01:00.100Z ${request}`, sign)
        assert.ok(LONE_HALF.test(after.slice(25, 105)), `${what}: the sign stands over the code unit of the cut of the request line`)
        fs.writeFileSync(path.join(dir, 'worker.masked.log'), [
            '2026-11-28T10:00:00.000Z request POST /egress -> 200 5ms',
            '2026-11-28T10:01:00.000Z egress-stream /api/v2/chat/completions cancelled (100 ms)',
            after
        ].join('\n') + '\n')
        fs.writeFileSync(path.join(dir, 'app.masked.log'), `${error}\n${mid}\n`)
        run('window-look.js', [dir, file])
        const out = fs.readFileSync(file, 'utf8')
        assert.ok(out.includes(`  1x N:N:N [ERROR] [CHAT] ${'y'.repeat(189 - 'N:N:N [ERROR] [CHAT] '.length)}${sign}\n`), `${what}: the shape, 190 signs\n${out}`)
        assert.ok(out.includes(`  ${mid.slice(0, 259)}${sign}\n`), `${what}: the line show() prints, 260 signs\n${out}`)
        assert.ok(out.includes(`  10:01:00 | 100 | ${request}${sign}\n`), `${what}: the request line after the cancelled stream, 80 signs\n${out}`)
        assert.ok(!out.includes('\uFFFD'), `${what}: no sign is cut in half`)
    }
})
