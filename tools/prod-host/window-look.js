'use strict';
// Repository tool since 02.12.2026 (Qwen2API-jva): taken from a volatile directory of the development
// machine — the look reader the rollout session of 01.12.2026 wrote for its window — as it stood that
// day; sha256 of that file:
// 75151f2c0ba5428a05029ecfbe7351681d1a29ca051b538c671755e7e94852bb. It runs on the development
// machine: what the logs of one window say, from the masked copies of both containers that
// fetch-logs.sh keeps. Reads only.
// Since Qwen2API-1g4 (2026-12-03): the cuts of a line of text — the shapes, the lines show() prints,
// the request line after a cancelled stream — are by code points: an emoji is one sign, not two code
// units, as `slice` counts. What is cut, and how many signs are kept, is as it was. Since
// Qwen2API-r0b the slice of the whole-retry lines, which show() never printed, is out; what the tool
// prints is as it was.
//
// node window-look.js <dir with worker.masked.log and app.masked.log> <out file> — read-only.
// What the logs of one window say — by hours: the calls, the heads and ends of streams, the token
// refreshes, the failures of the road, the sign-ins; the tails «— proxy <letter>» of the worker's
// lines by shape and by letter; the steps of a sign-in by time; the cancelled streams with a head
// line of the same start and without one; the app's lines of the batches; the shapes of the
// ERROR/WARN lines — and whether the service works. Addresses in the copies are masked by
// fetch-logs.sh; nothing here goes anywhere: it reads two local files. What changed at the transfer,
// besides this header: a usage guard stands where its neighbours' one stands, and the dead `has` of
// the volatile copy is out.
const fs = require('fs');
const [dir, out] = process.argv.slice(2);
if (!dir || !out) { console.error('usage: node window-look.js <dir with worker.masked.log and app.masked.log> <out file>'); process.exit(2); }
const read = name => { try { return fs.readFileSync(dir + '/' + name, 'utf8').split('\n').filter(Boolean); } catch (e) { return []; } };
const worker = read('worker.masked.log');
const app = read('app.masked.log');
const hms = line => { const m = /^\d{4}-\d{2}-\d{2}[T ](\d{2}:\d{2}:\d{2})/.exec(line); return m ? m[1] : null; };
// The hour «HH» of a timestamp the regex above has read — ASCII by construction — stays by code units.
const hour = line => { const t = hms(line); return t ? t.slice(0, 2) : null; };
const lines = [];
const say = s => lines.push(s);
// A cut of a text by code points, as `slice` reads it — the definition ctx.js, count.js and
// hour-stats.js carry too (Qwen2API-1g4): a sign above U+FFFF is one sign, not two code units.
const cut = (text, from, to) => Array.from(text).slice(from, to).join('');
const shape = l => cut(l.replace(/^\S+\s+/, '').replace(/[A-Za-z0-9._%+-]{1,3}\*\*\*@[A-Za-z0-9.-]+/g, '<account>').replace(/[0-9a-f]{16,}/g, '<hex>').replace(/\d+/g, 'N'), 0, 190);
function heads(name, rows, top) {
  const h = {};
  for (const l of rows) { const s = shape(l); h[s] = (h[s] || 0) + 1; }
  say('--- ' + name + ': ' + rows.length + ' lines, ' + Object.keys(h).length + ' shapes');
  for (const s of Object.keys(h).sort((a, b) => h[b] - h[a]).slice(0, top || 40)) say('  ' + h[s] + 'x ' + s);
}
function show(name, rows, tail, width) {
  say('--- ' + name + ': ' + rows.length + (rows.length ? ' (first ' + hms(rows[0]) + ', last ' + hms(rows[rows.length - 1]) + ')' : ''));
  if (tail === 0) return;
  for (const l of rows.slice(-tail)) say('  ' + cut(l, 0, width || 300));
}
say('window: worker ' + hms(worker[0]) + ' .. ' + hms(worker[worker.length - 1]) + ' (' + worker.length + ' lines) | app ' + hms(app[0]) + ' .. ' + hms(app[app.length - 1]) + ' (' + app.length + ' lines)');
show('app start flags', app.filter(l => /^\s+(dataSaveMode|chatCreationTransport|completionsTransport):/.test(l)), 6, 200);
show('worker start', worker.filter(l => /signin-worker listening|browser: headless/.test(l)), 4, 200);
show('pages opened (resident-open ok): the counts of pages named', worker.filter(l => /resident-open ok/.test(l)).map(l => (/\((\d+\/\d+) pages/.exec(l) || [])[1]).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i), 30, 200);
show('resident-close', worker.filter(l => /resident-close/.test(l)), 12, 220);

// --- per hour
const W = {
  'chats/new 200': worker.filter(l => /chats\/new -> 200/.test(l)),
  'chats/new refused': worker.filter(l => /chats\/new -> 200 .* (code |refused)/.test(l)),
  'head 200': worker.filter(l => /egress-stream .* -> 200/.test(l)),
  'head 5xx': worker.filter(l => /egress-stream .* -> 50/.test(l)),
  'ended': worker.filter(l => /egress-stream .* end \(/.test(l)),
  'cancelled': worker.filter(l => /egress-stream .* cancelled/.test(l)),
  'failed': worker.filter(l => /egress-stream .* egress_failed|egress-stream .* page_closed|egress-stream .* browser_error|egress-stream .* egress_timeout/.test(l)),
  'token ok': worker.filter(l => /token-refresh ok/.test(l)),
  'token failed': worker.filter(l => /token-refresh failed/.test(l)),
  'road failures': worker.filter(l => /egress_failed|network_error|net::ERR_|open_failed|browser_error/.test(l)),
  'session acquired': worker.filter(l => /session acquired/.test(l)),
  'signin-step': worker.filter(l => /signin-step /.test(l)),
};
const A = {
  'usage lines': app.filter(l => /usage source=/.test(l)),
  'whole retry begun': app.filter(l => /整体重试 \(原因:/.test(l)),
  'whole retry delivered': app.filter(l => /整体重试成功 \(原因:/.test(l)),
  'daily notice': app.filter(l => /daily_limit_notice/.test(l)),
  'exhausted (429 way)': app.filter(l => /的额度在所有可用账户上已用尽/.test(l)),
  'ERROR lines': app.filter(l => /\[ERROR\]/.test(l)),
  'WARN lines': app.filter(l => /\[WARN\]/.test(l)),
};
const hours = new Set();
for (const rows of Object.values(W).concat(Object.values(A))) for (const l of rows) { const h = hour(l); if (h) hours.add(h); }
say('=== per hour, UTC: ' + ['hour'].concat(Object.keys(W), Object.keys(A)).join(' | '));
for (const h of [...hours].sort()) {
  const c = rows => rows.filter(l => hour(l) === h).length;
  say([h].concat(Object.values(W).map(c), Object.values(A).map(c)).join(' | '));
}
// The totals line: names of its own and counts — ASCII by construction — stays by code units.
say('=== totals: ' + Object.keys(W).concat(Object.keys(A)).map((k, i) => k + ' ' + (Object.values(W).concat(Object.values(A))[i].length)).join(' | ').slice(0, 900));

// --- byl: the tails of the worker's lines
const tails = worker.filter(l => / — proxy /.test(l));
heads('WORKER lines with a tail "— proxy …" (by shape)', tails, 30);
const byLetter = {};
for (const l of tails) { const m = / — proxy (\S+?)[,\s]/.exec(l) || / — proxy (\S+)$/.exec(l); const k = (m ? m[1] : '?') + (/token-refresh ok/.test(l) ? ' (token ok)' : /failed|error/.test(l) ? ' (a failure)' : ' (other)'); byLetter[k] = (byLetter[k] || 0) + 1; }
say('--- tails by proxy letter: ' + JSON.stringify(byLetter));
heads('WORKER failures on the road (by shape)', worker.filter(l => /egress_failed|network_error|net::ERR_|open_failed|browser_error/.test(l)), 20);
show('WORKER lines with the browser word net::ERR_', worker.filter(l => /net::ERR_/.test(l)), 20, 320);
show('WORKER signin-step lines', worker.filter(l => /signin-step /.test(l)), 60, 160);
const steps = {};
for (const l of worker.filter(l => /signin-step /.test(l))) { const m = /signin-step (.+?) \((\d+) ms\)/.exec(l); if (!m) continue; const s = steps[m[1]] = steps[m[1]] || { n: 0, ms: [] }; s.n++; s.ms.push(Number(m[2])); }
say('--- sign-in steps: name | count | ms min / median / max');
for (const k of Object.keys(steps)) { const a = steps[k].ms.sort((x, y) => x - y); say('  ' + k + ' | ' + steps[k].n + ' | ' + a[0] + ' / ' + a[Math.floor(a.length / 2)] + ' / ' + a[a.length - 1]); }

// --- 3bo: cancelled streams with and without a head line before them
const streams = worker.filter(l => /egress-stream/.test(l));
// A stream's lines share one start: the time of a line less the milliseconds it names. A cancelled line whose
// start matches no head line (`-> <status>`) is a stream cancelled before any head was written.
const stamp = line => { const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})Z/.exec(line); return m ? Date.parse(m[1] + 'Z') : NaN; };
const ms = line => { const m = /\((\d+) ms/.exec(line); return m ? Number(m[1]) : NaN; };
const headsAt = worker.filter(l => /egress-stream .* -> \d{3} \(/.test(l)).map(l => stamp(l) - ms(l));
const windowStart = stamp(worker[0]);
const without = [];
let withHead = 0;
for (const l of worker.filter(l => /egress-stream .* cancelled \(/.test(l))) {
  const start = stamp(l) - ms(l);
  if (headsAt.some(h => Math.abs(h - start) <= 20)) withHead++; else without.push({ l, start, ms: ms(l) });
}
const inWindow = without.filter(x => x.start >= windowStart + 1000);
say('=== cancelled streams: with a head line of the same start ' + withHead + ' | without one ' + without.length + ' (of them begun inside the window: ' + inWindow.length + ')');
say('--- the cancelled lines without a head: begun inside the window, time | stream lasted ms | the request line that follows');
for (const x of inWindow.slice(-40)) { const i = worker.indexOf(x.l); say('  ' + hms(x.l) + ' | ' + x.ms + ' | ' + cut((worker[i + 1] || '').replace(/^\S+ /, ''), 0, 80)); }
say('--- the cancelled lines without a head: ms min / median / max ' + (() => { const a = without.map(x => x.ms).sort((p, q) => p - q); return a.length ? a[0] + ' / ' + a[Math.floor(a.length / 2)] + ' / ' + a[a.length - 1] : '-'; })());
show('WORKER egress-stream lines that are neither 200-head, end nor cancelled', streams.filter(l => !/ -> 200| end \(| cancelled/.test(l)), 10, 260);
show('WORKER request POST /egress answers that are not 200', worker.filter(l => /request POST \/egress -> (?!200)/.test(l)), 10, 240);

// --- the app: the lines of the batches and the rest
// The count and the times of these lines alone: the tail is 0, and show() returns before its rows,
// so the rows are not cut. (Until Qwen2API-r0b they were cut to 60 by code units here, and never printed.)
show('APP whole retries by reason (shapes)', app.filter(l => /整体重试(成功|不需要)? \(原因:/.test(l)), 0, 60);
const reasons = {};
for (const l of app.filter(l => /整体重试(成功|不需要)? \(原因:/.test(l))) { const m = /整体重试(成功|不需要)? \(原因: ([a-z_]+)/.exec(l); const k = (m ? m[2] : '?') + (m && m[1] ? ' (' + m[1] + ')' : ''); reasons[k] = (reasons[k] || 0) + 1; }
say('--- whole retries by reason: ' + JSON.stringify(reasons));
show('APP chats/new road: chats/new через signin-worker не прошёл', app.filter(l => /chats\/new через signin-worker не прошёл/.test(l)), 10, 260);
show('APP switch nowhere (three lines)', app.filter(l => /没有未排除且可用的账户|所有账户令牌都不可用|无法获取有效的访问令牌/.test(l)), 9, 200);
show('APP mid_stream lines', app.filter(l => /mid_stream/.test(l)), 10, 260);
show('APP deliver_error lines', app.filter(l => /deliver_error/.test(l)), 10, 260);
show('APP lines naming insufficient_quota or a 429', app.filter(l => /insufficient_quota|[^0-9]429[^0-9]/.test(l)), 10, 260);
show('APP lines of a pinned request (accountPinned, 上传账户, upload account)', app.filter(l => /accountPinned|upload_account|上传账户/.test(l)), 10, 240);
show('APP lines with the worker message (completions через signin-worker не прошёл, POST /renew, signin error)', app.filter(l => /signin-worker не прошёл|Signin worker|signin_upstream_error|signin_transport_error/.test(l)), 10, 320);
show('APP session refused (mark, retry)', app.filter(l => /会话连续|原因: session_refused/.test(l)), 10, 240);
show('APP v2 会话续期 / 恢复', app.filter(l => /会话已续期|会话恢复完成|会话续期失败/.test(l)), 6, 200);
heads('APP ERROR line heads (numbers as N)', app.filter(l => /\[ERROR\]/.test(l)), 30);
heads('APP WARN line heads other than the known (numbers as N)', app.filter(l => /\[WARN\]/.test(l) && !/会话连续|整体重试|daily_limit_notice|额度已耗尽|没有未排除且可用的账户|Dropped upstream|Model "|The account was removed/.test(l)), 30);
heads('WORKER lines with a failure word other than those above (numbers as N)', worker.filter(l => /failed|error|ERROR|refused|-> 50/.test(l) && !/token-refresh|chats\/new -> 200|egress-stream/.test(l)), 20);
fs.writeFileSync(out, lines.join('\n') + '\n');
console.log('written ' + out + ' (' + lines.length + ' lines)');
