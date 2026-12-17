import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// The Workspace menu's project-persistence row shows its state as a status
// light — green while the records live in the project, gray while they live
// on this machine — plus a matching state word. Exercise the pure key
// selector and pin the browser bundle so the light, the word and the shared
// state colors stay wired to the row.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

const definition = client.match(/^    function persistenceIconKey\([\s\S]*?^    \}$/m)
assert.ok(definition, 'persistenceIconKey remains available in the browser bundle')
const persistenceIconKey = vm.runInNewContext(`${definition[0]}; persistenceIconKey`)

test('the icon key follows the persisted state', () => {
  assert.equal(persistenceIconKey(true), 'workspace-magic.persist-on')
  assert.equal(persistenceIconKey(false), 'workspace-magic.persist-off')
  assert.notEqual(persistenceIconKey(true), persistenceIconKey(false))
})

test('both icon keys are registered as context-menu icons', () => {
  assert.match(client, /'workspace-magic\.persist-on': PersistOnIcon/)
  assert.match(client, /'workspace-magic\.persist-off': PersistOffIcon/)
  assert.equal((client.match(/name: 'contextMenu\.icon', key/g) ?? []).length, 1,
    'both lights live in the one icon loop')
})

test('green and gray lights paint with the shared done and idle state dots', () => {
  assert.match(client, /const PersistOnIcon = \(\) => h\(StateDot, \{ state: 'done'/,
    'the enabled light uses the green success dot')
  assert.match(client, /const PersistOffIcon = \(\) => h\(StateDot, \{ state: 'idle'/,
    'the disabled light uses the gray idle dot')
})

test('the Workspace menu row picks the light from its own state', () => {
  assert.match(client, /const projectBacked = state\.persistence\?\.\[workspaceId\] === true/,
    'the row reads the state of the Workspace being opened')
  assert.match(client, /icon: \{ key: persistenceIconKey\(projectBacked\) \}/,
    'the row icon follows that state')
  assert.match(client, /className: 'wsm-persistLabel',\s*\n\s*'data-on': projectBacked \? 'true' : 'false'/,
    'the row labels itself with the same state')
})

test('the row also spells out the current state in words', () => {
  assert.match(client, /t\(projectBacked \? 'persist\.on' : 'persist\.off'\)/)
  assert.match(client, /'persist\.on': '已开启'/)
  assert.match(client, /'persist\.off': '未开启'/)
  assert.match(client, /'persist\.on': 'On'/)
  assert.match(client, /'persist\.off': 'Off'/)
  assert.match(client, /\.wsm-persistState\{[^}]*color:var\(--dsw-alias-label-tertiary\)/,
    'the off word stays muted')
  assert.match(client, /\.wsm-persistLabel\[data-on='true'\] \.wsm-persistState\{[^}]*var\(--dsw-alias-state-success-primary\)/,
    'the on word shares the green success color')
})

test('the old check-mark toggle and its Workspace stash are gone', () => {
  assert.doesNotMatch(client, /drawPersistenceCheck/, 'no check mark is drawn through selectedIds')
  assert.doesNotMatch(client, /persistRowWorkspaceId/, 'the row no longer stashes its Workspace')
  assert.doesNotMatch(client, /'workspace-magic\.persist':/, 'the single layers glyph is replaced')
})
