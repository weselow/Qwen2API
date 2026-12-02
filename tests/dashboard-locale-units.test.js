// The units of the age in the warn hint (Qwen2API-4sh, 2026-12-02): formatAgo of the
// dashboard reads dash.acct.status.unitMin / unitSec, and en.json carried "point"
// and "Second" there where ru and zh have «мин»/«сек» and 「分」/「秒」.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

test('en.json names the minutes and seconds of the warn hint like ru and zh', () => {
    const en = JSON.parse(fs.readFileSync(require.resolve('../public/src/locales/en.json'), 'utf8'))
    assert.equal(en.dash.acct.status.unitMin, 'min')
    assert.equal(en.dash.acct.status.unitSec, 'sec')
})

test('every locale carries both units of the warn hint', () => {
    for (const lang of ['ru', 'zh', 'en']) {
        const messages = JSON.parse(fs.readFileSync(require.resolve(`../public/src/locales/${lang}.json`), 'utf8'))
        assert.ok(messages.dash.acct.status.unitMin, `${lang}: dash.acct.status.unitMin`)
        assert.ok(messages.dash.acct.status.unitSec, `${lang}: dash.acct.status.unitSec`)
    }
})
