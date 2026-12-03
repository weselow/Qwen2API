// The panel names the models a quota mark keeps out (Qwen2API-b0d, 2026-12-02): status.quotaCooldowns, which
// /api/accountStats has carried since Qwen2API-0mj — [{ model, cooldownEndsAt }], '*' the whole account — in a
// red tag each, under the email of the account card, with the countdown of its own mark in the tooltip. The
// dimming of a cooldown card is a layer over its background and body, and the tags and the status corner sit
// above it (z-10): on the root, as it used to be, it greyed them.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

const dashboard = fs.readFileSync(require.resolve('../public/src/views/dashboard.vue'), 'utf8')

test('a red tag per quota mark in force, read from status.quotaCooldowns, under the email of the card', () => {
    assert.match(dashboard, /status\?\.quotaCooldowns/)
    assert.match(dashboard, /if \(!Array\.isArray\(marks\)\) return \[\]/)
    assert.match(dashboard, /v-if="getQuotaMarks\(token\.email\)\.length"/)
    assert.match(dashboard, /v-for="mark in getQuotaMarks\(token\.email\)"/)
    assert.match(dashboard, /\{\{ getQuotaMarkLabel\(mark\) \}\}/)
    assert.match(dashboard, /class="inline-flex items-center rounded-md bg-red-500 [^"]*text-white"/)
    // A mark that is over, or that carries no model or no end, is not tagged.
    assert.match(dashboard, /typeof mark\?\.model === 'string' && mark\.model !== '' &&\s+typeof mark\.cooldownEndsAt === 'number' && mark\.cooldownEndsAt > nowTick\.value\)/)
    // The row stands between the email row and the password row.
    const email = dashboard.indexOf('📧 Email:')
    const row = dashboard.indexOf('v-if="getQuotaMarks(token.email).length"')
    const passwd = dashboard.indexOf('🔑 Passwd:')
    assert.ok(email !== -1 && row !== -1 && passwd !== -1)
    assert.ok(email < row && row < passwd, 'the tags are under the email, above the password')
})

test("'*' is the whole account, in the words of the locale; the tooltip counts the mark's own end down", () => {
    assert.match(dashboard, /const QUOTA_ALL_MODELS = '\*'/)
    assert.match(dashboard, /mark\.model === QUOTA_ALL_MODELS \? t\('dash\.acct\.status\.quotaAllModels'\) : mark\.model/)
    assert.match(dashboard, /:title="getQuotaMarkTooltip\(mark\)"/)
    assert.match(dashboard, /t\('dash\.acct\.status\.quotaMark', \{\s*model: getQuotaMarkLabel\(mark\),\s*until: formatCountdown\(mark\.cooldownEndsAt - nowTick\.value\)/)
})

test('the dimming is a layer over the card, not on its root, and the tags and the status corner are above it', () => {
    // It greys everything inside the root — the tags too, were it there still.
    assert.doesNotMatch(dashboard, /opacity-60 grayscale/)
    assert.match(dashboard, /v-if="isOnCooldown\(token\.email\)"\s+class="pointer-events-none absolute inset-0 bg-white\/40 backdrop-grayscale"/)
    assert.match(dashboard, /class="relative z-10 flex flex-wrap gap-1">/)
    // The layer comes after the body in the document: it is painted over the body, under what has a z-index.
    const body = dashboard.indexOf('<div class="relative p-6 flex flex-col gap-4">')
    const layer = dashboard.indexOf('bg-white/40 backdrop-grayscale')
    const root = dashboard.indexOf('删除全部确认对话框')
    assert.ok(body !== -1 && layer !== -1)
    assert.ok(body < layer && layer < root, 'the layer is the last child of the card')
    assert.match(dashboard, /absolute top-3 right-3 z-10 flex items-center gap-1 text-lg leading-none select-none"/)
})

test('every locale names the whole account and the tooltip of a mark', () => {
    for (const lang of ['ru', 'zh', 'en']) {
        const messages = JSON.parse(fs.readFileSync(require.resolve(`../public/src/locales/${lang}.json`), 'utf8'))
        const status = messages.dash.acct.status
        assert.ok(status.quotaAllModels, `${lang}: dash.acct.status.quotaAllModels`)
        assert.match(status.quotaMark, /\{model\}/, `${lang}: dash.acct.status.quotaMark names the model`)
        assert.match(status.quotaMark, /\{until\}/, `${lang}: dash.acct.status.quotaMark counts down`)
        // The words of vue-i18n's message syntax that a locale must not carry in these strings.
        assert.doesNotMatch(status.quotaMark, /[@|]/, `${lang}: dash.acct.status.quotaMark is a plain message`)
        assert.doesNotMatch(status.quotaAllModels, /[@|{}]/, `${lang}: dash.acct.status.quotaAllModels is a plain message`)
    }
})
