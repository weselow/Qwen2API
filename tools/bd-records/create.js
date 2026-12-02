// create.js — creates a bd issue from a title file and a body file (no shell: each text is one
// argument) and prints its id. The body goes by --body-file — the path is passed as it is given,
// so give an absolute one. A draft token (@@WORD@@) stops the run. (Qwen2API-6jm; from the
// volatile bd-create.js of the sessions.)
// usage: node tools/bd-records/create.js <repo> <type> <priority> <title file> <body file> [--apply]
const lib = require('./lib');

const usage = 'usage: node tools/bd-records/create.js <repo> <type> <priority> <title file> <body file> [--apply]';

const core = (repo, type, priority, titleFile, bodyFile, flag, runBd = lib.bd) => {
  const title = lib.readText(titleFile, { trimEnd: true });
  const body = lib.readText(bodyFile, { trimEnd: true });
  if (lib.hasToken(title + body)) { console.log('a token is left — nothing done'); return 1; }
  console.log(`type ${type}, priority ${priority}; title ${title.length} chars; body ${body.length} chars`);
  if (flag !== '--apply') { console.log('rehearsal only'); return 0; }
  const r = runBd(['create', '--title', title, '--type', type, '--priority', priority, '--body-file', bodyFile, '--silent'], repo, 16 * 1024 * 1024);
  const out = (r.stdout || '') + (r.stderr || '');
  const id = /Qwen2API-[a-z0-9]+/.exec(out);
  console.log(`bd create exit ${r.status}: ${out.trim().split('\n').slice(-2).join(' | ').slice(0, 200)}`);
  if (r.status !== 0 || !id) return 1;
  console.log(`CREATED ${id[0]}`);
  return 0;
};

const main = () => {
  const [repo, type, priority, titleFile, bodyFile, flag] = process.argv.slice(2);
  if (!repo || !type || !priority || !titleFile || !bodyFile || (flag && flag !== '--apply')) {
    console.error(usage);
    process.exit(2);
  }
  process.exit(core(repo, type, priority, titleFile, bodyFile, flag));
};

if (require.main === module) main();
module.exports = { core };
