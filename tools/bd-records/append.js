// append.js — appends one note to a bd issue from a file whose first line starts with
// `DATE, TIME UTC — ` (replaced by the UTC clock), without a shell, and reads the field back:
// an empty field takes the note as it is, a filled one is joined by a newline. The placeholder
// must not survive in the text a second time; a field read back other than expected keeps both
// copies by the note file and fails the run. (Qwen2API-6jm; from the volatile bd-append.js
// and bd-note.js of the sessions.)
// usage: node tools/bd-records/append.js <repo> <id> <note file> [--apply]
const fs = require('node:fs');
const lib = require('./lib');

const PLACEHOLDER = 'DATE, TIME UTC — ';
const usage = 'usage: node tools/bd-records/append.js <repo> <id> <note file> [--apply]';

const core = (repo, id, file, flag, runBd = lib.bd) => {
  const show = () => {
    const r = runBd(['show', id, '--json'], repo);
    if (r.status !== 0) { console.log(`bd show ${id} exit ${r.status}: ${r.stderr}`); return null; }
    return lib.one(JSON.parse(r.stdout));
  };
  const raw = lib.readText(file);
  if (!raw.startsWith(PLACEHOLDER)) { console.log('no placeholder at the start — nothing done'); return 1; }
  const text = (lib.utcStamp() + raw.slice(PLACEHOLDER.length)).replace(/\n+$/, '');
  if (text.split(PLACEHOLDER).length > 1) { console.log('the placeholder is in the text a second time — nothing done'); return 1; }
  const before = show();
  if (!before) return 3;
  const old = before.notes || '';
  const expected = lib.expectedNotes(old, text);
  console.log(`${id}: status ${before.status}; old notes ${old.length}; the note ${text.length}; expected ${expected.length}${flag === '--apply' ? '' : ' (rehearsal)'}`);
  if (flag !== '--apply') return 0;
  const written = runBd(['update', id, '--append-notes', text], repo);
  if (written.status !== 0) { console.log(`bd update exit ${written.status}: ${(written.stdout + written.stderr).slice(-300)}`); return 1; }
  const after = show();
  if (!after) return 3;
  const ok = (after.notes || '') === expected;
  console.log(`${id}: read back ${(after.notes || '').length} chars; ${ok ? 'AS WANTED' : 'DIFFERS'}; status ${after.status}`);
  if (!ok) {
    fs.writeFileSync(`${file}.bd-before.json`, JSON.stringify(before, null, 1));
    fs.writeFileSync(`${file}.bd-after.json`, JSON.stringify(after, null, 1));
    console.log('the field differs: both copies kept by the note file');
    return 2;
  }
  return 0;
};

const main = () => {
  const [repo, id, file, flag] = process.argv.slice(2);
  if (!repo || !id || !file || (flag && flag !== '--apply')) { console.error(usage); process.exit(2); }
  process.exit(core(repo, id, file, flag));
};

if (require.main === module) main();
module.exports = { core, PLACEHOLDER };
