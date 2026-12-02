// list.js — the open and in_progress issues of the tracker as a UTF-8 table file (the console
// prints bd's Cyrillic as mojibake). The busy ones are only in `--status in_progress`, so both
// listings are taken and merged by id. (Qwen2API-6jm; from the volatile bd-open.js.)
// usage: node tools/bd-records/list.js <repo> <out file>
const fs = require('node:fs');
const lib = require('./lib');

const usage = 'usage: node tools/bd-records/list.js <repo> <out file>';

const core = (repo, out, runBd = lib.bd) => {
  const issues = [];
  for (const status of ['open', 'in_progress']) {
    const r = runBd(['list', '--status', status, '--json'], repo);
    if (r.error || r.status !== 0) {
      console.error(`bd list --status ${status} exit ${r.status}: ${(r.stderr || (r.error && r.error.message) || '').slice(0, 300)}`);
      return 1;
    }
    let listed;
    try {
      listed = JSON.parse(r.stdout);
    } catch (e) {
      console.error(`bd list --status ${status}: not JSON — ${e.message}`);
      return 1;
    }
    for (const issue of Array.isArray(listed) ? listed : []) issues.push(issue);
  }
  const seen = new Set();
  const rows = [];
  for (const issue of issues) {
    if (seen.has(issue.id)) continue;
    seen.add(issue.id);
    rows.push(issue);
  }
  rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const lines = [`open + in_progress: ${rows.length}`, ''];
  for (const issue of rows) {
    lines.push(`- ${issue.id} | ${issue.status} | P${issue.priority} | ${issue.issue_type || issue.type || ''} | assignee: ${issue.assignee || '—'} | updated ${String(issue.updated_at || '').slice(0, 16)} | comments ${issue.comment_count ?? '?'}`);
    lines.push(`    ${String(issue.title).slice(0, 260)}`);
  }
  fs.writeFileSync(out, lines.join('\n'), 'utf8');
  console.log(`${rows.length} issue(s) -> ${out}`);
  return 0;
};

const main = () => {
  const [repo, out] = process.argv.slice(2);
  if (!repo || !out) { console.error(usage); process.exit(2); }
  process.exit(core(repo, out));
};

if (require.main === module) main();
module.exports = { core };
