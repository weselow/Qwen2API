// mock-panel.js — the stand-in /api for a look at the built panel without the prod: serves the
// built dist of the panel (an SPA; an unknown path falls back to index.html) and answers what the
// route guard (public/src/routes/index.js) waits for: POST /verify → { status: 200, isAdmin: true };
// GET /api/getAllAccounts — five accounts; GET /api/accountStats — the statuses with the marks of
// the quota (two on one account, '*', a short one that lives 12 s from the first reading, to be
// seen going with the tick; a cooldown «failures» without marks; an active one; a mark whose time
// is up is not sent — the way the rotator's quotaCooldownsOf reads them); everything else under
// /api and /v1 → { success: true, data: null }. Listens on 127.0.0.1 only; answers no one else.
// (Qwen2API-8p5; from the volatile C:\temp\b0d-visual\mock.js of session b0d, as it stood.)
// usage: node tools/mock-panel.js <dist directory> [<port>] — the port defaults to 6870;
//        the key and the locale go to localStorage from a page of the same origin (/favicon.svg).
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const dist = path.resolve(process.argv[2])
const port = Number(process.argv[3] || 6870)
const t0 = Date.now()
const min = 60 * 1000
const mark = (model, inMs) => ({ model, cooldownEndsAt: t0 + inMs })

// The marks of an account, read like the rotator reads them: one whose time is up is not sent.
// The short one lives 12 s from the first reading of the panel — to be seen going with the tick.
let firstPoll = null
const SHORT_MS = 12 * 1000
const accounts = [
  { email: 'two-marks@example.com', marks: () => [{ model: 'qwen3.8-plus', cooldownEndsAt: firstPoll + SHORT_MS }, mark('qwen3.8-max', 2 * 60 * min)] },
  { email: 'all-models@example.com', marks: () => [mark('*', 30 * min)] },
  { email: 'short-mark@example.com', marks: () => (firstPoll === null ? [] : [{ model: 'qwen3.8-plus', cooldownEndsAt: firstPoll + 10 * min }]) },
  { email: 'failures@example.com', failuresIn: 3 * min, marks: () => [] },
  { email: 'active@example.com', marks: () => [] }
]

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' }

const json = (res, body) => {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/verify') return json(res, { status: 200, isAdmin: true })
  if (url.pathname === '/api/getAllAccounts') {
    return json(res, {
      total: accounts.length,
      data: accounts.map((a, i) => ({ email: a.email, password: 'pass' + i, token: 'tok' + i, expires: Math.floor((t0 + 30 * 24 * 60 * min) / 1000), proxy: '' }))
    })
  }
  if (url.pathname === '/api/accountStats') {
    const now = Date.now()
    if (firstPoll === null) firstPoll = now
    return json(res, {
      cliQuotaLimit: 200,
      accounts: accounts.map((a, i) => {
        const marks = a.marks().filter(m => m.cooldownEndsAt > now)
        const failuresEnd = a.failuresIn ? t0 + a.failuresIn : null
        const cooldownEndsAt = marks.length ? Math.max(...marks.map(m => m.cooldownEndsAt)) : (failuresEnd > now ? failuresEnd : null)
        return {
          email: a.email,
          lastUsed: null,
          stats: { chat: { input: 1200 * (i + 1), output: 3400 * (i + 1) }, cli: { calls: 12 * i, input: 3000 * i, output: 900 * i } },
          cliRequestNumber: 12 * i,
          status: {
            kind: cooldownEndsAt ? 'cooldown' : 'active',
            cooldownReason: cooldownEndsAt ? (marks.length ? 'quota' : 'failures') : null,
            cli: 'available',
            cooldownEndsAt,
            lastErrorAt: null,
            lastErrorCode: null,
            quotaCooldowns: marks
          }
        }
      })
    })
  }
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1')) {
    return json(res, { success: true, data: null })
  }
  let file = path.join(dist, decodeURIComponent(url.pathname))
  if (!file.startsWith(dist)) { res.writeHead(403); return res.end() }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html')
  res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' })
  fs.createReadStream(file).pipe(res)
}).listen(port, '127.0.0.1', () => console.log(`mock panel on http://127.0.0.1:${port}/ (started ${new Date(t0).toISOString()})`))
