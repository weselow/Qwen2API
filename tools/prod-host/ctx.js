// Repository tool since 28.11.2026 (Qwen2API-skb, item 8): taken from a volatile directory of the
// development machine as it stood that day; sha256 of that file:
// 991b0e8d0652f041ec013d4c644b538ae67db00e62536c2ea5e167032613749c. It runs on the development
// machine: the matches of a regular expression with the context around them, by characters,
// masked. Reads only.
// Changed in the repository after a reading review (Qwen2API-skb): the line is masked before it
// is searched, so a match that cuts an address shows its masked pieces and never the address; an
// address whose local part has one or two characters is masked too; and so is the value of a
// URL's key=, sign=, token= or access_token=.
// Since Qwen2API-1g4 (2026-12-03) the context is cut by code points, as «по символам» has said all
// along: `slice` counted code units, and a sign above U+FFFF — an emoji; the app's logger puts one
// in every third line of its log — is two of them. With 30 characters before the match, a search
// for a model name cut the logger's emoji in half in 213 of its 279 matches on a saved window.

// node ctx.js <file> <regex source> [before=60] [after=140] [max=12]
// Печать совпадений с контекстом (по символам, не по байтам). Ничего никуда не отправляет; адреса и JWT маскируются.
const fs = require('fs');
const [file, src, B, A, MAX] = process.argv.slice(2);
if (!file || !src) { console.error('usage: node ctx.js <file> <regex> [before] [after] [max]'); process.exit(2); }
const re = new RegExp(src, 'g');
const b = +(B || 60), a = +(A || 140), max = +(MAX || 12);
const text = new TextDecoder('utf-8', { fatal: false }).decode(fs.readFileSync(file)).replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '').replace(/\r\n/g, '\n');
const mask = s => s.replace(/eyJ[A-Za-z0-9_.-]+/g, '<jwt>').replace(/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '$1***@$2').replace(/([?&](?:key|sign|token|access_token)=)[^&\s"']+/gi, '$1<redacted>');
// A cut of a text by code points, as `slice` reads it — the definition hour-stats.js, count.js and
// window-look.js carry too (Qwen2API-1g4): a sign above U+FFFF is one sign, not two code units.
const cut = (text, from, to) => Array.from(text).slice(from, to).join('');
const lines = text.split('\n').map(mask);
let n = 0;
lines.forEach((l, i) => {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(l)) && n < max) {
    // Where the match begins and ends among the signs of the line. The match itself is printed as
    // the regular expression found it: a half of a sign is its own doing, not the cut's.
    const at = Array.from(l.slice(0, m.index)).length, end = at + Array.from(m[0]).length;
    console.log((i + 1) + ': ' + cut(l, Math.max(0, at - b), at) + '⟦' + m[0] + '⟧' + cut(l, end, end + a));
    n++;
    if (m[0].length === 0) re.lastIndex++;
  }
});
console.log('[' + file + ': ' + n + (n >= max ? '+' : '') + ' matches]');
