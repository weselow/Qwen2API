// fill.js — puts values in place of the draft tokens of a text file: @@MERGE@@, @@CI@@ and the
// like. Every named token must stand in the text exactly once — one that is not there, or is
// there twice, refuses the run; so does a token of the @@WORD@@ form left after the
// substitutions. In every refusal nothing is written. UTF-8 in and out, CRLF read as LF.
// (Qwen2API-a7p; from the volatile fill.js of the sessions, which replaced @@MERGE@@ and @@CI@@
// wherever they stood and let a file that held none of them through.)
// usage: node tools/fill.js <in file> <out file> <WORD>=<value> [<WORD>=<value> ...]
const fs = require('node:fs');

// The core: reads `from`, substitutes every [name, value] of `pairs` for its @@name@@, checks
// what is left, writes `to`. The reading, the writing and the telling are injectable (io.read,
// io.write, io.log, io.error) the way the bd of tools/bd-records is; the code returned is the
// exit of the command line.
const fill = (from, to, pairs, io = {}) => {
  const read = io.read || (file => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));
  const write = io.write || ((file, text) => fs.writeFileSync(file, text, 'utf8'));
  const log = io.log || console.log;
  const error = io.error || console.error;
  let text = read(from);
  for (const [name, value] of pairs) {
    const needle = `@@${name}@@`;
    const count = text.split(needle).length - 1;
    if (count === 0) { error(`${from}: the token ${needle} is not in the text — nothing written`); return 1; }
    if (count > 1) { error(`${from}: the token ${needle} is found ${count} times — nothing written`); return 1; }
    // The function form: a value with $&, $1 or $$ in it lands as it is written.
    text = text.replace(needle, () => value);
  }
  const left = /@@[A-Z]+@@/.exec(text);
  if (left) { error(`${from}: a token is left: ${left[0]}`); return 1; }
  write(to, text);
  log(`${to}: ${text.length} chars, ${pairs.map(([name, value]) => `${name} ${value}`).join(', ')}`);
  return 0;
};

const usage = 'usage: node tools/fill.js <in file> <out file> <WORD>=<value> [<WORD>=<value> ...]';

const main = () => {
  const [from, to, ...rest] = process.argv.slice(2);
  // A WORD=value pair, WORD of the letters the @@WORD@@ form holds. Anything else — a flag
  // among them, of which the fill knows none — is refused with the usage.
  const bad = !from || !to || !rest.length || rest.some(arg => !/^[A-Z]+=/.test(arg));
  if (bad) { console.error(usage); process.exit(2); }
  const pairs = rest.map(arg => {
    const at = arg.indexOf('=');
    return [arg.slice(0, at), arg.slice(at + 1)];
  });
  process.exit(fill(from, to, pairs));
};

if (require.main === module) main();
module.exports = { fill };
