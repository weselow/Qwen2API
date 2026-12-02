// dump.js — writes what `bd show <id> --json --include-comments` returns as UTF-8 text, one file
// per issue, named <id>.md in the output directory. The console prints bd's Cyrillic as mojibake;
// a file read by the Read tool does not. (Qwen2API-6jm; from the volatile bd-dump.js.)
// usage: node tools/bd-records/dump.js <repo> <outdir> <id> [<id> ...]
const fs = require('node:fs');
const path = require('node:path');
const lib = require('./lib');

const usage = 'usage: node tools/bd-records/dump.js <repo> <outdir> <id>...';

const core = (repo, outdir, ids, runBd = lib.bd) => {
  fs.mkdirSync(outdir, { recursive: true });
  let failed = 0;
  for (const id of ids) {
    const r = runBd(['show', id, '--json', '--include-comments'], repo);
    if (r.error || r.status !== 0) {
      console.error(`${id}: bd exit ${r.status} ${r.error ? r.error.message : ''} ${r.stderr || ''}`.slice(0, 500));
      failed++;
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(r.stdout);
    } catch (e) {
      console.error(`${id}: not JSON — ${e.message}`);
      failed++;
      continue;
    }
    const issue = lib.one(parsed);
    if (!issue) {
      console.error(`${id}: empty array`);
      failed++;
      continue;
    }
    const fields = ['id', 'title', 'type', 'status', 'priority', 'assignee', 'owner', 'parent', 'created_at', 'updated_at'];
    const texts = ['description', 'design', 'notes', 'acceptance_criteria', 'close_reason'];
    const lines = [];
    for (const f of fields) if (issue[f] !== undefined && issue[f] !== null) lines.push(`${f}: ${Array.isArray(issue[f]) ? issue[f].join(', ') : issue[f]}`);
    lines.push('');
    for (const f of texts) {
      if (issue[f] === undefined || issue[f] === null || issue[f] === '') continue;
      lines.push(`===== ${f} (${String(issue[f]).length} chars) =====`);
      lines.push(String(issue[f]));
      lines.push('');
    }
    if (Array.isArray(issue.comments) && issue.comments.length) {
      lines.push(`===== comments (${issue.comments.length}) =====`);
      for (const c of issue.comments) {
        lines.push(`--- ${c.id || ''} ${c.author || ''} ${c.created_at || ''}`);
        lines.push(String(c.text || c.body || ''));
        lines.push('');
      }
    }
    lines.push('===== other keys =====');
    lines.push(Object.keys(issue).join(', '));
    const out = path.join(outdir, `${id}.md`);
    fs.writeFileSync(out, lines.join('\n'), 'utf8');
    console.log(`${id}: ${out} (${issue.title ? String(issue.title).length : 0} title chars, notes ${issue.notes ? String(issue.notes).length : 0}, comments ${Array.isArray(issue.comments) ? issue.comments.length : 0})`);
  }
  return failed ? 1 : 0;
};

const main = () => {
  const [repo, outdir, ...ids] = process.argv.slice(2);
  if (!repo || !outdir || !ids.length) { console.error(usage); process.exit(2); }
  process.exit(core(repo, outdir, ids));
};

if (require.main === module) main();
module.exports = { core };
