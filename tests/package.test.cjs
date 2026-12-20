const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')

test('HFS entry exports static metadata without loading runtime dependencies', () => {
    const source = readFileSync(resolve(__dirname, '../dist/plugin.js'), 'utf8')
    assert.match(source, /^exports\.description = "/)
    for (const field of ['description', 'version', 'versionRequired'])
        assert.ok(source.includes('exports.' + field + ' = '), field)
    const plugin = {}
    new Function('exports', 'require', source)(plugin, () => {
        assert.fail('runtime dependencies must be loaded inside init')
    })
    assert.equal(typeof plugin.init, 'function')
    assert.equal('apiRequired' in plugin, false)
    assert.equal(plugin.versionRequired, '3.5.0-alpha1')
    assert.deepEqual(Object.keys(plugin.config), ['name', 'interfaces', 'excludeFromLogs'])
})
