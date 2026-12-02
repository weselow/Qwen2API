// lib.js — what the scripts of the bd records share: bd spawned without a shell (a text is one
// argument), the JSON of `--json` read as one issue or the first of an array, texts read as UTF-8
// with CRLF read as LF, the trailing newlines dropped where bd keeps none, the UTC stamp of the
// notes. (Qwen2API-6jm; gathered from the volatile scripts of the sessions.)
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

// bd is spawned without a shell: every argument, a note or a reason among them, is one argument
// whatever newlines it holds. BD_CMD points the scripts at another bd (the tests point it at
// nothing at all, so a run that reaches for bd by mistake fails loudly instead of writing).
const bd = (args, cwd, maxBuffer = 256 * 1024 * 1024) =>
  spawnSync(process.env.BD_CMD || 'bd', args, { cwd, encoding: 'utf8', maxBuffer });

// `bd show --json` returns one issue, or an array whose first element is the issue.
const one = raw => (Array.isArray(raw) ? raw[0] : raw);

// A text file: UTF-8, CRLF read as LF. With trimEnd the trailing newlines are dropped, where bd
// keeps none (a note appended, a close reason).
const readText = (file, { trimEnd = false } = {}) => {
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return trimEnd ? text.replace(/\n+$/, '') : text;
};

// A placeholder token of the drafts (@@MERGE@@ and the like) that must not reach bd.
const hasToken = text => /@@[A-Z]+@@/.test(text);

// The stamp of the notes, by the UTC clock: `02.12.2026, 14:05 UTC — `.
const utcStamp = (d = new Date()) => {
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC — `;
};

// bd joins the notes of a field with one newline whatever the field ends with, and keeps no
// leading newline in a field that was empty: the expectation is built per case, and the field is
// read back against it.
const expectedNotes = (oldNotes, text) => (oldNotes ? `${oldNotes}\n${text}` : text);

module.exports = { bd, one, readText, hasToken, utcStamp, expectedNotes };
