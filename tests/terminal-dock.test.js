import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// The terminal dock spans three files: the Host manager (tested in
// terminal-manager.test.js), this browser bundle's dock/launcher/pumps, and
// the generated xterm chunk. Pin the browser wiring and the chunk's loader
// contract without emulating a browser DOM.

const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const chunkSource = readFileSync(new URL('../src/client.terminal.js', import.meta.url), 'utf8')

/** Pull one top-level bundle function out by name so it runs in isolation. */
function bundleFunction(name) {
  const definition = client.match(new RegExp(`^    function ${name}\\([\\s\\S]*?^    \\}$`, 'm'))
  assert.ok(definition, `${name} remains available in the browser bundle`)
  return definition[0]
}

const helpers = vm.runInNewContext(
  `const TERMINAL_FONT_STACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';\n${bundleFunction('terminalFontFamily')}\n${bundleFunction('terminalTabTitle')}\n({ terminalFontFamily, terminalTabTitle })`,
)

test('the terminal font appends the native fallback stack, never duplicates the theme list', () => {
  assert.equal(helpers.terminalFontFamily(''), 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace')
  assert.equal(helpers.terminalFontFamily(undefined), 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace')
  assert.equal(helpers.terminalFontFamily('JetBrains Mono'),
    'JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace')
})

test('a manual terminal gets a unique title among the current tabs', () => {
  const tabs = [{ title: 'Terminal' }]
  assert.equal(helpers.terminalTabTitle(tabs, 'Terminal'), 'Terminal 2')
  assert.equal(helpers.terminalTabTitle(tabs, 'build'), 'build')
  assert.equal(helpers.terminalTabTitle([{ title: 'Terminal' }, { title: 'Terminal 2' }], 'Terminal'), 'Terminal 3')
  assert.equal(helpers.terminalTabTitle([], 'Terminal'), 'Terminal')
})

test('a manual terminal starts in the Workspace of the Session in the main view', () => {
  const resolve = vm.runInNewContext(`${bundleFunction('currentSessionWorkspacePath')}; currentSessionWorkspacePath`)
  const sessions = {
    main: { id: 'main', retainedBy: { mainView: 1 } },
    child: { id: 'child', origin: 'subagent', parentId: 'main', retainedBy: { mainView: 1 } },
  }
  const workspaces = [
    { workspaceId: 'ws-a', path: '/repo/a', sessionIds: ['other'] },
    { workspaceId: 'ws-b', path: '/repo/b', sessionIds: ['main'] },
  ]
  const ctx = {
    get: (name) => name === 'sessions'
      ? { list: { getSnapshot: () => ({ byId: sessions }) } }
      : name === 'workspaces' ? { list: { getSnapshot: () => ({ items: workspaces }) } } : undefined,
  }
  assert.equal(resolve(ctx), '/repo/b', 'the selected Session owns the initial directory')

  // A subagent in the main view resolves to its ordinary parent Session.
  sessions.main.retainedBy = {}
  sessions.child.retainedBy = { mainView: 1 }
  assert.equal(resolve(ctx), '/repo/b')

  sessions.child.parentId = 'missing'
  assert.equal(resolve(ctx), undefined, 'an unresolved Session keeps the Host fallback')
  assert.match(client, /await terminal\.create\(\{\s*title: terminalTabTitle\(state\.tabs, t\('terminal\.defaultTitle'\)\),[\s\S]*?cwd: props\.currentWorkspacePath\(\),/,
    'the create button reads the current Workspace at click time')
  assert.match(client, /currentWorkspacePath: \(\) => currentSessionWorkspacePath\(ctx\)/,
    'the root-scoped dock uses the live Session and Workspace controllers')
})

test('the foreground execution path creates a Host terminal tab instead of a sidebar terminal', () => {
  assert.doesNotMatch(client, /terminalCapabilities|runInTerminal\(/, 'the old sidebar terminal path is gone')
  assert.doesNotMatch(client, /sidebarRight\.openTab\(['"]terminal['"]\)/, 'no right-sidebar terminal tab is opened')
  assert.match(client, /const runInTerminalDock = async \(execution, background = false\) => \{[\s\S]*?terminal\.create\(\{[\s\S]*?title: execution\.name,[\s\S]*?cwd,[\s\S]*?command: execution\.command,[\s\S]*?\.\.\.\(background \? \{ background: true \} : \{\}\),/,
    'the execution name, directory and command go to the Host terminal manager')
  assert.match(client, /const cwd = storedCwd === ''\s*\? \(typeof root === 'string' \? root : ''\)\s*: \(isRelativeCwd\(storedCwd\) && typeof root === 'string'\s*\? composeWorkspacePath\(root, storedCwd\)\s*: storedCwd\)/,
    'an empty cwd falls back to the Workspace root and a relative cwd is resolved against it before the Host spawns the shell')
  assert.match(client, /const runExecution = \(execution\) => \{\s*if \(execution === undefined\) return\s*\/\/ Last line of defense[\s\S]*?executionsDropped[\s\S]*?void runInTerminalDock\(execution, execution\.mode === 'background'\)/,
    'both modes run through the same terminal-tab path, flagged by mode, and a version-mismatch degradation refuses every run')
  assert.match(client, /if \(background\) \{\s*notify\(t\('exec\.startedBackground', \{ name: execution\.name \}\)\)\s*watchBackgroundRun\(execution, info\)\s*\} else \{\s*terminal\.activate\(info\.id\)/,
    'a background run keeps the dock closed while a foreground run activates its tab')
  assert.match(client, /if \(foreground\) \{\s*activeId = info\.id\s*opened = true/,
    'a background create leaves the dock minimized and the selection alone')
  assert.match(client, /'exec\.mode\.foregroundHint': '[^']*终端面板/, 'the dialog explains the foreground behavior')
  assert.match(client, /'exec\.mode\.backgroundHint': '[^']*终端面板/, 'the dialog explains the background behavior')
})

test('relative cwd helpers classify and join the Workspace-relative spelling', () => {
  const scope = vm.runInNewContext(
    `${bundleFunction('isRelativeCwd')}\n${bundleFunction('composeWorkspacePath')}\n`
    + '({ isRelativeCwd, composeWorkspacePath })',
  )
  assert.equal(scope.isRelativeCwd('./docs'), true)
  assert.equal(scope.isRelativeCwd('.'), true)
  assert.equal(scope.isRelativeCwd('docs'), true)
  assert.equal(scope.isRelativeCwd('C:\\repo\\x'), false)
  assert.equal(scope.isRelativeCwd('C:/repo/x'), false)
  assert.equal(scope.isRelativeCwd('/repo/x'), false)
  assert.equal(scope.isRelativeCwd('\\\\srv\\share'), false)
  assert.equal(scope.isRelativeCwd('~/x'), false)
  assert.equal(scope.isRelativeCwd(''), false)
  assert.equal(scope.composeWorkspacePath('C:\\repo', './docs'), 'C:\\repo\\docs')
  assert.equal(scope.composeWorkspacePath('C:\\repo', '.'), 'C:\\repo')
  assert.equal(scope.composeWorkspacePath('/repo', './a/b'), '/repo/a/b')
  assert.equal(scope.composeWorkspacePath('/repo/', './a'), '/repo/a')
})

test('background runs live in a terminal tab and never poll a host child process', async () => {
  // The child-process channel is gone from both halves: no runExecution /
  // executionRun operations, no run records module, no polling loop.
  assert.doesNotMatch(client, /call\('runExecution'|call\('executionRun'|\bstartBackgroundRun\b/, 'the browser never asks the Host for a background child process')
  assert.doesNotMatch(client, /exec\.running/, 'no "started" pre-notice precedes the completion notice')
  const runner = client.match(/const watchBackgroundRun = \(execution, run\) => \{[\s\S]*?\n        \}/)
  assert.ok(runner, 'the background runner is present')
  const body = runner[0]
  assert.match(body, /const settle = \(reason, detail\) => \{/, 'the watcher settles once through one closure')
  assert.match(body, /exec\.done\.failedCode/, 'a nonzero exit code is announced')
  assert.match(body, /exec\.done\.failedSignal/, 'a signal is announced')
  assert.match(body, /exec\.done\.cancelled/, 'a tab closed by hand is announced')
  assert.match(body, /exec\.done\.ok/, 'a finished run is announced')
  assert.match(body, /terminal\.watchExit\(run\.id, settle\)/, 'the watcher rides the tab-exit registry')
  assert.match(body, /terminal\.watchSettled\(run\.id, \(detail\) => \{/, 'a minimized dock still learns about a plain exit through the settle poll')
  const index = await import('../src/index.js')
  assert.ok(index, 'the Host half still loads')
})

test('both terminal surfaces are root-scoped: the launcher in shell.overlay, the dock in the shell.bottom seat', () => {
  assert.match(client, /ctx\.slots\.inject\('shell\.overlay', function\* \(\) \{[\s\S]*?name: 'shell\.overlay',\s*id: 'workspace-magic\.terminal',\s*order: 10,[\s\S]*?launcherFocus,\s*\}\),\s*\}, TerminalLauncher\)/,
    'the launcher and chord are registered at the root so they work without a Conversation')
  assert.match(client, /ctx\.slots\.inject\('shell\.bottom', function\* \(\) \{\s*yield ctx\.slots\.register\(\{\s*name: 'shell\.bottom',\s*locale: NS,/,
    'the dock is the frame-wide bottom panel: the single root-scoped shell.bottom seat, with no list id or order')
  assert.doesNotMatch(client, /conversation\.input\.dock|conversation\.composer\.dock/, 'the dock no longer sits in the composer stack')
  assert.match(client, /hooks: \{ terminal: terminal\.store \},\s*terminal,\s*loadTerminalChunk,\s*closeTab: closeTerminalTab,\s*currentWorkspacePath: \(\) => currentSessionWorkspacePath\(ctx\),\s*notify,\s*launcherFocus,/,
    'the dock receives the terminal store, the current Workspace resolver, and the focus hand-off')
  assert.match(client, /require\.async\('\.\/client\.terminal\.js'\)/, 'xterm stays in the lazy package chunk')
  assert.match(client, /const Portal = getPortal\(\)/, 'the layer uses the slot-provided document portal')
  assert.match(client, /return Portal === null \? launcher : h\(Portal, null, launcher\)/,
    'the launcher alone lives under the document portal')
  assert.match(client, /const launcherFocus = \{ pending: false \}/, 'the dock and the launcher share one focus hand-off flag')
  assert.doesNotMatch(client, /wsm-terminalOverlay/, 'the full-window overlay is gone')
})

test('the minimizer hides the card without disposing tabs, and the dock keeps panes mounted', () => {
  const minimize = client.match(/const minimize = \(\) => \{([\s\S]*?)\n      \}/)
  assert.ok(minimize, 'the source exposes a minimize operation')
  assert.doesNotMatch(minimize[1], /terminal\.close|call\('terminal\.close'/, 'minimize never closes Host terminals')
  assert.match(client, /\.wsm-terminalDock\[data-open='false'\]\{display:none\}/, 'minimizing is a CSS hide, not an unmount')
  assert.match(client, /'data-open': open \? 'true' : 'false'/, 'the dock follows the open flag')
  assert.doesNotMatch(client, /\bopen \?[^:\n]{0,80}bodyContent/, 'panes render regardless of open state')
  assert.match(client, /className: 'wsm-terminalPane',[\s\S]*?'data-terminal-id': tab\.id,[\s\S]*?role: 'tabpanel'/,
    'every open tab keeps its xterm pane mounted')
  assert.match(client, /className: 'wsm-terminalMinimize',[\s\S]*?onClick: minimizeFromDock/, 'the header button minimizes')
  assert.match(client, /if \(dock !== null && dock\.contains\(document\.activeElement\)\) launcherFocus\.pending = true\s*terminal\.minimize\(\)/,
    'minimizing from the card hands focus to the launcher only when the card held it')
})

test('the launcher sits immediately left of the shipped search button, outside its header DOM', () => {
  assert.match(client, /TERMINAL_HEADER_BUTTON = 'button\[aria-expanded\]'/, 'it finds the search button by its accessible state')
  assert.match(client, /const input = header\.querySelector\('input\[type="text"\]'\)/, 'it requires the wide-header search input')
  assert.match(client, /left = rect\.left - TERMINAL_LAUNCHER_SIZE - TERMINAL_LAUNCHER_GAP/, 'the launcher is pinned just left of the search button')
  assert.match(client, /const expanded = button\.getAttribute\('aria-expanded'\) === 'true' \|\| input\.tabIndex === 0/,
    'it hides while the search field is expanded')
  assert.match(client, /if \(!active\) \{\s*setAnchor\(null\)\s*return undefined\s*\}/, 'it does not measure while the dock is open')
  assert.match(client, /\.wsm-terminalLauncher\{position:fixed;z-index:890;/, 'the launcher is fixed above the frame')
  assert.doesNotMatch(client, /\[data-sidebar-workspace-header\]>\[data-wsm-terminal-launcher\]/,
    'the native header is never modified or styled for the launcher')
  assert.doesNotMatch(client, /\.appendChild\([^)]*terminalLauncher/, 'the launcher is not inserted into the native header')
})

test('the dock is the bottom panel beside the sidebar: the frame row starts at the centre column, remembered height, resize handle, no footer', () => {
  assert.doesNotMatch(client, /position:fixed;left:0;right:0;bottom:0/, 'nothing in the terminal covers the window')
  assert.match(client, /div:has\(> \[data-shell-bottom\]\) > \[data-shell-bottom\]\{grid-column:2 \/ -1 !important\}/,
    'the shell\'s bottom row starts at the centre column')
  assert.match(client, /div:has\(> \[data-shell-bottom\]\) > div:has\(> \[data-slot='sidebar'\]\)\{grid-row:1 \/ span 2 !important\}/,
    'the sidebar column spans both grid rows, so the sidebar itself runs down to the window floor')
  assert.doesNotMatch(client, /wsm-terminalRow|RowSpacer|--wsm-terminal-inset|gridTemplateColumns/,
    'nothing is painted under the sidebar and no frame width is measured')
  assert.match(client, /\.wsm-terminalDock\{[^}]*display:flex;flex-direction:column;[^}]*width:100%;border-top:0\.5px solid var\(--dsw-alias-border-l3\);background:var\(--dsw-alias-bg-base\)/,
    'the panel fills the re-shaped seat edge to edge, separated from the columns by a hairline, on the theme chrome')
  assert.match(client, /const TERMINAL_PALETTE = Object\.freeze\(\{[\s\S]*?background: '#101014',[\s\S]*?foreground: '#e6e6e6',[\s\S]*?\}\)/,
    'the xterm palette is a fixed dark constant, not the theme tokens')
  assert.match(client, /\.wsm-terminalPane\{position:absolute;inset:0;box-sizing:border-box;padding:8px;background:#101014\}/,
    'only the terminal screen area is pinned to the dark background')
  assert.doesNotMatch(client, /terminalPalette\(/, 'no code path reads theme colors for the terminal screen')
  assert.match(client, /term\.options\.theme = \{ \.\.\.TERMINAL_PALETTE \}/, 'both mount and theme changes apply the fixed palette')
  assert.doesNotMatch(client, /wsm-terminalDock\{[^}]*max-width/, 'no card cap: the panel is full width')
  assert.match(client, /\.wsm-terminalDock\[data-open='false'\]\{display:none\}/, 'minimizing hides the seat content, so the row reserves no space')
  assert.match(client, /return h\('section', \{\s*className: 'wsm-terminalDock',\s*'data-open': open \? 'true' : 'false',/,
    'the panel is the seat\'s only content')
  assert.match(client, /\.wsm-terminalBody\{position:relative;flex:none;height:var\(--wsm-terminal-height,320px\)/,
    'the body height is a custom property the component sets')
  assert.match(client, /style: \{ '--wsm-terminal-height': `\$\{height\}px` \}/, 'the rendered height is the clamped preference')
  assert.match(client, /\.wsm-terminalResizer\{[^}]*height:8px;[^}]*cursor:row-resize;[^}]*touch-action:none/, 'the top edge is a drag handle')
  assert.match(client, /role: 'separator',\s*\n\s*'aria-orientation': 'horizontal',\s*\n\s*'aria-label': t\('terminal\.resize'\),/,
    'the handle is a named horizontal separator')
  assert.match(client, /'aria-valuemin': TERMINAL_DOCK_MIN_HEIGHT,\s*\n\s*'aria-valuemax': Number\.isFinite\(max\) \? max : undefined,\s*\n\s*'aria-valuenow': height,/,
    'the separator exposes its range')
  assert.doesNotMatch(client, /wsm-terminalFooter/, 'no footer: status and Minimize live in the header')
  assert.match(client, /\.wsm-terminalHeader\{[^}]*height:36px;/, 'the header is one compact row')
  assert.match(client, /const launcherLabel = open\s*\n\s*\? t\('terminal\.minimize'\)/, 'the open dock turns the launcher into its minimize control')
  assert.match(client, /: unreadCount === 0\s*\n\s*\? t\('terminal\.open'\)/, 'the launcher has a localized label')
  assert.match(client, /'data-open': open \? 'true' : 'false',/, 'the launcher stays mounted and switches its pressed state with the dock')
  assert.match(client, /onClick: \(\) => \{\s*if \(!open\) \{\s*terminal\.open\(\)\s*return\s*\}\s*(?:\/\/[^\n]*\n\s*)*launcherFocus\.pending = true\s*terminal\.minimize\(\)\s*\},/,
    'clicking the launcher toggles the dock and hands focus back to the button')
  assert.match(client, /\.wsm-terminalScreen\{width:100%;height:100%\}/, 'each pane has a full-size xterm host')
  for (const key of ['terminal.open', 'terminal.openCount', 'terminal.resize', 'terminal.resizeHint', 'terminal.resizeValue']) {
    assert.match(client, new RegExp(`'${key.replace('.', '\\.')}'`), `${key} is localized`)
  }
})

test('output polling resets on first attach and on a truncated read', () => {
  assert.match(client, /const truncated = result\.truncated === true\s*\n\s*const reset = record\.seeded === false \|\| truncated/,
    'the pane resets its screen when the retained tail starts mid-stream')
  assert.match(client, /if \(event\.reset\) \{\s*term\.reset\(\)\s*setTruncated\(event\.truncated === true\)\s*\}/,
    'xterm is reset before the replayed tail and the pane learns about truncation')
  assert.match(client, /call\('terminal\.read', \{ id: record\.id, cursor: record\.cursor \}\)/, 'reads continue behind a cursor')
  assert.match(client, /record\.cursor = 0\s*\n\s*record\.seeded = false/,
    'a remounted pane replays from the Host buffer')
  assert.match(client, /void require\.async|require\.async\('\.\/client\.terminal\.js'\)/, 'the client lazily loads the xterm chunk')
})

test('minimizing pauses output polling without touching the Host terminals', () => {
  assert.match(client, /if \(disposed \|\| !opened \|\| record\.timer !== null \|\| record\.pumping \|\| record\.done \|\| record\.subscribers\.size === 0\) return/,
    'no poll is scheduled while the dock is minimized')
  assert.match(client, /const minimize = \(\) => \{[\s\S]*?opened = false[\s\S]*?clearTimeout\(record\.timer\)[\s\S]*?\n      \}/,
    'minimizing clears the pending poll timers')
  const open = client.match(/\/\*\* Show the dock, restoring Host terminals that predate this page\. \*\/\n      const open = \(\) => \{([\s\S]*?)\n      \}/)
  assert.ok(open, 'the source exposes an open operation')
  assert.match(open[1], /for \(const record of records\.values\(\)\) kick\(record\)/, 'opening resumes every subscribed tab')
  assert.doesNotMatch(open[1] + client.match(/const minimize = \(\) => \{([\s\S]*?)\n      \}/)[1],
    /terminal\.close/, 'neither operation closes a Host terminal')
})

test('the dock is not modal: nothing is made inert, Tab roams, and the chord and Escape are the exits', () => {
  assert.doesNotMatch(client, /setAttribute\('inert'|hasAttribute\('inert'\)/, 'the application root is never made inert')
  assert.doesNotMatch(client, /'aria-modal': 'true'/, 'the dock is not announced as a modal dialog')
  assert.doesNotMatch(client, /event\.key !== 'Tab' \|\| event\.defaultPrevented\) return/, 'no Tab focus trap remains')
  assert.match(client, /className: 'wsm-terminalDock',[\s\S]*?role: 'region',\s*\n\s*'aria-labelledby': titleId,/,
    'the card is a named region')
  assert.match(client, /event\.code === 'KeyM' && event\.shiftKey\s*\n\s*&& \(event\.metaKey \|\| event\.ctrlKey\) && !event\.altKey/,
    'Ctrl/⌘+Shift+M toggles the dock')
  assert.match(client, /if \(target instanceof Element && target\.closest\('\[role="dialog"\]\[aria-modal="true"\]'\) !== null\) return/,
    'a native modal dialog keeps its own keys')
  assert.match(client, /if \(target instanceof Element && target\.closest\('\.wsm-terminalDock'\) !== null\) \{\s*launcherFocus\.pending = true\s*\}/,
    'the chord gives the launcher focus only when it hid the focused dock')
  assert.match(client, /if \(!\(target instanceof Element\) \|\| dock === null \|\| !dock\.contains\(target\)\) return/,
    'Escape is handled only from inside the dock')
  assert.match(client, /if \(target\.closest\('\.xterm'\) !== null\) return/,
    'Escape stays with the shell while the xterm screen has focus')
  assert.match(client, /window\.addEventListener\('keydown', onKeyDown, true\)/, 'the exits run before xterm sees the key')
  assert.match(client, /'aria-keyshortcuts': 'Control\+Shift\+M Meta\+Shift\+M'/, 'the controls advertise the chord')
})

test('a dock that mounts already open leaves focus alone; a real open or a new tab focuses the pane', () => {
  assert.match(client, /const wasOpenRef = useRef\(open\)/, 'the mount state counts as "already open"')
  assert.match(client, /const wasActiveRef = useRef\(active\)\s*const wasVisibleRef = useRef\(visible\)/,
    'a pane\'s mount is never a focus transition')
  assert.match(client, /if \(visible && active && tab\.state === 'running' && \(autoFocus \|\| activated \|\| shown\)\) term\.focus\(\)/,
    'focus follows an explicit request or a transition, never a bare mount')
  assert.match(client, /if \(!open \|\| wasOpen\) return undefined\s*autoFocusRef\.current = true/,
    'opening the dock from its launcher asks the pane for focus')
  assert.match(client, /autoFocus: autoFocusRef\.current/, 'the pane learns the request through a prop')
})

test('the dock is global: no Session binding, no Conversation DOM marks, nothing embedded to guard against', () => {
  assert.doesNotMatch(client, /data-conversation-|data-composer-seat|embedded/i, 'it reads nothing from the Conversation')
  assert.match(client, /function useTerminalDockHeight\(open\)/, 'the height hook depends on the open flag alone')
  assert.match(client, /window\.addEventListener\('resize', measure\)\s*const visual = window\.visualViewport\s*visual\?\.addEventListener\('resize', measure\)/,
    'the ceiling follows the window, not any column')
})

test('the dock height is remembered, clamped, and bounded by the room the columns keep', () => {
  const constants = ['TERMINAL_DOCK_HEIGHT', 'TERMINAL_DOCK_MIN_HEIGHT', 'TERMINAL_DOCK_COLUMNS_SHARE', 'TERMINAL_DOCK_COLUMNS_MIN_ROOM', 'TERMINAL_HEIGHT_KEY']
    .map(name => client.match(new RegExp(`^    const ${name} = .*$`, 'm'))[0])
  const storage = new Map()
  const world = (innerHeight = 800) => vm.runInNewContext(
    `${constants.join('\n')}\n${bundleFunction('readTerminalHeight')}\n${bundleFunction('rememberTerminalHeight')}\n${bundleFunction('terminalDockHeight')}\n${bundleFunction('terminalDockMaxHeight')}\n({ readTerminalHeight, rememberTerminalHeight, terminalDockHeight, terminalDockMaxHeight })`,
    {
      localStorage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => { storage.set(key, String(value)) },
      },
      window: { innerHeight },
    },
  )
  let api = world()
  assert.equal(api.readTerminalHeight(), 320, 'no stored height opens at the default')
  for (const bad of ['abc', '', '10', '-5', 'NaN']) {
    storage.set('workspaceMagic.terminal.height', bad)
    assert.equal(api.readTerminalHeight(), 320, `"${bad}" is not a usable height`)
  }
  storage.set('workspaceMagic.terminal.height', '456.7')
  assert.equal(api.readTerminalHeight(), 457, 'a stored height is remembered, rounded')
  api.rememberTerminalHeight(400)
  assert.equal(storage.get('workspaceMagic.terminal.height'), '400', 'the height is persisted for the next load')

  assert.equal(api.terminalDockHeight(200, 500), 200, 'a wanted height inside the range is kept')
  assert.equal(api.terminalDockHeight(900, 500), 500, 'the ceiling wins')
  assert.equal(api.terminalDockHeight(10, 500), 120, 'the floor wins')
  assert.equal(api.terminalDockHeight(900, Number.POSITIVE_INFINITY), 900, 'no ceiling means only the floor')
  assert.equal(api.terminalDockHeight(900, 50), 120, 'a ceiling below the floor still leaves the floor')
  assert.equal(api.terminalDockHeight(250.6, 500), 251, 'heights are whole pixels')
  assert.equal(api.terminalDockHeight(Number.NaN, 500), 120, 'a non-numeric request falls to the floor')

  // 800 − max(240, 800 × 0.25 = 200): the columns keep their minimum room.
  assert.equal(api.terminalDockMaxHeight(), 560, 'a short window leaves the columns their fixed minimum room')
  api = world(1200)
  // 1200 − max(240, 300): on a tall window the columns keep a quarter.
  assert.equal(api.terminalDockMaxHeight(), 900, 'a tall window leaves the columns a quarter of it')
  api = world(300)
  // 300 − 240 = 60 is below the floor; the ceiling never drops under it.
  assert.equal(api.terminalDockMaxHeight(), 120, 'a tiny window still allows the minimum height')
  api = world(Number.NaN)
  assert.equal(api.terminalDockMaxHeight(), 320, 'an unmeasurable window falls back to the default height')
  assert.match(client, /useState\(readTerminalHeight\)/, 'the dock opens at the remembered height')
  assert.match(client, /setPreferred\(applied\)\s*return applied/, 'a resize applies and reports the clamped height')
})

test('the resize handle drags with window listeners, restores the body cursor, and answers the keyboard', () => {
  assert.match(client, /document\.body\.style\.cursor = 'row-resize'\s*document\.body\.style\.userSelect = 'none'/,
    'the resize cursor outlives the pointer leaving the handle')
  assert.match(client, /const \{ cursor, userSelect \} = document\.body\.style/, 'the previous body styles are captured')
  assert.match(client, /document\.body\.style\.cursor = cursor\s*document\.body\.style\.userSelect = userSelect\s*setDragging\(false\)\s*rememberTerminalHeight\(applied\)/,
    'finishing restores the body and remembers the height once')
  assert.match(client, /const move = \(moved\) => \{ applied = resize\(startHeight \+ \(startY - moved\.clientY\)\) \}/,
    'dragging upward grows the body')
  for (const type of ['pointermove', 'pointerup', 'pointercancel']) {
    assert.match(client, new RegExp(`window\\.addEventListener\\('${type}', (move|finish)\\)`), `${type} is tracked on the window`)
    assert.match(client, new RegExp(`window\\.removeEventListener\\('${type}', (move|finish)\\)`), `${type} is released`)
  }
  assert.match(client, /if \(event\.key === 'ArrowUp'\) next = height \+ TERMINAL_DOCK_KEY_STEP\s*else if \(event\.key === 'ArrowDown'\) next = height - TERMINAL_DOCK_KEY_STEP\s*else if \(event\.key === 'Home'\) next = TERMINAL_DOCK_MIN_HEIGHT\s*else if \(event\.key === 'End'\) next = Number\.POSITIVE_INFINITY\s*else return/,
    '↑/↓ step, Home/End take the extremes, other keys are left alone')
  assert.match(client, /rememberTerminalHeight\(resize\(next\)\)/, 'a keyboard resize is remembered too')
})

test('tabs expose their state and are linked to their panes; the launcher shows the unread tab count', () => {
  assert.match(client, /'aria-controls': `\$\{tabBaseId\}-panel-\$\{tab\.id\}`/, 'each tab controls its pane')
  assert.match(client, /'aria-labelledby': labelId/, 'each pane is named by its tab')
  assert.match(client, /'aria-controls': `\$\{tabBaseId\}-panel-\$\{tab\.id\}`,\s*\n\s*'aria-label': tabLabel,/, 'the tab name includes its running state')
  assert.doesNotMatch(client, /title: tabLabel/, 'the browser tooltip does not show the status suffix')
  assert.match(client, /'terminal\.tabRunning': '',/, 'the running status line has no visible text')
  assert.equal(client.match(/'terminal\.tabRunning': '',/g)?.length, 2, 'both locales drop the running label')
  assert.match(client, /key: 'title', id: titleId, className: 'wsm-visuallyHidden' \}, t\('terminal\.title'\)/,
    'the header title stays available to screen readers without being drawn')
  assert.match(client, /'aria-label': t\('terminal\.closeTabNamed', \{ name: tab\.title \}\)/, 'close buttons name their tab')
  assert.match(client, /role: 'status',\s*\n\s*'aria-live': 'polite',\s*\n\s*\}, status\)/, 'status changes are announced')
  assert.match(client, /className: 'wsm-terminalLauncherCount'/, 'the launcher carries the unread count')
  assert.match(client, /'data-state': launcherState \?\? undefined/, 'the launcher reflects failed and running tabs')
  assert.match(client, /t\('terminal\.openCount', \{ count: unreadCount \}\)/, 'the launcher label names the unread count')
  assert.match(client, /unreadCount === 0 \? null : h\('span'/, 'read tabs produce no count badge')
  assert.match(client, /className: 'wsm-terminalNotice', role: 'status' \}, t\('terminal\.truncated'\)/,
    'a truncated replay leaves a notice in the pane')
  assert.match(client, /reconnecting\.includes\(activeTab\.id\)\) status = t\('terminal\.reconnecting'\)/,
    'a stalled read is reported in the status line')
  assert.match(client, /if \(creatingRef\.current\) return/, 'a create in flight ignores further clicks')
})

test('double-clicking unused tab-strip space creates a terminal without hijacking tab controls', () => {
  assert.match(client, /const onTabStripDoubleClick = \(event\) => \{\s*if \(event\.target !== event\.currentTarget \|\| chunk === null \|\| creatingRef\.current\) return\s*event\.preventDefault\(\)\s*event\.stopPropagation\(\)\s*void createTab\(\)/,
    'only the tab strip itself creates, while loading or another create suppresses the gesture')
  assert.match(client, /className: 'wsm-terminalTabs',[\s\S]*?role: 'tablist',[\s\S]*?onDoubleClick: onTabStripDoubleClick,/,
    'the blank flex space beside the tabs handles a double-click')
})

test('terminal tabs expose close, close-others and close-all through the shared context menu', () => {
  assert.match(client, /kind: 'workspace-magic\.terminal-tab',\s*\n\s*value: \{ id: tab\.id, ids: terminal\.store\.getSnapshot\(\)\.tabs\.map\(entry => entry\.id\) \},/,
    'the menu captures the clicked tab and its sibling ids when it opens')
  assert.match(client, /target: 'workspace-magic\.terminal-tab',[\s\S]*?observe: \(\) => \[terminal\.store, ctx\.locale\]/,
    'the menu follows tab closures while it is open')
  assert.match(client, /id: 'close',[\s\S]*?label: t\('terminal\.closeTab'\),[\s\S]*?run: async \(\) => \{ await closeTerminalTab\(id\) \}/,
    'the clicked tab can be closed directly')
  assert.match(client, /id: 'close-others',[\s\S]*?label: t\('terminal\.closeOtherTabs'\),[\s\S]*?disabled: !exists \|\| others\.length === 0,[\s\S]*?run: async \(\) => \{[\s\S]*?terminal\.activate\(id\)/,
    'close others reveals and retains the clicked tab, including a background tab')
  assert.match(client, /await Promise\.all\(others\.map\(closeTerminalTab\)\)/,
    'close others skips the clicked id and does not serialize slow process exits')
  assert.match(client, /id: 'close-all',[\s\S]*?label: t\('terminal\.closeAllTabs'\),[\s\S]*?await Promise\.all\(ids\.map\(closeTerminalTab\)\)/,
    'close all starts every terminal close without waiting for its predecessor')
  assert.match(client, /onClick: \(\) => \{ terminal\.activate\(tab\.id\) \},\s*\.\.\.getTriggerProps\(\(\) => \(\{[\s\S]*?onKeyDown: event => \{ onTabKeyDown\(event, index\) \}/,
    'the tab label supports right-click and Shift+F10 without losing arrow navigation')
})

test('the generated chunk registers itself and exports the xterm renderer', () => {
  assert.doesNotMatch(chunkSource, /sourceMappingURL=/, 'no dangling source map reference')
  assert.doesNotMatch(chunkSource, /props\.react_jsx_runtime|__ModuleLoader__.*require\('react'\)/, 'the renderer has no React dependency of its own')
  let registration
  const context = {
    window: {
      __ModuleLoader__: {
        load(entry) { registration = entry },
      },
      addEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
    console,
    setTimeout,
    clearTimeout,
    performance,
    queueMicrotask,
    Promise,
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
      platform: 'MacIntel',
      language: 'en-US',
      languages: ['en-US'],
      vendor: 'Google Inc.',
    },
    document: {
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, getContext: () => null }),
      documentElement: { style: {} },
      body: { style: {} },
      head: { appendChild() {} },
      addEventListener() {},
      querySelector: () => null,
      createTextNode: () => ({}),
    },
  }
  vm.runInNewContext(chunkSource, context, { filename: 'client.terminal.js' })
  assert.equal(registration?.id, 'dsh-workspace-magic')
  assert.equal(registration?.chunk, 'client.terminal.js')
  const exports = registration.factory(() => {})
  assert.equal(typeof exports.Terminal, 'function', 'Terminal constructor is exported')
  assert.equal(typeof exports.FitAddon, 'function', 'FitAddon constructor is exported')
  assert.match(exports.css, /\.xterm\b/, 'the xterm stylesheet travels with the chunk')
})

/** Run the browser-side terminal source against a scripted Host transport. */
function terminalSourceHarness(respond) {
  const calls = []
  const call = async (op, payload) => {
    calls.push({ op, payload })
    return respond(op, payload)
  }
  const declaration = client.match(/^    const TERMINAL_WRITE_LIMIT = .*$/m)
  assert.ok(declaration, 'the write chunk limit is declared')
  const world = vm.runInNewContext(
    `const TERMINAL_WRITE_LIMIT = ${declaration[0].split('=')[1]};\n${bundleFunction('createStore')}\n${bundleFunction('updateTerminalReadState')}\n${bundleFunction('terminalTabTitle')}\n${bundleFunction('createTerminalSource')}\n({ createTerminalSource })`,
    { call, setTimeout, clearTimeout, console, Promise },
  )
  const autoMinimized = []
  const source = world.createTerminalSource({ onAutoMinimize: () => { autoMinimized.push(true) } })
  return { source, calls, autoMinimized }
}

const infoOf = (id, overrides = {}) => ({
  id,
  title: id,
  cwd: '/tmp',
  state: 'running',
  cols: 80,
  rows: 24,
  pid: 1,
  createdAt: 1,
  endedAt: null,
  exitCode: null,
  signal: null,
  closed: false,
  ...overrides,
})

const tick = () => new Promise(resolve => setTimeout(resolve, 10))

test('opening lists Host terminals without auto-creating one; minimizing keeps tabs', async () => {
  const { source, calls } = terminalSourceHarness(async (op) => {
    if (op === 'terminal.list') return [infoOf('restored')]
    if (op === 'terminal.close') return { closed: true }
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  let state = source.store.getSnapshot()
  assert.equal(state.open, true)
  assert.deepEqual(Array.from(state.tabs, tab => tab.id), ['restored'], 'existing Host terminals are restored on open')
  assert.equal(source.hasSynced(), true)
  assert.equal(state.unreadCount, 0, 'the automatically selected restored tab is already on screen')

  source.minimize()
  state = source.store.getSnapshot()
  assert.equal(state.open, false)
  assert.deepEqual(Array.from(state.tabs, tab => tab.id), ['restored'], 'the tab survives minimizing')
  assert.equal(calls.some(entry => entry.op === 'terminal.close'), false, 'minimizing never closes a Host terminal')
  source.dispose()
})

test('creating a tab passes title/cwd/command through and selects the new tab', async () => {
  const { source, calls } = terminalSourceHarness(async (op, payload) => {
    if (op === 'terminal.list') return []
    if (op === 'terminal.create') return infoOf('t-new', { title: payload.title })
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  const info = await source.create({ title: 'build', cwd: '/repo', command: 'npm test' })
  assert.equal(info.id, 't-new')
  source.activate(info.id)
  const state = source.store.getSnapshot()
  assert.equal(state.open, true)
  assert.equal(state.activeId, 't-new')
  const sent = calls.find(entry => entry.op === 'terminal.create').payload
  assert.equal(sent.title, 'build')
  assert.equal(sent.cwd, '/repo')
  assert.equal(sent.command, 'npm test')
  source.dispose()
})

test('a background create adds its tab without expanding the dock, and its watcher settles once', async () => {
  const created = []
  const { source, calls } = terminalSourceHarness(async (op, payload) => {
    if (op === 'terminal.list') return [...created]
    if (op === 'terminal.create') {
      const info = infoOf(payload.title, { title: payload.title })
      created.push(info)
      return info
    }
    if (op === 'terminal.read') return { terminal: infoOf(payload.id), output: '', cursor: 0, truncated: false }
    if (op === 'terminal.close') return { closed: true }
    throw new Error(`unexpected ${op}`)
  })

  // A background run lands in a minimized dock: no expansion, no selection.
  const info = await source.create({ title: 'deploy', background: true })
  assert.equal(calls.find(entry => entry.op === 'terminal.create').payload.background, true,
    'the background flag travels to the Host payload untouched by the source')
  let state = source.store.getSnapshot()
  assert.deepEqual(Array.from(state.tabs, tab => tab.title), ['deploy'], 'the background tab joins the tab bar')
  assert.equal(state.open, false, 'the dock stays minimized')
  // No tab was on screen yet, so the newest tab is what the dock will show
  // when the person later expands it — the same tab a plain `open` would pick.
  assert.equal(state.activeId, 'deploy', 'the background tab is only pre-selected, never shown')
  assert.equal(state.unreadCount, 1, 'a hidden new tab is one unread event')
  // Expand the dock: its pre-selected tab is now visible and therefore read.
  source.open()
  assert.equal(source.store.getSnapshot().unreadCount, 0)

  // A foreground create still expands and selects, as it always did.
  const foreground = await source.create({ title: 'build' })
  state = source.store.getSnapshot()
  assert.equal(state.open, true, 'a foreground create expands the dock')
  assert.equal(state.activeId, foreground.id, 'a foreground create selects its tab')
  assert.equal(state.unreadCount, 0, 'opening the selected tab reads its new-tab event')

  // With the dock already open, a background create keeps the current view:
  // the tab joins the bar, the selection does not move.
  const second = await source.create({ title: 'deploy 2', background: true })
  state = source.store.getSnapshot()
  assert.equal(state.open, true, 'an open dock is not closed by a background create')
  assert.equal(state.activeId, foreground.id, 'a background create never steals the selection')
  assert.equal(state.unreadCount, 1, 'another hidden new tab adds exactly one to the count')
  assert.deepEqual(Array.from(state.tabs, tab => tab.title), ['deploy', 'build', 'deploy 2'],
    'background tabs keep Host order in the bar')

  // One watcher, one settlement: closing each watched tab reports exactly
  // once, including the foreground tab the registry also knows about.
  const outcomes = []
  const stop = source.watchExit(info.id, reason => { outcomes.push(reason) })
  stop()
  source.watchExit(info.id, reason => { outcomes.push(reason) })
  source.watchExit(second.id, reason => { outcomes.push(reason) })
  source.watchExit(foreground.id, reason => { outcomes.push(reason) })
  await source.close(info.id)
  await source.close(second.id)
  await source.close(foreground.id)
  assert.deepEqual(outcomes, ['closed', 'closed', 'closed'],
    'each watcher fires exactly once with how its tab ended')
  source.dispose()
  assert.deepEqual(outcomes, ['closed', 'closed', 'closed'], 'dispose does not refire a settled watcher')
})

test('a settle poll reports the exit without ever reading the tab output', async () => {
  let state = 'running'
  const ops = []
  const { source } = terminalSourceHarness(async (op, payload) => {
    ops.push(op)
    if (op === 'terminal.list') return [infoOf(payload?.id ?? 'bg', { state })]
    if (op === 'terminal.create') return infoOf('bg')
    throw new Error(`unexpected ${op}`)
  })
  const info = await source.create({ title: 'bg', background: true })
  const settled = []
  const stop = source.watchSettled(info.id, detail => { settled.push(detail) })

  // Still running: the poll keeps ticking without a verdict.
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(settled, [], 'a running process settles nothing')
  assert.ok(ops.includes('terminal.list'), 'the poll rides the cheap Host list')

  // The process exits; the next tick reports the settled facts, and no
  // terminal.read ever ran — the dock stays silent, the tab keeps its output.
  state = 'exited'
  await new Promise(resolve => setTimeout(resolve, 1_200))
  assert.equal(settled.length, 1, 'the settled facts arrive once')
  assert.equal(settled[0].state, 'exited')
  assert.equal(ops.includes('terminal.read'), false, 'no output read is spent on a minimized dock')

  stop()
  state = 'running'
  await tick()
  assert.equal(settled.length, 1, 'a stopped poll keeps ticking without reporting')
  source.dispose()
})

test('the reading projection counts a hidden tab once and clears only the viewed tab', () => {
  const update = vm.runInNewContext(`${bundleFunction('updateTerminalReadState')}; updateTerminalReadState`)
  const record = { cursor: 10, readCursor: 0, unread: false }
  assert.equal(update(record, true, true), false, 'visible new output creates no reminder')
  assert.deepEqual({ ...record }, { cursor: 10, readCursor: 10, unread: false })

  record.cursor = 20
  assert.equal(update(record, false, true), true, 'hidden output becomes one unread tab')
  assert.equal(record.unread, true)
  record.cursor = 30
  assert.equal(update(record, false, true), false, 'more hidden output stays one unread tab')
  assert.equal(record.unread, true)
  assert.equal(update(record, true, false), true, 'viewing the tab acknowledges it')
  assert.equal(record.unread, false)
  assert.equal(record.readCursor, 30)
  record.cursor = 30
  assert.equal(update(record, false, false, true), true, 'a completion without output still counts')
})

test('a hidden tab completion counts once and opening it clears the reminder', async () => {
  let closed = false
  const { source } = terminalSourceHarness(async (op, payload) => {
    if (op === 'terminal.list') return [infoOf('a', { state: closed ? 'exited' : 'running', closed })]
    if (op === 'terminal.create') return infoOf('a')
    if (op === 'terminal.read') {
      return {
        terminal: infoOf('a', { state: closed ? 'exited' : 'running', closed }),
        output: closed ? 'done' : '', cursor: payload.cursor + (closed ? 4 : 0), truncated: false,
      }
    }
    throw new Error(`unexpected ${op}`)
  })
  await source.create({ title: 'background', background: true })
  assert.equal(source.store.getSnapshot().unreadCount, 1, `a new background tab is unread: ${JSON.stringify(source.store.getSnapshot())}`)
  source.open()
  await tick()
  const unsubscribeA = source.subscribe('a', () => {})
  await tick()
  assert.equal(source.store.getSnapshot().unreadCount, 0, 'opening the selected tab reads its new-tab event')
  closed = true
  source.minimize()
  await new Promise(resolve => setTimeout(resolve, 1_100))
  assert.equal(source.store.getSnapshot().unreadCount, 1, 'a completion arriving while minimized is unread')
  source.open()
  await tick()

  source.minimize()
  source.open()
  assert.equal(source.store.getSnapshot().unreadCount, 0, 'opening the selected completed tab reads it')
  unsubscribeA()
  source.dispose()
})

test('a subscription replays the tail and resets on a truncated read', async () => {
  let reads = 0
  const { source } = terminalSourceHarness(async (op) => {
    if (op === 'terminal.list') return []
    if (op === 'terminal.create') return infoOf('t1')
    if (op === 'terminal.read') {
      reads += 1
      return {
        terminal: infoOf('t1'),
        output: reads === 1 ? 'first tail' : 'newer tail',
        cursor: reads * 10,
        truncated: reads > 1,
      }
    }
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  await source.create({ title: 'one' })
  const tab = source.store.getSnapshot().tabs[0]
  const events = []
  const unsubscribe = source.subscribe(tab.id, event => { events.push(event) })
  await tick()
  assert.equal(events.length, 1)
  assert.equal(events[0].reset, true, 'the first event clears the pane before replay')
  assert.equal(events[0].output, 'first tail')

  source.activate(tab.id)
  await tick()
  assert.equal(events.length, 2)
  assert.equal(events[1].reset, true, 'a truncated read clears the pane before the surviving tail')
  assert.equal(events[1].output, 'newer tail')

  unsubscribe()
  source.dispose()
})

test('closing a tab terminates its Host terminal and selects a neighbour', async () => {
  const { source, calls } = terminalSourceHarness(async (op, payload) => {
    if (op === 'terminal.list') return [infoOf('a'), infoOf('b'), infoOf('c')]
    if (op === 'terminal.close') return { closed: true }
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  source.activate('b')
  await source.close('b')
  assert.deepEqual(Array.from(source.store.getSnapshot().tabs, tab => tab.id), ['a', 'c'])
  assert.equal(source.store.getSnapshot().activeId, 'c', 'the following tab becomes active')
  assert.ok(calls.some(entry => entry.op === 'terminal.close' && entry.payload.id === 'b'))
  await source.close('c')
  assert.equal(source.store.getSnapshot().activeId, 'a', 'closing the last tab falls back to the previous one')
  assert.equal(source.store.getSnapshot().open, true, 'surviving tabs keep the dock open')
  await source.close('a')
  assert.equal(source.store.getSnapshot().tabs.length, 0)
  assert.equal(source.store.getSnapshot().activeId, null)
  assert.equal(source.store.getSnapshot().open, false, 'closing the final tab hides the dock')
  source.dispose()
})

test('close-others retains the clicked tab and close-all terminates every captured terminal', async () => {
  let closed = []
  const { source, calls } = terminalSourceHarness(async (op, payload) => {
    if (op === 'terminal.list') return ['a', 'b', 'c'].filter(id => !closed.includes(id)).map(infoOf)
    if (op === 'terminal.close') { closed.push(payload.id); return { closed: true } }
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  source.activate('b')
  const ids = source.store.getSnapshot().tabs.map(tab => tab.id)
  source.activate('a')
  for (const id of ids) if (id !== 'a') await source.close(id)
  assert.deepEqual(Array.from(source.store.getSnapshot().tabs, tab => tab.id), ['a'], 'only the clicked tab remains')
  assert.equal(source.store.getSnapshot().activeId, 'a')
  assert.deepEqual(closed, ['b', 'c'], 'every other terminal is closed exactly once')

  await source.close('a')
  assert.equal(source.store.getSnapshot().tabs.length, 0)
  assert.equal(source.store.getSnapshot().open, false)
  assert.deepEqual(calls.filter(call => call.op === 'terminal.close').map(call => call.payload.id), ['b', 'c', 'a'])
  source.dispose()
})

test('the dock hides when its last tab disappears through sync, but an explicit empty open stays open', async () => {
  let listed = [infoOf('only')]
  const { source, autoMinimized } = terminalSourceHarness(async (op) => {
    if (op === 'terminal.list') return listed
    if (op === 'terminal.close') return { closed: false }
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  assert.equal(source.store.getSnapshot().open, true)

  listed = []
  source.open()
  await tick()
  assert.equal(source.store.getSnapshot().tabs.length, 0)
  assert.equal(source.store.getSnapshot().open, false, 'a remote close of the final tab hides this dock too')
  assert.equal(autoMinimized.length, 1, 'the view receives one focus hand-off opportunity for the transition')

  source.open()
  await tick()
  assert.equal(source.store.getSnapshot().open, true, 'the launcher can still deliberately open the empty state')
  await source.close('missing')
  assert.equal(source.store.getSnapshot().open, true, 'closing an unknown id does not hide an explicitly opened empty dock')
  assert.equal(autoMinimized.length, 1, 'an already empty dock does not request another hand-off')
  source.dispose()
})

test('closing the final focused tab hands focus to the launcher rather than the hidden dock', () => {
  assert.match(client, /if \(order\.length === 0 && opened\) \{\s*opened = false\s*onAutoMinimize\?\.\(\)/,
    'every automatic hide goes through the same focus hand-off')
  assert.match(client, /const terminal = createTerminalSource\(\{\s*onAutoMinimize: \(\) => \{\s*const dock = document\.querySelector\('\.wsm-terminalDock'\)\s*if \(dock !== null && dock\.contains\(document\.activeElement\)\) launcherFocus\.pending = true/,
    'the live view hands focus back only when the dock actually owned it')
  const closeTab = client.match(/const closeTerminalTab = async \(id\) => \{([\s\S]*?)\n        \}/)
  assert.ok(closeTab, 'the tab close handler is present')
  assert.doesNotMatch(closeTab[1], /hidesDock|launcherFocus\.pending = true/,
    'a late close response cannot steal focus using a stale pre-request snapshot')
})

test('a poll that races a close prunes the tab instead of marking it failed', async () => {
  // The close answer arrives before the pane's in-flight read: the Host then
  // answers that read with terminal/not-found, which must look like "the tab
  // is gone", not like a startup failure.
  let bGone = false
  const { source } = terminalSourceHarness(async (op, payload) => {
    if (op === 'terminal.list') return [infoOf('a'), infoOf('b')]
    if (op === 'terminal.close') return { closed: true }
    if (op === 'terminal.read') {
      if (payload.id === 'b') {
        if (bGone) throw Object.assign(new Error('this terminal does not exist'), { code: 'terminal/not-found' })
        return { terminal: infoOf('b'), output: '', cursor: 0, truncated: false }
      }
      return { terminal: infoOf(payload.id), output: '', cursor: 0, truncated: false }
    }
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  source.activate('b')
  const events = []
  const unsubscribe = source.subscribe('b', event => { events.push(event) })
  await tick()
  // A poll for a live id must not prune anything.
  assert.deepEqual(Array.from(source.store.getSnapshot().tabs, tab => tab.id), ['a', 'b'])

  // Now the read fails with not-found while a subscriber is mounted.
  source.subscribe('b', () => {})
  bGone = true
  await source.close('b')
  await tick()
  const state = source.store.getSnapshot()
  assert.deepEqual(Array.from(state.tabs, tab => tab.id), ['a'], 'the racing tab leaves the tab bar')
  assert.equal(state.activeId, 'a', 'the neighbour becomes active')
  assert.equal(state.tabs.find(tab => tab.id === 'b'), undefined, 'no phantom failed tab stays behind')
  assert.equal(state.reconnecting.includes('b'), false, 'the tab is not flagged as stalled')
  unsubscribe()
  source.dispose()
})

test('a not-found read with no subscriber leaves the tab bar untouched', async () => {
  // Without a subscriber the pump never runs, so nothing can prune; the list
  // sync stays the only authority for tabs.
  const { source } = terminalSourceHarness(async (op) => {
    if (op === 'terminal.list') return [infoOf('a')]
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  assert.deepEqual(Array.from(source.store.getSnapshot().tabs, tab => tab.id), ['a'])
  source.dispose()
})

test('a read rejected as unavailable still marks the tab failed, not pruned', async () => {
  const { source } = terminalSourceHarness(async (op, payload) => {
    if (op === 'terminal.list') return [infoOf('t1')]
    if (op === 'terminal.read') {
      throw Object.assign(new Error('the terminal service has shut down'), { code: 'terminal/unavailable' })
    }
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  source.subscribe('t1', () => {})
  await tick()
  const tab = source.store.getSnapshot().tabs.find(entry => entry.id === 't1')
  assert.ok(tab, 'the tab stays listed')
  assert.equal(tab.state, 'failed', 'the service failure surfaces on the tab')
  assert.equal(tab.closed, true, 'the tab stops polling')
  source.dispose()
})

test('writing splits at the Host cap and never splits a surrogate pair', async () => {
  const sent = []
  const { source } = terminalSourceHarness(async (op, payload) => {
    if (op === 'terminal.list') return [infoOf('t1')]
    if (op === 'terminal.write') { sent.push(payload.data); return { ok: true } }
    if (op === 'terminal.read') return { terminal: infoOf('t1'), output: '', cursor: 0, truncated: false }
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  const text = 'a'.repeat(64 * 1024 - 1) + '😀' + 'b'.repeat(64 * 1024)
  assert.equal(await source.write('t1', text), true)
  assert.equal(sent.join(''), text, 'every code unit arrives exactly once')
  assert.ok(sent.every(chunk => chunk.length <= 64 * 1024), 'each request respects the Host write cap')
  assert.ok(sent.every(chunk => !/^[\uDC00-\uDFFF]/.test(chunk)), 'no chunk starts with a lone low surrogate')
  source.dispose()
})

test('resize only reaches the Host when the size changes or fails to apply', async () => {
  const resizes = []
  let failNext = false
  const { source } = terminalSourceHarness(async (op, payload) => {
    if (op === 'terminal.list') return [infoOf('t1')]
    if (op === 'terminal.resize') {
      resizes.push([payload.cols, payload.rows])
      if (failNext) { failNext = false; throw new Error('resize failed') }
      return { terminal: infoOf('t1', { cols: payload.cols, rows: payload.rows }) }
    }
    if (op === 'terminal.read') return { terminal: infoOf('t1'), output: '', cursor: 0, truncated: false }
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  await source.resize('t1', 100, 30)
  await source.resize('t1', 100, 30)
  await source.resize('t1', 5000, -3)
  assert.deepEqual(resizes, [[100, 30], [500, 1]], 'dimensions are clamped and duplicates are dropped')
  failNext = true
  await source.resize('t1', 120, 40)
  await source.resize('t1', 120, 40)
  assert.equal(resizes.length, 4, 'a failed resize is retried on the next fit')
  source.dispose()
})

test('disposing stops browser pumps without closing Host terminals', async () => {
  const calls = []
  const { source } = terminalSourceHarness(async (op) => {
    calls.push(op)
    if (op === 'terminal.list') return [infoOf('t1')]
    if (op === 'terminal.close') throw new Error('dispose must not close Host terminals')
    if (op === 'terminal.read') return { terminal: infoOf('t1'), output: '', cursor: 0, truncated: false }
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  source.subscribe('t1', () => {})
  await tick()
  source.dispose()
  assert.equal(calls.includes('terminal.close'), false)
  source.dispose()
})

test('no read reaches the Host while minimized; opening resumes from the saved cursor', async () => {
  const reads = []
  let closed = false
  const { source } = terminalSourceHarness(async (op, payload) => {
    if (op === 'terminal.list') return [infoOf('t1')]
    if (op === 'terminal.read') {
      reads.push(payload.cursor)
      return { terminal: infoOf('t1', { closed }), output: '', cursor: payload.cursor, truncated: false }
    }
    if (op === 'terminal.close') throw new Error('minimize must not close the Host terminal')
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  source.subscribe('t1', () => {})
  await tick()
  await tick()
  assert.ok(reads.length >= 1, 'the open overlay polls')
  source.minimize()
  const paused = reads.length
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(reads.length, paused, 'no poll runs while minimized')
  assert.equal(closed, false)

  source.open()
  await tick()
  assert.ok(reads.length > paused, 'opening resumes polling')
  source.dispose()
})

test('a create dedupes its title against the tabs the Host already has', async () => {
  const { source, calls } = terminalSourceHarness(async (op, payload) => {
    if (op === 'terminal.list') return [infoOf('a', { title: 'build' }), infoOf('b', { title: 'build 2' })]
    if (op === 'terminal.create') return infoOf('c', { title: payload.title })
    throw new Error(`unexpected ${op}`)
  })
  const info = await source.create({ title: 'build' })
  assert.equal(info.title, 'build 3', 'the title is made unique after the list is known')
  assert.equal(calls.find(entry => entry.op === 'terminal.create').payload.title, 'build 3')
  source.dispose()
})

test('a foreground execution opens immediately while its list and PTY are still starting', async () => {
  let releaseList
  let releaseCreate
  let listCalls = 0
  const { source } = terminalSourceHarness(async (op) => {
    if (op === 'terminal.list') {
      listCalls += 1
      return new Promise(resolve => { releaseList = resolve })
    }
    if (op === 'terminal.create') {
      return new Promise(resolve => { releaseCreate = resolve })
    }
    throw new Error(`unexpected ${op}`)
  })

  const first = source.create({ title: 'build' })
  let state = source.store.getSnapshot()
  assert.equal(state.open, true, 'the panel opens synchronously, before either Host request settles')
  assert.equal(state.starting, 1, 'the panel can show startup instead of looking frozen')
  assert.equal(state.tabs.length, 0, 'no fake terminal or output is invented while the PTY starts')

  releaseList([])
  await tick()
  state = source.store.getSnapshot()
  assert.equal(state.open, true)
  assert.equal(state.starting, 1, 'the startup state survives the list-to-create hand-off')
  releaseCreate(infoOf('first'))
  await first
  state = source.store.getSnapshot()
  assert.equal(state.starting, 0)
  assert.equal(state.activeId, 'first')

  // Once the Host list is known, another execution goes straight to PTY
  // creation instead of waiting for a redundant terminal.list round trip.
  const second = source.create({ title: 'build' })
  await tick()
  assert.equal(listCalls, 1, 'an already-synced source does not list again before creating')
  releaseCreate(infoOf('second'))
  await second
  assert.equal(source.store.getSnapshot().starting, 0)
  source.dispose()
})

test('a failed read is reported until the next read succeeds', async () => {
  let fail = true
  const { source } = terminalSourceHarness(async (op) => {
    if (op === 'terminal.list') return [infoOf('t1')]
    if (op === 'terminal.read') {
      if (fail) throw new Error('connection reset')
      return { terminal: infoOf('t1'), output: '', cursor: 1, truncated: false }
    }
    throw new Error(`unexpected ${op}`)
  })
  source.open()
  await tick()
  const events = []
  source.subscribe('t1', event => { events.push(event) })
  await tick()
  assert.deepEqual(Array.from(source.store.getSnapshot().reconnecting), ['t1'], 'the stalled tab is flagged')
  fail = false
  source.open()
  await tick()
  await tick()
  assert.equal(source.store.getSnapshot().reconnecting.length, 0, 'the flag clears once a read lands')
  source.dispose()
})

/** Run the launcher anchor hook against a minimal fake of the native header. */
function launcherAnchorWorld({
  labelWidth = 0, expanded = false, touch = false, offscreen = false,
} = {}) {
  const rect = (left, top, width, height) => ({ left, top, right: left + width, bottom: top + height, width, height })
  const button = {
    getBoundingClientRect: () => rect(200, 20, 28, 28),
    getAttribute: () => (expanded ? 'true' : 'false'),
  }
  const input = { tabIndex: expanded ? 0 : -1, parentElement: { querySelector: () => button } }
  const label = { getBoundingClientRect: () => rect(12, 20, labelWidth, 20) }
  const header = {
    getBoundingClientRect: () => (offscreen ? rect(-280, 232, 268, 36) : rect(0, 12, 280, 44)),
    querySelector: (selector) => (selector === 'input[type="text"]' ? input : selector === ':scope > span' ? label : null),
  }
  const corner = { getBoundingClientRect: () => rect(1100, 11, 28, 28) }
  const opener = { getBoundingClientRect: () => rect(12, 11, 28, 28) }
  const observed = { resize: [], mutation: [], listeners: [] }
  class FakeResizeObserver { observe(target) { observed.resize.push(target) } unobserve() {} disconnect() { observed.resize.push('disconnect') } }
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback }
    observe(target, options) { observed.mutation.push({ target, options }) }
    disconnect() { observed.mutation.push('disconnect') }
  }
  const anchors = []
  const cleanups = []
  const constants = [
    'TERMINAL_LAUNCHER_SIZE', 'TERMINAL_LAUNCHER_GAP', 'TERMINAL_LAUNCHER_FOLLOW_FRAMES',
    'TERMINAL_LAUNCHER_ANIMATION_FRAMES', 'TERMINAL_LAUNCHER_TOUCH_SETTLE_MS', 'TERMINAL_HEADER_BUTTON',
    'TERMINAL_LAUNCHER_TOUCH_SIZE',
  ]
    .map(name => client.match(new RegExp(`^    const ${name} = .*$`, 'm'))[0])
  const world = vm.runInNewContext(
    `${constants.join('\n')}\n${bundleFunction('terminalLauncherTouchDevice')}\n${bundleFunction('terminalLauncherTouchAnchor')}\n${bundleFunction('useTerminalLauncherAnchor')}\n({ useTerminalLauncherAnchor })`,
    {
      useState: initial => [initial, value => { anchors.push(value) }],
      useEffect: effect => { cleanups.push(effect()) },
      ResizeObserver: FakeResizeObserver,
      MutationObserver: FakeMutationObserver,
      Element: class {},
      document: {
        body: {},
        querySelector: (selector) => {
          if (selector === '[data-sidebar-workspace-header]') return offscreen ? header : header
          if (selector === '[data-sidebar-right-expand], [data-sidebar-right-toggle]') return touch ? corner : null
          if (selector === '[data-sidebar-opener]') return touch ? opener : null
          if (selector === '[data-sidebar-drawer]:not([data-sidebar-collapsed])') return null
          return null
        },
      },
      window: {
        innerWidth: 1200,
        innerHeight: 800,
        matchMedia: () => ({ matches: touch }),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
        addEventListener: (type, handler) => { observed.listeners.push([type, handler]) },
        removeEventListener() {},
        visualViewport: null,
      },
    },
  )
  return { world, observed, anchors, cleanups, header, button, rect }
}

test('the launcher anchor hook installs its observers and measures the search button', () => {
  const { world, observed, anchors, cleanups, header, button } = launcherAnchorWorld()
  world.useTerminalLauncherAnchor(true)
  // An effect that references a callback before its declaration throws here.
  assert.equal(anchors.length, 1)
  assert.deepEqual({ ...anchors[0] }, { left: 200 - 28 - 4, top: 20 + (28 - 28) / 2 }, 'the launcher sits 4px left of the 28px search button')
  assert.ok(observed.resize.includes(header) && observed.resize.includes(button), 'header and button are size-observed')
  assert.ok(observed.mutation.some(entry => entry.target === header && entry.options.attributeFilter.includes('aria-expanded')),
    'the header subtree is observed for the expanded state')
  assert.ok(observed.mutation.every(entry => entry === 'disconnect'
    || entry.options.attributes !== true || Array.isArray(entry.options.attributeFilter) && entry.options.attributeFilter.length > 0),
    'attribute observations are limited to a named filter')
  assert.ok(observed.mutation.every(entry => entry === 'disconnect' || entry.target === header
    || !(entry.options.childList === true && entry.options.attributes === true && entry.options.subtree === true)),
    'only the header subtree is watched for children and attributes together')
  for (const cleanup of cleanups) cleanup?.()
  assert.ok(observed.resize.includes('disconnect') && observed.mutation.includes('disconnect'), 'cleanup disconnects every observer')
})

test('the launcher hides while the search field is expanded or the label leaves no room', () => {
  const expanded = launcherAnchorWorld({ expanded: true })
  expanded.world.useTerminalLauncherAnchor(true)
  assert.equal(expanded.anchors.length, 1)
  assert.equal(expanded.anchors[0], null, 'an expanded search field hides the launcher')

  const crowded = launcherAnchorWorld({ labelWidth: 190 })
  crowded.world.useTerminalLauncherAnchor(true)
  assert.equal(crowded.anchors[0], null, 'a label reaching under the launcher hides it')

  const roomy = launcherAnchorWorld({ labelWidth: 100 })
  roomy.world.useTerminalLauncherAnchor(true)
  assert.equal(roomy.anchors[0].left, 168, 'a label that ends before the launcher leaves it visible')
})

test('mobile: the phone launcher tracks the drawer and falls back beside the conversation corner', () => {
  assert.match(client, /@media \(hover:none\)\{\.wsm-terminalLauncher\{background:/,
    'the launcher shows a visible surface on touch devices with no hover')
  assert.match(client, /@media \(pointer:coarse\)\{\.wsm-terminalLauncher::after\{content:'';position:absolute;inset:-6px\}\}/,
    'the touch target grows past the 28px visual box')
  assert.match(client, /\.wsm-terminalLauncher\[data-touch='true'\]\{width:40px;height:40px;/,
    'the phone fallback is a 40px touch target')
  assert.match(client, /document\.querySelector\('\[data-sidebar-right-expand\], \[data-sidebar-right-toggle\]'\)/,
    'the phone fallback sits beside the conversation header right-panel control')
  assert.match(client, /if \(next === null && touchDevice\s*\n\s*&& document\.querySelector\('\[data-sidebar-drawer\]:not\(\[data-sidebar-collapsed\]\)'\) === null\)/,
    'the fallback waits while an open drawer is sliding in')
  assert.match(client, /if \(open\) closeSidebarDrawer\(\)/,
    'opening the dock closes an open phone drawer so the dock seat is no longer inert')
  assert.match(client, /ctx\.get\('layout'\)\?\.toggleSidebar\?\.\(\)/,
    'the drawer closes through the shell layout service, optional for minimal hosts')
  assert.match(client, /if \(headerOffscreen\) next = \{ \.\.\.terminalLauncherTouchAnchor\(\), touch: true \}/,
    'the fallback only appears when the sidebar header is truly off screen')

  const drawer = launcherAnchorWorld({ touch: true, offscreen: true })
  drawer.world.useTerminalLauncherAnchor(true)
  const anchor = drawer.anchors[0]
  assert.equal(anchor.touch, true, 'a touch device gets the larger launcher')
  assert.equal(anchor.left, 1100 - 40 - 8, 'it sits left of the conversation right-panel control')
  assert.equal(anchor.top, 11 + (28 - 40) / 2, 'vertically centered on that control')
  for (const cleanup of drawer.cleanups) cleanup?.()
})

test('mobile: xterm gets a touch scroll surface, a smaller history, and sliced replays', () => {
  assert.match(client, /const TERMINAL_SCROLLBACK_TOUCH = 800/,
    'touch devices keep a shorter xterm scrollback than the 2000-line desktop value')
  assert.match(client, /const TERMINAL_REPLAY_SLICE = 8 \* 1024/,
    'one replay slice stays small enough not to block a phone frame')
  assert.match(client, /const touch = terminalLauncherTouchDevice\(\)\s*\n\s*const term = new chunk\.Terminal\(\{[\s\S]*?scrollback: touch \? TERMINAL_SCROLLBACK_TOUCH : TERMINAL_SCROLLBACK,/,
    'the pane picks its scrollback from the touch probe')
  assert.match(client, /const detachTouchScroll = attachTouchScroll\(term, host\)[\s\S]*?detachTouchScroll\(\)/,
    'every pane removes its touch listeners with the xterm instance')
  assert.match(client, /host\.addEventListener\('touchmove', onTouchMove, \{ passive: false \}\)/,
    'the swipe handler can cancel the native scroll it replaces')
  assert.match(client, /term\.scrollLines\(Math\.round\(lines\)\)/,
    'a finger swipe moves the terminal buffer')
  assert.match(client, /if \(event\.output !== ''\) writeTerminalOutput\(term, event\.output\)/,
    'normal output goes through the same sliced writer')
  assert.match(client, /if \(event\.output !== ''\) writeTerminalOutput|const writeTerminalOutput = \(term, output\) =>/,
    'replays and live output share one writer')
  assert.match(client, /if \(term === null \|\| !latestRef\.current\.visible\) \{\s*staleRef\.current = true/,
    'hidden tabs ignore output and mark their screen stale')
  assert.match(client, /if \(!visible \|\| !ready \|\| !staleRef\.current\) return[\s\S]*?terminal\.replay\(tab\.id\)/,
    'showing a stale tab rebuilds it from the Host tail')
  assert.match(client, /const \[ready, setReady\] = useState\(visible\)/,
    'a hidden tab does not create its xterm on mount')
  assert.match(client, /\.wsm-terminalPane \.xterm\{touch-action:none\}/,
    'the xterm surface owns the touch gesture')
  assert.match(client, /@media \(pointer:coarse\)\{\.wsm-terminalPane \.xterm-helper-textarea\{font-size:16px\}\}/,
    'the hidden textarea stays 16px so iOS does not zoom to focus it')
  assert.match(client, /@media \(pointer:coarse\)\{\.wsm-terminalHeader\{height:42px;/, 'the touch header grows its controls')
  assert.match(client, /@media \(pointer:coarse\)\{\.wsm-terminalResizer\{height:16px\}\}/, 'the touch resize handle is taller')

  const constants = ['TERMINAL_REPLAY_SLICE'].map(name => client.match(new RegExp(`^    const ${name} = .*$`, 'm'))[0])
  const world = vm.runInNewContext(
    `${constants.join('\n')}\n${bundleFunction('writeTerminalOutput')}\n({ writeTerminalOutput })`,
  )
  const chunks = []
  const term = { write: text => chunks.push(text) }
  const text = `${'a'.repeat(20_000)}😀${'b'.repeat(5_000)}`
  world.writeTerminalOutput(term, text)
  assert.ok(chunks.length > 1, 'a large tail arrives in several writes')
  assert.ok(chunks.every(chunk => chunk.length <= 8 * 1024), 'no slice exceeds the replay limit')
  assert.equal(chunks.join(''), text, 'the slices concatenate to the original output')
  assert.ok(chunks.every(chunk => {
    const first = chunk.charCodeAt(0)
    return first < 0xdc00 || first > 0xdfff
  }), 'no slice starts with a lone low surrogate')
})

test('mobile: the dock ceiling follows the visual viewport so the keyboard cannot cover the terminal', () => {
  const constants = ['TERMINAL_DOCK_HEIGHT', 'TERMINAL_DOCK_MIN_HEIGHT', 'TERMINAL_DOCK_COLUMNS_SHARE', 'TERMINAL_DOCK_COLUMNS_MIN_ROOM', 'TERMINAL_HEIGHT_KEY']
    .map(name => client.match(new RegExp(`^    const ${name} = .*$`, 'm'))[0])
  const world = (innerHeight, visualHeight) => vm.runInNewContext(
    `${constants.join('\n')}\n${bundleFunction('terminalDockMaxHeight')}\n({ terminalDockMaxHeight })`,
    { window: { innerHeight, visualViewport: visualHeight === null ? null : { height: visualHeight } } },
  ).terminalDockMaxHeight()
  assert.equal(world(800, null), 560, 'without a visual viewport the window height decides')
  assert.equal(world(800, 500), 500 - 240, 'a keyboard-shrunk visual viewport is the ceiling')
  assert.equal(world(800, 900), 560, 'the visual viewport never exceeds the layout window')
  assert.match(client, /visual\?\.addEventListener\('scroll', measure\)/,
    'visual viewport scrolling also re-measures the ceiling')
})

test('the whole browser module applies and registers both terminal surfaces without a DOM', async () => {
  let entry
  const registered = []
  const registeredMenus = []
  const injected = []
  const stub = () => null
  const react = {
    createElement: stub, Fragment: Symbol('Fragment'),
    Component: class {},
    useCallback: stub, useEffect: stub, useId: stub, useLayoutEffect: stub, useMemo: stub,
    useRef: stub, useState: stub, useSyncExternalStore: stub,
  }
  const primitives = new Proxy({}, { get: (target, key) => (key === '__esModule' ? false : stub) })
  const modules = {
    react,
    'react-dom': { createPortal: stub },
    '@deepseek-ai/dsh-client-ui-primitives': primitives,
    '@deepseek-ai/dsh-client-ui-primitives/client': primitives,
  }
  const require = (name) => {
    if (name in modules) return modules[name]
    throw new Error(`unexpected module ${name}`)
  }
  require.async = async () => { throw new Error('the chunk is not loaded during apply') }
  const style = () => ({ dataset: {}, textContent: '', remove() {} })
  const opener = { getSnapshot: () => null, subscribe: () => () => {} }
  const ctx = {
    effect: (fn) => fn?.(),
    on: () => () => {},
    get: () => undefined,
    locale: { register: () => () => {}, bind: () => (key) => key },
    contextMenus: { register: (menu) => { registeredMenus.push(menu); return () => {} }, opener, open: stub, close: stub, getTriggerProps: stub },
    slots: {
      inject: (name, generate) => {
        injected.push(name)
        for (const dispose of generate()) assert.equal(typeof dispose, 'function', `${name} yields disposers`)
      },
      register: (options, Component) => {
        registered.push({
          ...options,
          Component,
          // The host adds every global standard prop to a slot's own inject
          // result; the menu bindings are one of those global props.
          inject: () => ({ useContextMenu: () => ctx.contextMenus, ...options.inject?.() }),
        })
        return () => {}
      },
    },
  }
  const document = {
    baseURI: 'http://127.0.0.1/',
    head: { appendChild: stub },
    createElement: style,
    getElementById: () => null,
    querySelector: () => null,
    body: { style: {} },
  }
  const terminals = new Map()
  const pendingCloses = new Map()
  const terminalInfo = (id) => ({
    id, title: id, cwd: '/tmp', state: 'running', cols: 80, rows: 24, pid: 1,
    createdAt: 1, endedAt: null, exitCode: null, signal: null, closed: false,
  })
  const response = (value) => ({ status: 200, ok: true, json: async () => ({ ok: true, value }) })
  vm.runInNewContext(client, {
    window: {
      __ModuleLoader__: { load(value) { entry = value } },
      addEventListener() {},
      removeEventListener() {},
    },
    document,
    localStorage: { getItem: () => null, setItem: stub },
    fetch: async (_input, init) => {
      const request = JSON.parse(init.body)
      if (request.op === 'terminal.list') return response([...terminals.keys()].map(terminalInfo))
      if (request.op === 'terminal.close') {
        return new Promise(resolve => {
          pendingCloses.set(request.id, () => {
            terminals.delete(request.id)
            resolve(response({ closed: true }))
          })
        })
      }
      return { status: 500, ok: false, json: async () => ({ ok: false, code: 'stub' }) }
    },
    URL, setTimeout, clearTimeout, console, Promise, Error, Element: class {}, Symbol,
  }, { filename: 'client.js' })
  assert.equal(entry?.id, 'dsh-workspace-magic', 'the module registers under its package id')
  const plugin = entry.factory(require)
  assert.equal(plugin.name, 'dsh-workspace-magic')
  plugin.apply(ctx)
  await new Promise(resolve => setTimeout(resolve, 20))

  const bySlot = (name) => registered.filter(item => item.name === name)
  assert.deepEqual(injected, ['contextMenu.icon', 'shell.overlay', 'shell.bottom', 'conversation.hero.options'],
    'the dock takes the frame-wide bottom seat beside the existing surfaces')
  const launcher = bySlot('shell.overlay').find(item => item.id === 'workspace-magic.terminal')
  const dock = bySlot('shell.bottom')
  assert.equal(launcher.Component.name, 'TerminalLauncher', 'the shell overlay carries the launcher')
  assert.equal(dock.length, 1)
  assert.equal(dock[0].id, undefined, 'a single seat takes no list id')
  assert.equal(dock[0].Component.name, 'TerminalDock', 'the bottom panel carries the dock')
  assert.equal(dock[0].order, undefined, 'a single seat takes no order')
  const launcherProps = launcher.inject()
  const dockProps = dock[0].inject()
  assert.equal(launcherProps.launcherFocus, dockProps.launcherFocus, 'both surfaces share one focus hand-off')
  assert.equal(launcherProps.terminal, dockProps.terminal, 'both surfaces address the same terminal source')
  assert.equal(typeof dockProps.loadTerminalChunk, 'function')
  assert.equal(typeof dockProps.hooks.terminal.getSnapshot, 'function', 'the store backs the useTerminal hook')
  assert.equal(dockProps.hooks.terminal.getSnapshot().open, false, 'the dock starts minimized')
  const menu = registeredMenus.find(item => item.target === 'workspace-magic.terminal-tab')
  assert.ok(menu, 'the terminal-tab target has its own shared-menu contribution')
  assert.equal(typeof dockProps.useContextMenu, 'function', 'the dock receives the shared pointer and keyboard trigger bindings')
  assert.deepEqual(Array.from(menu.resolve({ id: 'a', ids: ['a'] }), row => [row.id, row.disabled]),
    [['close', true], ['close-others', true], ['close-all', undefined]],
    'a tab that has already vanished cannot be closed again')

  for (const id of ['a', 'b', 'c']) terminals.set(id, terminalInfo(id))
  dockProps.terminal.open()
  await tick()
  assert.equal(dockProps.terminal.store.getSnapshot().tabs.length, 3)

  // The first PTY deliberately does not exit. The other two close requests
  // must nevertheless have started before it settles.
  const closeOthers = menu.resolve({ id: 'a', ids: ['a', 'b', 'c'] }).find(row => row.id === 'close-others')
  const closingOthers = closeOthers.run()
  await tick()
  assert.deepEqual([...pendingCloses.keys()].sort(), ['b', 'c'],
    'close others dispatches both siblings concurrently and keeps the clicked tab')
  assert.deepEqual(Array.from(dockProps.terminal.store.getSnapshot().tabs, tab => tab.id), ['a', 'b', 'c'],
    'a still-running process has not yet been removed from the tab bar')
  for (const finish of pendingCloses.values()) finish()
  await closingOthers
  await tick()
  assert.deepEqual(Array.from(dockProps.terminal.store.getSnapshot().tabs, tab => tab.id), ['a'])
  assert.equal(dockProps.terminal.store.getSnapshot().activeId, 'a')
  pendingCloses.clear()

  const closeAll = menu.resolve({ id: 'a', ids: ['a'] }).find(row => row.id === 'close-all')
  const closingAll = closeAll.run()
  await tick()
  assert.deepEqual([...pendingCloses.keys()], ['a'], 'close all also starts without a predecessor wait')
  for (const finish of pendingCloses.values()) finish()
  await closingAll
  assert.equal(dockProps.terminal.store.getSnapshot().tabs.length, 0)
  assert.equal(dockProps.terminal.store.getSnapshot().open, false)
  dockProps.terminal.dispose()
})
