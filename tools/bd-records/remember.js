// remember.js — writes (or rewrites) a bd memory from a file — no shell: the text is one
// argument — and reads it back. A draft token (@@WORD@@) stops the run. (Qwen2API-6jm; from the
// volatile bd-remember.js; the memory exists when the key holds a string in the JSON of
// `bd memories <key> --json`, not when the output merely holds quotes.)
// usage: node tools/bd-records/remember.js <repo> <key> <text file> [--apply|--show-old]
const lib = require('./lib');

const usage = 'usage: node tools/bd-records/remember.js <repo> <key> <text file> [--apply|--show-old]';

// The value of the memory as the JSON of `bd memories` holds it: an object keyed by the name
// (bd 1.3.4), or a list of entries (an older shape), read back either way.
const memoryValue = (parsed, key) =>
  Array.isArray(parsed)
    ? parsed.map(item => item && (item.text || item.content || item.memory || '')).join('\n')
    : parsed && typeof parsed === 'object' ? parsed[key] : undefined;

const core = (repo, key, file, flag, runBd = lib.bd) => {
  const text = lib.readText(file, { trimEnd: true });
  if (lib.hasToken(text)) { console.log('a token is left — nothing done'); return 1; }
  const before = runBd(['memories', key, '--json'], repo);
  let existed;
  let oldOutput = '';
  try {
    oldOutput = before.stdout || '';
    const parsed = JSON.parse(oldOutput);
    const value = memoryValue(parsed, key);
    existed = typeof value === 'string' && value !== '';
  } catch { existed = false }
  console.log(`${key}: ${existed ? 'EXISTS' : 'new'}; the text ${text.length} chars`);
  if (existed && flag === '--show-old') { console.log('--- the old text:'); console.log(oldOutput.slice(0, 3000)) }
  if (flag !== '--apply') { console.log('rehearsal only'); return 0 }
  const written = runBd(['remember', text, '--key', key], repo);
  console.log(`bd remember exit ${written.status}: ${(written.stdout + written.stderr).trim().split('\n').slice(-1)[0].slice(0, 160)}`);
  if (written.status !== 0) return 1;
  const after = runBd(['memories', key, '--json'], repo);
  let kept;
  try {
    const value = memoryValue(JSON.parse(after.stdout), key);
    kept = typeof value === 'string' && value.replace(/\n+$/, '') === text;
  } catch { kept = false }
  console.log(`read back: exit ${after.status}; the text ${kept ? 'AS WANTED' : 'DIFFERS'}; ${after.stdout.length} chars of JSON`);
  if (!kept) return 2;
  return 0;
};

const main = () => {
  const [repo, key, file, flag] = process.argv.slice(2);
  if (!repo || !key || !file || (flag && flag !== '--apply' && flag !== '--show-old')) { console.error(usage); process.exit(2); }
  process.exit(core(repo, key, file, flag));
};

if (require.main === module) main();
module.exports = { core, memoryValue };
