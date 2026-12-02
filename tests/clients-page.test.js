// The page of the clients of every API key (Qwen2API-34s, 2026-12-02), read as text, as the tests of the
// dashboard are: its own route /clients, for the administrator alone; a button of the dashboard; a card per
// key with the addresses of its clients, read from /api/keyClients; asked again every 30 seconds while the
// page is open, and no longer after; the strings in the three locales.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

const read = (...parts) => fs.readFileSync(require.resolve(`../${parts.join('/')}`), 'utf8')
const page = read('public', 'src', 'views', 'clients.vue')
const routes = read('public', 'src', 'routes', 'index.js')
const dashboard = read('public', 'src', 'views', 'dashboard.vue')
const locales = Object.fromEntries(['ru', 'zh', 'en'].map(lang => [
    lang, JSON.parse(read('public', 'src', 'locales', `${lang}.json`))
]))
const at = (messages, path) => path.split('.').reduce((node, name) => (node == null ? undefined : node[name]), messages)

test('/clients is a route of its own view, and the administrator alone goes there', () => {
    assert.match(routes, /path: '\/clients',\s+component: \(\) => import\('\.\.\/views\/clients\.vue'\)/)
    // The guard of the router sends a regular key away from the pages of the administrator.
    assert.match(routes, /if \(\(to\.path === '\/' \|\| to\.path === '\/settings' \|\| to\.path === '\/statistics' \|\| to\.path === '\/clients'\) && !isAdmin\)/)
})

test('the dashboard has a button to it', () => {
    assert.match(dashboard, /<router-link to="\/clients"\s+class="action-button[^"]*">\s+\{\{ t\('dash\.clients'\) \}\}\s+<\/router-link>/)
    for (const lang of Object.keys(locales)) assert.ok(at(locales[lang], 'dash.clients'), `${lang}: dash.clients`)
})

test('the page reads /api/keyClients with the key of the panel', () => {
    assert.match(page, /axios\.get\('\/api\/keyClients', \{ headers: getAuthHeaders\(\) \}\)/)
    assert.match(page, /'Authorization': localStorage\.getItem\('apiKey'\) \|\| ''/)
    // The form of the answer is taken as it is: anything else is no keys and no clients.
    assert.match(page, /keys: Array\.isArray\(payload\.keys\) \? payload\.keys : \[\],\s+rejected: \{ clients: clientsOf\(payload\.rejected\) \}/)
})

test('a card per key — the administrator’s, a regular one’s — and the rejected apart, the last', () => {
    assert.match(page, /admin: 'clients\.kindAdmin',\s+regular: 'clients\.kindRegular',\s+rejected: 'clients\.kindRejected'/)
    assert.match(page, /\{\{ t\(KIND_LABELS\[card\.kind\]\) \}\}/)
    assert.match(page, /kind: entry\.isAdmin \? 'admin' : 'regular'/)
    assert.match(page, /\.\.\.data\.value\.keys\.map\(entry => \(\{[\s\S]*?\}\)\),\s+\{ key: '', kind: 'rejected', clients: clientsOf\(data\.value\.rejected\) \}\s+\]\)/)
    // The key of a card is shown, whole wherever it breaks; the rejected card has none to show.
    assert.match(page, /<code v-if="card\.key" class="[^"]*break-all">\{\{ card\.key \}\}<\/code>/)
    assert.match(page, /v-if="card\.kind === 'rejected'"\s+class="[^"]*">\{\{ t\('clients\.rejectedHint'\) \}\}/)
    // Addresses and requests are counted over the clients of the card.
    assert.match(page, /t\('clients\.addresses', \{ n: card\.clients\.length \}\)/)
    assert.match(page, /t\('clients\.requests', \{ n: requestsOf\(card\.clients\) \}\)/)
    assert.match(page, /v-if="card\.clients\.length === 0"[\s\S]*?\{\{ t\('clients\.noClients'\) \}\}/)
})

test('the table of a card: the address, the requests, the first time and the last one', () => {
    for (const column of ['colIp', 'colRequests', 'colFirstSeen', 'colLastSeen']) {
        assert.match(page, new RegExp(`\\{\\{ t\\('clients\\.${column}'\\) \\}\\}`), column)
    }
    // The table scrolls inside its card where it is wider than the card (a phone): the page does not go sideways.
    assert.match(page, /<div class="overflow-x-auto">\s+<table class="w-full text-sm">/)
    assert.match(page, /<td class="py-1\.5 pr-4 font-mono">\{\{ client\.ip \}\}<\/td>/)
    assert.match(page, /<td class="py-1\.5 pr-4">\{\{ client\.requests \}\}<\/td>/)
    assert.match(page, /<td class="py-1\.5 pr-4 whitespace-nowrap">\{\{ formatTime\(client\.firstSeen\) \}\}<\/td>/)
    assert.match(page, /<td class="py-1\.5 whitespace-nowrap">\{\{ formatTime\(client\.lastSeen\) \}\}<\/td>/)
    assert.match(page, /<td colspan="4" class="[^"]*">/)
})

test('every 30 seconds while the page is open, and no longer once it is gone', () => {
    assert.match(page, /const REFRESH_MS = 30 \* 1000/)
    assert.match(page, /onMounted\(\(\) => \{\s+load\(\)\s+refreshTimer = setInterval\(load, REFRESH_MS\)\s+\}\)/)
    assert.match(page, /onBeforeUnmount\(\(\) => \{\s+if \(refreshTimer\) \{\s+clearInterval\(refreshTimer\)\s+refreshTimer = null\s+\}\s+\}\)/)
})

test('the page says from when the count is, and when it last asked', () => {
    assert.match(page, /\{\{ t\('clients\.since', \{ since: formatTime\(data\.since\) \}\) \}\}/)
    assert.match(page, /<template v-if="updatedAt">[\s\S]*?\{\{ t\('clients\.updatedAt', \{ time: formatTime\(updatedAt\) \}\) \}\}/)
    assert.match(page, /since: payload\.since/)
    // A failed ask is said, and the last answer stays.
    assert.match(page, /v-if="loadError"/)
    assert.match(page, /loadError\.value = t\('clients\.loadFailed'\)/)
})

test('every locale has every string the page asks for, as a plain message with its placeholders', () => {
    // Every path the page and the dashboard name, with t() or in the kinds of a card.
    const used = new Set()
    for (const [source, pattern] of [
        [page, /t\('((?:clients|dash)\.[A-Za-z.]+)'/g],
        [page, /'((?:clients)\.[A-Za-z.]+)'/g],
        [dashboard, /t\('(dash\.clients)'/g]
    ]) {
        for (const match of source.matchAll(pattern)) used.add(match[1])
    }
    assert.ok(used.size >= 19, `the page names its strings: ${used.size}`)

    const keySets = []
    for (const [lang, messages] of Object.entries(locales)) {
        for (const path of used) {
            const value = at(messages, path)
            assert.equal(typeof value, 'string', `${lang}: ${path}`)
            assert.ok(value.trim() !== '', `${lang}: ${path} is not empty`)
        }
        const clients = messages.clients
        keySets.push(Object.keys(clients).sort().join(','))
        for (const [name, value] of Object.entries(clients)) {
            // The words of vue-i18n's message syntax that a plain string must not carry; the braces — only
            // those of a placeholder.
            assert.doesNotMatch(value, /[@|]/, `${lang}: clients.${name} is a plain message`)
            assert.doesNotMatch(value, /\{(?!since\}|time\}|n\})/, `${lang}: clients.${name} names a known placeholder alone`)
        }
        assert.match(clients.since, /\{since\}/, `${lang}: clients.since names the time`)
        assert.match(clients.updatedAt, /\{time\}/, `${lang}: clients.updatedAt names the time`)
        assert.match(clients.addresses, /\{n\}/, `${lang}: clients.addresses names the number`)
        assert.match(clients.requests, /\{n\}/, `${lang}: clients.requests names the number`)
        // The three kinds of a card are three strings.
        assert.notDeepEqual(new Set([clients.kindAdmin, clients.kindRegular, clients.kindRejected]).size, 1)
    }
    // The same strings in every language.
    assert.equal(new Set(keySets).size, 1, keySets.join(' | '))
})

test('no letter of another script has slipped into the Russian and English strings', () => {
    for (const lang of ['ru', 'en']) {
        for (const [name, value] of Object.entries(locales[lang].clients)) {
            assert.doesNotMatch(value, /\p{Script=Han}/u, `${lang}: clients.${name}`)
        }
        assert.doesNotMatch(locales[lang].dash.clients, /\p{Script=Han}/u, `${lang}: dash.clients`)
    }
    assert.match(locales.zh.clients.title, /\p{Script=Han}/u)
})
