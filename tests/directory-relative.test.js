import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { toWorkspaceRelative } from '../src/index.js'

// A group directory typed as an absolute path inside its Workspace is stored
// relative to that root, so a project-persisted group still points at the
// same folder after a clone at another path. Everything else is kept exactly
// as typed. The platform path functions are injected so Windows spelling can
// be exercised on any machine.

const posix = path.posix
const win32 = path.win32

test('a directory inside the Workspace is stored relative to its root', () => {
  assert.equal(toWorkspaceRelative('/ws/docs', '/ws', posix), './docs')
  assert.equal(toWorkspaceRelative('/ws/apps/web', '/ws', posix), './apps/web')
  assert.equal(toWorkspaceRelative('/ws/apps/../docs', '/ws', posix), './docs', 'inner dot segments are normalized away')
})

test('the Workspace root itself becomes a dot rather than an empty value', () => {
  // An empty directory means "no directory", so the root must not collapse into it.
  assert.equal(toWorkspaceRelative('/ws', '/ws', posix), '.')
  assert.equal(toWorkspaceRelative('/ws/', '/ws', posix), '.')
  assert.equal(toWorkspaceRelative('/ws', '/ws/', posix), '.')
})

test('trailing slashes on either side do not change the answer', () => {
  assert.equal(toWorkspaceRelative('/ws/docs/', '/ws/', posix), './docs')
  assert.equal(toWorkspaceRelative('/ws/docs/', '/ws', posix), './docs')
})

test('a directory outside the Workspace keeps its absolute spelling', () => {
  assert.equal(toWorkspaceRelative('/Users/damon', '/ws', posix), '/Users/damon', 'a parent')
  assert.equal(toWorkspaceRelative('/other/docs', '/ws', posix), '/other/docs', 'an unrelated tree')
  // The classic prefix trap: /ws-other merely starts with the root's text.
  assert.equal(toWorkspaceRelative('/ws-other', '/ws', posix), '/ws-other', 'a sibling sharing the root as a text prefix')
  assert.equal(toWorkspaceRelative('/ws/docs/../../elsewhere', '/ws', posix), '/ws/docs/../../elsewhere', 'dot segments climbing back out')
})

test('an input that is already relative is left untouched', () => {
  assert.equal(toWorkspaceRelative('docs', '/ws', posix), 'docs')
  assert.equal(toWorkspaceRelative('./docs', '/ws', posix), './docs')
  assert.equal(toWorkspaceRelative('.', '/ws', posix), '.')
  assert.equal(toWorkspaceRelative('../docs', '/ws', posix), '../docs')
})

test('an empty value or an unknown Workspace root leaves the directory alone', () => {
  assert.equal(toWorkspaceRelative('', '/ws', posix), '')
  assert.equal(toWorkspaceRelative('/ws/docs', undefined, posix), '/ws/docs')
  assert.equal(toWorkspaceRelative('/ws/docs', '', posix), '/ws/docs')
})

test('Windows paths are stored with forward slashes so the value is the same on every platform', () => {
  assert.equal(toWorkspaceRelative('C:\\ws\\docs', 'C:\\ws', win32), './docs')
  assert.equal(toWorkspaceRelative('C:\\ws\\apps\\web', 'C:\\ws', win32), './apps/web')
  assert.equal(toWorkspaceRelative('C:\\ws\\docs\\', 'C:\\ws', win32), './docs')
  assert.equal(toWorkspaceRelative('C:/ws/docs', 'C:\\ws', win32), './docs', 'forward-slash input')
  assert.equal(toWorkspaceRelative('C:\\ws', 'C:\\ws', win32), '.')
})

test('Windows drive and case rules decide what counts as inside', () => {
  assert.equal(toWorkspaceRelative('c:\\ws\\docs', 'C:\\ws', win32), './docs', 'drive letters compare case-insensitively')
  assert.equal(toWorkspaceRelative('D:\\docs', 'C:\\ws', win32), 'D:\\docs', 'another drive is never inside')
  assert.equal(toWorkspaceRelative('C:\\other', 'C:\\ws', win32), 'C:\\other', 'a sibling folder on the same drive')
  assert.equal(toWorkspaceRelative('C:\\ws-other', 'C:\\ws', win32), 'C:\\ws-other', 'the prefix trap again')
})
