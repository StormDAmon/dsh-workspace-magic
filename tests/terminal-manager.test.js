import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createTerminalManager, TerminalError } from '../src/terminal.js'

// The Host's global terminals are a thin manager over `ctx.subprocess.spawnTerminal`.
// Drive it with a recording fake PTY: the manager's cursor/truncation rules and
// its lifecycle (close, dispose, process exit) are what the browser relies on.

/** A PTY handle the test can read from and finish by hand. */
function fakeHandle(pid = 1) {
  const output = new EventEmitter()
  const handle = {
    pid,
    output,
    writes: [],
    sizes: [],
    terminated: 0,
    write: async (data) => { handle.writes.push(data) },
    resize: async (cols, rows) => { handle.sizes.push([cols, rows]) },
    terminate: async () => {
      handle.terminated += 1
      handle.exit({ exitCode: 0 })
    },
    exit: undefined,
  }
  const done = new Promise(resolve => { handle.exit = resolve })
  handle.done = done
  return handle
}

/** A subprocess provider allocating fake handles on demand. */
function fakeSubprocess(options = {}) {
  const handles = []
  const subprocess = {
    resolveExecutable: async (path) => path,
    spawnTerminal: async (spec) => {
      if (options.spawnError) throw new Error(options.spawnError)
      const handle = fakeHandle(handles.length + 1)
      handles.push({ handle, spec })
      return handle
    },
  }
  return { subprocess, handles }
}

test('create resolves the shell, defaults the dimensions, and normalizes a command', async () => {
  const { subprocess, handles } = fakeSubprocess()
  const manager = createTerminalManager(subprocess)

  const info = await manager.create({
    title: '  build  ',
    cols: 120,
    rows: 40,
    command: 'echo one\necho two',
  })
  assert.equal(info.title, 'build')
  assert.equal(info.state, 'running')
  assert.equal(info.cols, 120)
  assert.equal(info.rows, 40)
  assert.equal(info.pid, 1)
  assert.equal(handles.length, 1)
  assert.deepEqual(handles[0].spec.argv, ['/bin/sh', '-i'])
  assert.equal(handles[0].spec.cols, 120)
  // The second line arrives as a carriage return, and the command is terminated
  // with one so the shell runs it.
  assert.deepEqual(handles[0].handle.writes, ['echo one\recho two\r'])

  const fallback = await manager.create({})
  assert.equal(fallback.title, 'Terminal')
  assert.equal(fallback.cols, 80)
  assert.equal(fallback.rows, 24)

  // Out-of-range dimensions are clamped, never rejected.
  const clamped = await manager.create({ cols: 1, rows: 9999 })
  assert.equal(clamped.cols, 2)
  assert.equal(clamped.rows, 200)
  await manager.dispose()
})

test('read returns only the unseen tail and reports truncation', async () => {
  const { subprocess, handles } = fakeSubprocess()
  const manager = createTerminalManager(subprocess)
  const info = await manager.create({})
  const handle = handles[0].handle

  handle.output.emit('data', Buffer.from('hello '))
  handle.output.emit('data', Buffer.from('world'))
  const first = manager.read({ id: info.id, cursor: 0 })
  assert.equal(first.output, 'hello world')
  assert.equal(first.truncated, false)
  assert.equal(first.cursor, 2)

  const none = manager.read({ id: info.id, cursor: first.cursor })
  assert.equal(none.output, '')
  assert.equal(none.truncated, false)

  handle.output.emit('data', Buffer.from(' again'))
  const next = manager.read({ id: info.id, cursor: first.cursor })
  assert.equal(next.output, ' again')

  // More than 512 KB is retained as whole chunks; an old cursor is told the
  // beginning was dropped instead of silently returning a partial tail.
  for (let index = 0; index < 4; index += 1) handle.output.emit('data', Buffer.from('a'.repeat(200_000)))
  const older = manager.read({ id: info.id, cursor: 0 })
  assert.equal(older.truncated, true)
  assert.ok(older.output.length <= 512 * 1024)
  assert.ok(older.output.endsWith('a'.repeat(200_000)))
  assert.ok(older.cursor > next.cursor)
  await manager.dispose()
})

test('write and resize reject bad input and reach the PTY while running', async () => {
  const { subprocess, handles } = fakeSubprocess()
  const manager = createTerminalManager(subprocess)
  const info = await manager.create({})
  const handle = handles[0].handle

  await assert.rejects(manager.write({ id: info.id, data: '' }), error => error.code === 'invalid-argument')
  await assert.rejects(manager.write({ id: info.id, data: 'x'.repeat(64 * 1024 + 1) }),
    error => error.code === 'invalid-argument')
  await assert.rejects(manager.write({ id: 'missing', data: 'x' }), error => error.code === 'terminal/not-found')
  await manager.write({ id: info.id, data: 'ls\n' })
  assert.deepEqual(handle.writes, ['ls\n'])

  const resized = await manager.resize({ id: info.id, cols: 100, rows: 30 })
  assert.equal(resized.terminal.cols, 100)
  assert.equal(resized.terminal.rows, 30)
  assert.deepEqual(handle.sizes, [[100, 30]])
  // A no-op resize is not sent to the PTY.
  await manager.resize({ id: info.id, cols: 100, rows: 30 })
  assert.equal(handle.sizes.length, 1)
  await assert.rejects(manager.resize({ id: info.id, cols: 'wide', rows: 30 }),
    error => error.code === 'invalid-argument')
  await manager.dispose()
})

test('a finished process drains output, then reads stay terminal', async () => {
  const { subprocess, handles } = fakeSubprocess()
  const manager = createTerminalManager(subprocess)
  const info = await manager.create({})
  const handle = handles[0].handle

  handle.output.emit('data', Buffer.from('bye'))
  handle.exit({ exitCode: 3 })
  await Promise.resolve()
  await Promise.resolve()
  let snapshot = manager.list()[0]
  assert.equal(snapshot.state, 'exited')
  assert.equal(snapshot.closed, false, 'the output stream has not ended yet')
  assert.equal(manager.read({ id: info.id, cursor: 0 }).output, 'bye')
  handle.output.emit('end')
  snapshot = manager.list()[0]
  assert.equal(snapshot.closed, true)
  assert.equal(snapshot.exitCode, 3)
  // Output stopped ending, so the terminal can no longer accept input.
  assert.equal(manager.read({ id: info.id, cursor: 0 }).output, 'bye')
  await assert.rejects(manager.write({ id: info.id, data: 'x' }), error => error.code === 'terminal/not-running')
  await manager.dispose()
})

test('spawn failures surface as terminal/start-failed and leave no terminal behind', async () => {
  const { subprocess } = fakeSubprocess({ spawnError: 'no pty' })
  const manager = createTerminalManager(subprocess)
  await assert.rejects(manager.create({}), error => error.code === 'terminal/start-failed' && error.message.includes('no pty'))
  assert.deepEqual(manager.list(), [])

  const noSpawn = createTerminalManager({})
  await assert.rejects(noSpawn.create({}), error => error.code === 'terminal/unavailable')
})

test('close terminates, is idempotent, and dispose ends every terminal', async () => {
  const { subprocess, handles } = fakeSubprocess()
  const manager = createTerminalManager(subprocess)
  const first = await manager.create({})
  const second = await manager.create({})
  assert.deepEqual(manager.list().map(entry => entry.id), [first.id, second.id])

  assert.deepEqual(await manager.close({ id: first.id }), { closed: true })
  // Close returns immediately; the actual kill runs in the background.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(handles[0].handle.terminated, 1)
  assert.deepEqual(await manager.close({ id: first.id }), { closed: false })
  assert.equal(handles[0].handle.terminated, 1, 'closing an unknown id does not touch any process')

  await manager.dispose()
  assert.deepEqual(manager.list(), [])
  assert.equal(handles[1].handle.terminated, 1, 'dispose terminates the remaining terminal')
  assert.throws(() => manager.read({ id: second.id, cursor: 0 }), error => error.code === 'terminal/not-found')
  await assert.rejects(manager.create({}), error => error.code === 'terminal/unavailable')
})

test('at most 24 terminals can be allocated at once', async () => {
  const { subprocess } = fakeSubprocess()
  const manager = createTerminalManager(subprocess)
  for (let index = 0; index < 24; index += 1) await manager.create({})
  await assert.rejects(manager.create({}), error => error instanceof TerminalError && error.code === 'terminal/limit')
  await manager.dispose()
})

test('shell arguments follow the platform: cmd takes none, PowerShell -NoLogo', async () => {
  const spawn = async (environment, executable) => {
    const specs = []
    const manager = createTerminalManager({
      terminalEnvironment: async () => environment,
      resolveExecutable: async (path) => executable ?? path,
      spawnTerminal: async (spec) => {
        specs.push(spec)
        return fakeHandle(specs.length)
      },
    })
    await manager.create({})
    await manager.dispose()
    return specs[0].argv
  }

  assert.deepEqual(
    await spawn({ platform: 'windows', defaultShell: 'cmd.exe' }),
    ['cmd.exe'],
  )
  assert.deepEqual(
    await spawn({ platform: 'windows', defaultShell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' }),
    ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-NoLogo'],
  )
  assert.deepEqual(
    await spawn({ platform: 'posix', defaultShell: '/bin/zsh' }, '/bin/zsh'),
    ['/bin/zsh', '-i'],
  )
  // No terminal environment at all still falls back to a POSIX shell.
  assert.deepEqual(
    await spawn(undefined, '/bin/sh'),
    ['/bin/sh', '-i'],
  )
})
