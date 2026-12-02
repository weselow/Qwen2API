// apply-patch.js — string replacements whose anchors must occur exactly once, in every file they name;
// a rehearsal by default, written only with --apply, and all of it or none.
// usage: node tools/apply-patch.js <repo> <patch file> [--apply]
//
// Patch file (UTF-8, LF or CRLF — both read the same):
//   @@@FILE <path from the repo root>
//   @@@FIND
//   ...the text as the file has it now...
//   @@@REPLACE
//   ...what stands in its place...
//   @@@END
const fs = require('fs');
const path = require('path');

const [repo, patchFile, flag] = process.argv.slice(2);
if (!repo || !patchFile || (flag && flag !== '--apply')) {
  console.error('usage: node tools/apply-patch.js <repo> <patch file> [--apply]');
  process.exit(2);
}
const lines = fs.readFileSync(patchFile, 'utf8').replace(/\r\n/g, '\n').split('\n');
const hunks = [];
let hunk = null;
let field = null;
for (const line of lines) {
  if (line.startsWith('@@@FILE ')) {
    if (hunk) { console.error(`hunk for ${hunk.file} is not closed with @@@END`); process.exit(3); }
    hunk = { file: line.slice('@@@FILE '.length).trim(), find: [], replace: [] };
  } else if (line === '@@@FIND') {
    if (!hunk || field) { console.error('@@@FIND in the wrong place'); process.exit(3); }
    field = 'find';
  } else if (line === '@@@REPLACE') {
    if (!hunk || field !== 'find') { console.error('@@@REPLACE in the wrong place'); process.exit(3); }
    field = 'replace';
  } else if (line === '@@@END') {
    if (!hunk || field !== 'replace') { console.error('@@@END in the wrong place'); process.exit(3); }
    hunks.push(hunk);
    hunk = null;
    field = null;
  } else if (hunk && field) {
    hunk[field].push(line);
  } else if (line.trim() !== '') {
    console.error(`stray line outside a hunk: ${line.slice(0, 80)}`);
    process.exit(3);
  }
}
if (hunk) { console.error(`hunk for ${hunk.file} is not closed with @@@END`); process.exit(3); }
if (!hunks.length) { console.error('no hunks in the patch'); process.exit(3); }

// What every file is to hold after its hunks: read once, changed in memory, checked whole before anything is written.
const trees = new Map();
let bad = 0;
hunks.forEach((h, at) => {
  const find = h.find.join('\n');
  const replace = h.replace.join('\n');
  if (find === '' || find === replace) {
    console.error(`#${at + 1} ${h.file}: an empty FIND, or a REPLACE that changes nothing`);
    bad++;
    return;
  }
  if (!trees.has(h.file)) {
    const full = path.join(repo, h.file);
    if (!fs.existsSync(full)) { console.error(`#${at + 1} ${h.file}: no such file`); bad++; trees.set(h.file, null); return; }
    trees.set(h.file, fs.readFileSync(full, 'utf8'));
  }
  const text = trees.get(h.file);
  if (text === null) return;
  const count = text.split(find).length - 1;
  if (count !== 1) {
    console.error(`#${at + 1} ${h.file}: the anchor is found ${count} times, not once — ${JSON.stringify(find.slice(0, 90))}`);
    bad++;
    return;
  }
  trees.set(h.file, text.replace(find, () => replace));
  console.log(`#${at + 1} ${h.file}: anchor once (${find.length} -> ${replace.length} chars)`);
});

if (bad) { console.error(`REJECTED: ${bad} hunk(s) of ${hunks.length}; nothing written`); process.exit(1); }
for (const [file, text] of trees) {
  if (text.includes('\r')) { console.error(`${file}: a carriage return would be written`); process.exit(1); }
}
if (flag !== '--apply') { console.log(`REHEARSAL OK: ${hunks.length} hunk(s) in ${trees.size} file(s); nothing written without --apply`); process.exit(0); }
for (const [file, text] of trees) fs.writeFileSync(path.join(repo, file), text, 'utf8');
console.log(`APPLIED: ${hunks.length} hunk(s) in ${trees.size} file(s)`);
