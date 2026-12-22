import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import vm from 'node:vm'
import { apply, createGitWorkspacesProbe, isGitRepository, readGitStatus, resolveGroupDirectory } from '../src/index.js'

// The workspace row's Git mark is answered by the Host: one stat of the
// folder's `.git` entry per Workspace, cached for a few seconds, served on
// its own poll that never reads the group document. Exercise the probe and
// the answer without shelling out to Git, then pin the browser wiring.

/** A Host context recording effects and exposing a registry with the given workspaces. */
function fakeHost(workspaces) {
  const effects = []
  const warnings = []
  let route
  const ctx = {
    logger: { warn: (...args) => { warnings.push(args) }, debug() {} },
    effect: (run) => {
      const dispose = run()
      effects.push(dispose)
      return dispose
    },
    get: (name) => (name === 'workspaceRegistry' ? { list: () => workspaces } : undefined),
    inject: (_names, run) => {
      const scope = {
        logger: { debug() {} },
        effect: (inner) => inner(),
        connection: { fetch: { register: (entry) => { route = entry } } },
        systemPrompt: {
          getSectionOrder: () => 0,
          section: () => () => {},
        },
      }
      run(scope)
    },
  }
  return { ctx, warnings, route: () => route, dispose: () => { for (const d of effects) d?.() } }
}

async function post(route, body) {
  const response = await route.fetch(new Request('http://host/api/workspace-magic', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return { status: response.status, body: await response.json() }
}

/** Isolate every route test's local store from the actual DSH profile. */
function localHome(root) {
  const previous = { HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME }
  process.env.HOME = root
  process.env.DSH_HOME = join(root, '.dsh')
  return () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

test('a directory with a .git entry is a repository, without it not', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-'))
  try {
    const repo = join(root, 'repo')
    const plain = join(root, 'plain')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(plain)
    assert.equal(await isGitRepository(repo), true, 'a .git directory roots a repository')
    assert.equal(await isGitRepository(plain), false, 'a folder without .git is not a repository')
    assert.equal(await isGitRepository(join(root, 'absent')), false, 'a missing folder is simply not one')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a worktree pointer file (a .git file, not a folder) still marks the workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-'))
  try {
    const worktree = join(root, 'worktree')
    mkdirSync(worktree)
    writeFileSync(join(worktree, '.git'), 'gitdir: /elsewhere/repo/.git/worktrees/one\n')
    assert.equal(await isGitRepository(worktree), true,
      'a .git file is Git\u2019s own worktree/submodule pointer spelling')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a group directory resolves against its Workspace, home, or itself', () => {
  const root = join(tmpdir(), 'wsm-group-directory')
  assert.equal(resolveGroupDirectory('./nested/repo', root, '/home/test'), join(root, 'nested', 'repo'))
  assert.equal(resolveGroupDirectory('.', root, '/home/test'), root,
    'an explicit dot probes the Workspace root; an empty directory probes nothing')
  assert.equal(resolveGroupDirectory('~/repo', root, join(tmpdir(), 'wsm-group-home')), join(tmpdir(), 'wsm-group-home', 'repo'))
  assert.equal(resolveGroupDirectory(root, '/elsewhere'), root)
  assert.equal(resolveGroupDirectory('', root), undefined)
  assert.equal(resolveGroupDirectory('   ', root), undefined)
  assert.equal(resolveGroupDirectory('./nested', undefined), undefined,
    'a relative directory without a known Workspace is not guessed')
})

test('the probe keeps a fresh answer for the TTL and re-probes only stale entries', async () => {
  const probe = createGitWorkspacesProbe()
  assert.deepEqual(probe.cached('ws'), { git: false, dirty: false, unpushed: false },
    'an unknown Workspace is unmarked before the first probe')
  await probe.refresh([{ id: 'ws', path: join(tmpdir(), 'wsm-git-probe-never-created') }])
  const first = probe.cached('ws')
  await probe.refresh([{ id: 'ws', path: join(tmpdir(), 'wsm-git-probe-never-created') }])
  assert.deepEqual(probe.cached('ws'), first, 'a fresh cache entry is reused, not re-probed')
})

test('gitWorkspaces answers only ids whose directory roots a repository', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-'))
  try {
    const repo = join(root, 'repo')
    const plain = join(root, 'plain')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(plain)
    const { ctx, route, dispose } = fakeHost([
      { id: 'ws-git', path: repo },
      { id: 'ws-plain', path: plain },
      // No path, a relative path, and an unknown id are all skipped.
      { id: 'ws-nopath' },
      { id: 'ws-relative', path: './relative' },
    ])
    apply(ctx)
    assert.ok(route(), 'the route registers')
    const answer = await post(route(), {
      op: 'gitWorkspaces',
      workspaceIds: ['ws-git', 'ws-plain', 'ws-nopath', 'ws-relative', 'ws-unknown'],
    })
    assert.equal(answer.status, 200)
  assert.deepEqual(answer.body.value.git, ['ws-git'],
      'only the directory with a .git entry is reported')
    assert.deepEqual(answer.body.value.groups, { git: [], dirty: [], unpushed: [] },
      'a request without group ids has an empty group answer')
    const empty = await post(route(), { op: 'gitWorkspaces', workspaceIds: [] })
    assert.deepEqual(empty.body.value.git, [], 'an empty request answers an empty list')
    dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('gitWorkspaces recognizes independent group repositories without inheriting a parent repo', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-group-'))
  const restoreHome = localHome(join(root, 'home'))
  try {
    const repo = join(root, 'repo')
    const outside = join(root, 'outside')
    const ordinaryChild = join(repo, 'child')
    gitRepo(root, 'repo')
    mkdirSync(outside)
    mkdirSync(ordinaryChild)
    gitRepo(ordinaryChild, 'nested-repo')
    const { ctx, route, dispose } = fakeHost([{ id: 'ws', path: repo }])
    apply(ctx)
    const saved = await post(route(), { op: 'createGroup', workspaceId: 'ws', name: 'Repository', directory: '.' })
    assert.equal(saved.body.ok, true)
    const relativeId = saved.body.value.groups[0].id
    const ids = {}
    for (const [name, directory] of [
      ['Plain', ''],
      ['Outside', outside],
      ['Ordinary child', ordinaryChild],
      ['Nested repo', './child/nested-repo'],
    ]) {
      const created = await post(route(), { op: 'createGroup', workspaceId: 'ws', name, directory })
      assert.equal(created.body.ok, true)
      ids[name] = created.body.value.groups.at(-1).id
    }
    // This file belongs to the group repository itself, not to the plugin's
    // private group store, and provides real `git status` evidence.
    writeFileSync(join(repo, 'changed.txt'), 'dirty\n')
    const answer = await post(route(), {
      op: 'gitWorkspaces', workspaceIds: ['ws'],
      groupIds: [relativeId, ...Object.values(ids), 'unknown'],
    })
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.value.groups.git, [relativeId, ids['Nested repo']],
      'only a group directory with its own .git entry is marked')
    assert.deepEqual(answer.body.value.groups.dirty, [relativeId],
      'the group reads the same uncommitted state as a Workspace')
    assert.deepEqual(answer.body.value.groups.unpushed, [])
    dispose()
  } finally {
    restoreHome()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a group-directory read failure does not hide Workspace git marks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-fallback-'))
  const restoreHome = localHome(join(root, 'home'))
  try {
    const repo = join(root, 'repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    // Arrange the load failure before apply, so its synchronous warm-up does
    // not swallow it before the asynchronous first read under test.
    mkdirSync(join(root, 'home', '.dsh', 'workspace-magic', 'groups.json'), { recursive: true })
    const { ctx, route, warnings, dispose } = fakeHost([{ id: 'ws', path: repo }])
    apply(ctx)
    const answer = await post(route(), { op: 'gitWorkspaces', workspaceIds: ['ws'], groupIds: ['group'] })
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.value.git, ['ws'], 'Workspace detection stays independent')
    assert.deepEqual(answer.body.value.groups.git, [], 'only unavailable group marks degrade')
    assert.equal(warnings.some(args => String(args[0]).includes('reading group directories')), true)
    dispose()
  } finally {
    restoreHome()
    rmSync(root, { recursive: true, force: true })
  }
})

test('gitWorkspaces answers even while the group document is unreadable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-'))
  try {
    const home = join(root, 'home')
    // A directory where the group document would live, left unreadable on
    // purpose: the git answer never reads the group document, so it must
    // still succeed — like the session-activity answer it sits beside.
    const storeDir = join(home, 'workspace-magic')
    mkdirSync(storeDir, { recursive: true })
    const storeFile = join(storeDir, 'groups.json')
    writeFileSync(storeFile, 'not json at all')
    const { ctx, route, warnings, dispose } = fakeHost([])
    apply(ctx)
    const answer = await post(route(), { op: 'gitWorkspaces', workspaceIds: ['ws-x'] })
    assert.equal(answer.status, 200, 'the git answer never touches the group document')
    assert.deepEqual(answer.body.value.git, [], 'an unknown Workspace is simply unmarked')
    dispose()
    void warnings
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** Run one Git command in a throwaway repository. */
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/** A fresh repository with one commit and one remote configured by URL. */
function gitRepo(root, name) {
  const repo = join(root, name)
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'test@example.invalid')
  git(repo, 'config', 'user.name', 'Test')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  git(repo, 'add', 'a.txt')
  git(repo, 'commit', '-q', '-m', 'first')
  return repo
}

test('a clean, fully pushed repository is blue: neither dirty nor unpushed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-'))
  try {
    const upstream = join(root, 'upstream.git')
    mkdirSync(upstream)
    git(upstream, 'init', '-q', '--bare', '-b', 'main')
    const repo = gitRepo(root, 'repo')
    git(repo, 'remote', 'add', 'origin', upstream)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    assert.deepEqual(await readGitStatus(repo), { dirty: false, unpushed: false })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an uncommitted change (staged or untracked) marks the repo dirty, not unpushed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-'))
  try {
    const repo = gitRepo(root, 'repo')
    // No upstream at all: unpushed needs a remote to compare against.
    assert.deepEqual(await readGitStatus(repo), { dirty: false, unpushed: false })
    writeFileSync(join(repo, 'untracked.txt'), 'new\n')
    assert.deepEqual(await readGitStatus(repo), { dirty: true, unpushed: false })
    // An unstaged edit to a tracked file stays dirty too.
    rmSync(join(repo, 'untracked.txt'))
    writeFileSync(join(repo, 'a.txt'), 'changed\n')
    assert.deepEqual(await readGitStatus(repo), { dirty: true, unpushed: false })
    // A staged-only change is still uncommitted work.
    git(repo, 'add', 'a.txt')
    assert.deepEqual(await readGitStatus(repo), { dirty: true, unpushed: false },
      'staged changes count as uncommitted work')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a commit that was never pushed marks the repo unpushed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-'))
  try {
    const upstream = join(root, 'upstream.git')
    mkdirSync(upstream)
    git(upstream, 'init', '-q', '--bare', '-b', 'main')
    const repo = gitRepo(root, 'repo')
    git(repo, 'remote', 'add', 'origin', upstream)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    writeFileSync(join(repo, 'b.txt'), 'two\n')
    git(repo, 'add', 'b.txt')
    git(repo, 'commit', '-q', '-m', 'second')
    assert.deepEqual(await readGitStatus(repo), { dirty: false, unpushed: true })
    git(repo, 'push', '-q')
    assert.deepEqual(await readGitStatus(repo), { dirty: false, unpushed: false })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('gitWorkspaces reports dirty and unpushed workspace ids alongside git', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-'))
  try {
    const upstream = join(root, 'upstream.git')
    mkdirSync(upstream)
    git(upstream, 'init', '-q', '--bare', '-b', 'main')
    const clean = gitRepo(root, 'clean')
    git(clean, 'remote', 'add', 'origin', upstream)
    git(clean, 'push', '-q', '-u', 'origin', 'main')
    const dirty = gitRepo(root, 'dirty')
    writeFileSync(join(dirty, 'new.txt'), 'n\n')
    const { ctx, route, dispose } = fakeHost([
      { id: 'ws-clean', path: clean },
      { id: 'ws-dirty', path: dirty },
    ])
    apply(ctx)
    const answer = await post(route(), {
      op: 'gitWorkspaces',
      workspaceIds: ['ws-clean', 'ws-dirty'],
    })
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.value.git, ['ws-clean', 'ws-dirty'])
    assert.deepEqual(answer.body.value.dirty, ['ws-dirty'])
    assert.deepEqual(answer.body.value.unpushed, [], 'no remote means no unpushed evidence')
    dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the badge label names the dirty and unpushed reasons, defaulting to the plain repo label', () => {
  const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const definition = client.match(/^    function gitBadgeLabel\([\s\S]*?^    \}$/m)
  assert.ok(definition, 'gitBadgeLabel remains available in the browser bundle')
  const gitBadgeLabel = vm.runInNewContext(`${definition[0]}; gitBadgeLabel`)
  const t = key => key
  assert.equal(gitBadgeLabel({ dirty: false, unpushed: false }, t), 'topic.workspaceGit')
  assert.equal(gitBadgeLabel({ dirty: true, unpushed: false }, t), 'topic.workspaceGitDirty')
  assert.equal(gitBadgeLabel({ dirty: false, unpushed: true }, t), 'topic.workspaceGitUnpushed')
  assert.equal(gitBadgeLabel({ dirty: true, unpushed: true }, t), 'topic.workspaceGitDirtyUnpushed')
  assert.equal(gitBadgeLabel({ dirty: false, unpushed: false }, t, 'group'), 'topic.groupGit')
  assert.equal(gitBadgeLabel({ dirty: true, unpushed: false }, t, 'group'), 'topic.groupGitDirty')
  assert.equal(gitBadgeLabel({ dirty: false, unpushed: true }, t, 'group'), 'topic.groupGitUnpushed')
  assert.equal(gitBadgeLabel({ dirty: true, unpushed: true }, t, 'group'), 'topic.groupGitDirtyUnpushed')
})

test('the browser bundle polls the git answer and colors the branch badge by state', () => {
  const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  // The view polls its own dedicated operation at its own slower cadence.
  assert.match(client, /call\('gitWorkspaces', \{ workspaceIds, groupIds \}\)/,
    'one poll asks for both Workspace and configured group repositories')
  assert.match(client, /\.filter\(group => typeof group\.directory === 'string' && group\.directory\.trim\(\) !== ''\)/,
    'groups without a configured directory are not probed')
  assert.match(client, /GIT_PROBE_POLL_MS = 30_000/, 'the git poll runs on its own slower cadence')
  assert.match(client, /setInterval\(\(\) => \{ void refreshGitWorkspaces\(\) \}, GIT_PROBE_POLL_MS\)/,
    'the poll is a real interval, like the activity poll')
  assert.match(client, /const \[gitWorkspaces, setGitWorkspaces\] = useState\(\(\) => \(\{ git: new Set\(\), dirty: new Set\(\), unpushed: new Set\(\),\s*groups: \{ git: new Set\(\), dirty: new Set\(\), unpushed: new Set\(\) \} \}\)\)/,
    'the git marks are view state: repository, dirty, unpushed')
  assert.match(client, /gitState: gitWorkspaces\.git\.has\(id\)/,
    'each Workspace row reads its own mark')
  assert.match(client, /dirty: gitWorkspaces\.dirty\.has\(id\)/,
    'the row reads the dirty flag for its Workspace')
  assert.match(client, /unpushed: gitWorkspaces\.unpushed\.has\(id\)/,
    'the row reads the unpushed flag for its Workspace')
  assert.match(client, /gitState: gitWorkspaces\.groups\.git\.has\(group\.id\)/,
    'a group reads its own repository mark, not its Workspace mark')
  assert.match(client, /label: gitBadgeLabel\(state, t, 'group'\)/,
    'the group badge describes the directory rather than the Workspace')
  assert.match(client, /function TopicGroupRow\([\s\S]*?gitState === undefined[\s\S]*?className: 'wsm-topicGitBadge'/,
    'a repository group row renders the shared trailing Git badge')
  assert.match(client, /\.wsm-topicGroupRow\[data-current='true'\] \.wsm-topicGitBadge svg\{color:var\(--dsw-alias-state-business-primary\)\}/,
    'a clean current group repository is blue')
  assert.match(client, /\.wsm-topicGroupRow\[data-current='true'\] \.wsm-topicGitBadge\[data-git-warn='true'\] svg\{color:var\(--dsw-alias-state-warn-primary\)\}/,
    'a warning stays yellow on a current group')
  assert.match(client, /\.wsm-topicGroupRow:hover \.wsm-topicGitBadge\{display:none\}/,
    'the group badge yields to its hover actions')
  for (const key of ['groupGit', 'groupGitDirty', 'groupGitUnpushed', 'groupGitDirtyUnpushed']) {
    assert.equal((client.match(new RegExp(`'topic\\.${key}': '`, 'g')) ?? []).length, 2,
      `both dictionaries name ${key}`)
  }
  // The badge is a standard trailing flex item at the far right of the row,
  // after the action strip — not a corner satellite inside the folder cell.
  assert.match(client, /className: 'wsm-topicGitBadge'/,
    'the badge renders in the row')
  assert.doesNotMatch(client, /className: 'wsm-topicSlot wsm-topicFolder' \}, \[\s*h\(IconFolderOpenRegular[\s\S]{0,300}className: 'wsm-topicGitBadge'/,
    'the badge no longer rides inside the folder cell')
  assert.match(client, /\n        gitState === undefined\s*\n\s*\? null\s*\n\s*: h\('span', \{\s*\n\s*key: 'git',\s*\n\s*className: 'wsm-topicGitBadge'/,
    'the badge renders as the row\u2019s last child, after the action strip')
  assert.match(client, /wsm-topicGitBadge[\s\S]{0,400}GitRepoLogo/,
    'the badge draws the inline Git fork glyph')
  assert.match(client, /function GitRepoLogo\(\{ size = 14 \} = \{\}\) \{[\s\S]{0,500}circle[\s\S]{0,300}circle/,
    'the Git glyph has its two-node branch silhouette')
  assert.match(client, /gitState === undefined\s*\?\s*null\s*:\s*h\('span'/,
    'the badge renders only while the Host says so')
  // Yellow is the warning state; blue is the clean state.
  assert.match(client, /'data-git-warn': gitState\.clean \? undefined : 'true'/,
    'a dirty or unpushed repository carries the warning flag')
  assert.match(client, /\.wsm-topicGitBadge\[data-git-warn='true'\] svg,\s*\.wsm-topicWorkspaceRow\[data-current='true'\] \.wsm-topicGitBadge\[data-git-warn='true'\] svg,\s*\.wsm-topicGroupRow\[data-current='true'\] \.wsm-topicGitBadge\[data-git-warn='true'\] svg\{color:var\(--dsw-alias-state-warn-primary\)\}/,
    'the warning flag paints both row kinds yellow, active or not')
  assert.match(client, /\.wsm-topicGitBadge svg\{[^}]*color:var\(--dsw-alias-label-tertiary\)/,
    'the clean state rests gray when its Workspace row is not current')
  assert.match(client, /\.wsm-topicWorkspaceRow\[data-current='true'\] \.wsm-topicGitBadge svg\{color:var\(--dsw-alias-state-business-primary\)\}/,
    'the current Workspace row paints the clean glyph blue, like its folder')
  assert.match(client, /'aria-label': gitState\.label/,
    'the badge carries its own accessible label')
  assert.match(client, /'topic\.workspaceGitDirty': '/g, 'the dirty label exists')
  assert.equal((client.match(/'topic\.workspaceGitDirty': '/g) ?? []).length, 2,
    'the dirty label is localized in both languages')
  assert.equal((client.match(/'topic\.workspaceGitUnpushed': '/g) ?? []).length, 2,
    'the unpushed label is localized in both languages')
  assert.equal((client.match(/'topic\.workspaceGitDirtyUnpushed': '/g) ?? []).length, 2,
    'the combined label is localized in both languages')
  // The logo yields to the action strip on hover and returns when the
  // pointer leaves; it is a regular 16px flex item, not an absolute corner.
  assert.match(client, /\.wsm-topicWorkspaceRow:hover \.wsm-topicGitBadge\{display:none\}/,
    'the badge hides on hover')
  assert.match(client, /\.wsm-topicGitBadge\{flex:none;width:14px;height:14px;/,
    'the badge is a standard 14px trailing flex item')
  assert.doesNotMatch(client, /\.wsm-topicGitBadge\{[^}]*position:absolute/,
    'the badge is no longer pinned to a corner')
  assert.match(client, /\.wsm-topicGitBadge\{[^}]*\}/,
    'the badge keeps its own rule')
  assert.doesNotMatch(client, /\.wsm-topicGitBadge\{[^}]*background:/,
    'the badge has no background disc')
  assert.doesNotMatch(client, /\.wsm-topicGitBadge\{[^}]*box-shadow:/,
    'the badge has no outline ring')
})
