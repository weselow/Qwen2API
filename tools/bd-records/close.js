// close.js — closes a bd issue with a reason read from a file — one argument, no shell — and
// reads the issue back: the reason must stand in close_reason as written. A draft token
// (@@WORD@@) stops the run; an issue already closed is left alone. (Qwen2API-6jm; from the
// volatile bd-close.js of the sessions.)
// usage: node tools/bd-records/close.js <repo> <id> <reason file> [--apply]
const lib = require('./lib');

const usage = 'usage: node tools/bd-records/close.js <repo> <id> <reason file> [--apply]';

const core = (repo, id, file, flag, runBd = lib.bd) => {
  const show = () => {
    const r = runBd(['show', id, '--json'], repo);
    if (r.status !== 0) { console.log(`bd show exit ${r.status}: ${r.stderr}`); return null; }
    return lib.one(JSON.parse(r.stdout));
  };
  const reason = lib.readText(file, { trimEnd: true });
  if (lib.hasToken(reason)) { console.log(`${file}: a token is left — nothing done`); return 1; }
  const before = show();
  if (!before) return 3;
  console.log(`${id}: status ${before.status}; the reason ${reason.length} chars`);
  if (before.status === 'closed') { console.log('already closed — nothing done'); return 0; }
  if (flag !== '--apply') { console.log('rehearsal only'); return 0; }
  const closed = runBd(['close', id, '--reason', reason], repo);
  console.log(`bd close exit ${closed.status}: ${(closed.stdout + closed.stderr).trim().split('\n').pop().slice(0, 160)}`);
  const after = show();
  if (!after) return 3;
  const kept = String(after.close_reason || '').trim() === reason;
  console.log(`read back: status ${after.status}; reason ${String(after.close_reason || '').length} chars; ${kept ? 'AS WANTED' : 'DIFFERS'}`);
  if (after.status !== 'closed' || !kept) return 2;
  return 0;
};

const main = () => {
  const [repo, id, file, flag] = process.argv.slice(2);
  if (!repo || !id || !file || (flag && flag !== '--apply')) { console.error(usage); process.exit(2); }
  process.exit(core(repo, id, file, flag));
};

if (require.main === module) main();
module.exports = { core };
