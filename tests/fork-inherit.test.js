import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// The fork wrapper lives inside the client plugin's `apply`, so the test reads
// the bundle and asserts the structural pieces the behaviour rests on: the
// wrapper exists, chains onto the original callback instead of replacing it,
// skips side conversations, and snapshots the group prompt like a fresh
// group-started Session.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

const wrapper = client.match(/const wrapForkInheritance = \(\) => \{[\s\S]*?\n        wrapForkInheritance\(\)/)
assert.ok(wrapper, 'wrapForkInheritance is defined and invoked in apply')

test('wrapper guards against a missing or already-wrapped fork', () => {
  assert.match(wrapper[0], /typeof sessions\?\.fork !== 'function'/)
  assert.match(wrapper[0], /WRAPPED_FORK\] === true/)
})

test('wrapper finds the source session group before forking', () => {
  assert.match(wrapper[0], /state\.groups\.find\(group => group\.sessionIds\.includes\(sourceId\)\)/)
})

test('side conversations are excluded from group inheritance', () => {
  assert.match(wrapper[0], /opts\.origin !== 'side'/)
})

test('the original onCreated callback still runs, before the group write', () => {
  const order = wrapper[0].indexOf('opts.onCreated?.(childId)')
  const write = wrapper[0].indexOf("mutate('addSession'")
  assert.ok(order !== -1 && write !== -1 && order < write,
    'original callback precedes the addSession mutation')
})

test('the group write snapshots the assembled prompt like startSessionInGroup', () => {
  assert.match(wrapper[0], /assemblePrompt\(ancestorsOf\(owner\.id\)\)/)
  assert.match(wrapper[0], /\.\.\.\(prompt\.trim\(\) === '' \? \{\} : \{ prompt \}\)/)
})
