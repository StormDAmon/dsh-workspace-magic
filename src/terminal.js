/**
 * Application-wide terminals for `dsh-workspace-magic`.
 *
 * The shipped terminal is bound to a Session: switching Sessions replaces it
 * with that Session's own terminal, and the process ends when the Session's
 * Agent goes away. These terminals belong to the Host instead. One manager
 * owns every PTY for the life of the Host, addressed by an opaque id rather
 * than by a Session, so the browser can minimize the terminal dock,
 * switch Sessions, or reload the page without losing what is running.
 *
 * A terminal is a real PTY allocated through `ctx.subprocess.spawnTerminal`
 * (the same seam the shipped terminal uses). Output is buffered per terminal
 * as a small sequence of decoded text chunks; the browser polls behind a
 * cursor and receives only what it has not seen yet. Bounded memory means an
 * unbounded-running process cannot grow the Host without limit: the oldest
 * chunks fall off and readers behind them are told the read was truncated.
 *
 * Nothing here persists across Host restarts. A terminal's process ends with
 * the Host process (the manager's dispose terminates every PTY), which is the
 * same lifetime a process started from the UI can promise.
 *
 * @module dsh-workspace-magic/terminal
 */

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'

/** Most terminal processes one Host keeps alive at once. */
const MAX_TERMINALS = 24
/** Most decoded UTF-16 code units retained per terminal. */
const MAX_BUFFERED_CHARS = 512 * 1024
/** Largest accepted terminal title, in UTF-16 code units. */
const MAX_TITLE_LENGTH = 120
/** Largest accepted working directory, in UTF-16 code units. */
const MAX_CWD_LENGTH = 4_096
/** Largest accepted initial command, in UTF-16 code units. */
const MAX_COMMAND_LENGTH = 20_000
/** Largest accepted single write, in UTF-16 code units. */
const MAX_WRITE_LENGTH = 64 * 1024

/** Dimension bounds mirror the shipped terminal controller's defaults. */
const MIN_COLS = 2
const MAX_COLS = 500
const MIN_ROWS = 1
const MAX_ROWS = 200
const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24

/** A failure with a stable code the browser can localize. */
export class TerminalError extends Error {
  /**
   * @param {string} code - machine-readable failure code.
   * @param {string} message - developer-facing English detail.
   */
  constructor(code, message) {
    super(message)
    this.name = 'TerminalError'
    this.code = code
  }
}

/**
 * Grace passed to the provider for user-initiated closes. A person clicking
 * "close" means "kill it now": the provider's TERM-to-KILL and exit waits are
 * capped at this value so a close never sits in multi-second grace windows.
 * Host-dispose and automatic reclamation keep their own provider defaults.
 */
const TERMINATE_GRACE_MS = 100

/** Truncate one optional string field to its length cap. */
function optionalString(value, maxLength) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') return ''
  return value.length > maxLength ? value.slice(0, maxLength) : value
}

/** Clamp one terminal dimension; non-numbers fall back to the default. */
function dimension(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** Turn a stored command into PTY input: one carriage-return-terminated line. */
function commandInput(command) {
  const normalized = command.replace(/\r?\n/g, '\r')
  return normalized.endsWith('\r') ? normalized : `${normalized}\r`
}

/** Shell basename without `.exe`, lowercased, for the argument rules. */
function shellKind(path) {
  const name = String(path).replace(/\\/g, '/')
  const base = name.slice(name.lastIndexOf('/') + 1).toLowerCase()
  return base.replace(/\.exe$/u, '')
}

/**
 * Resolve the shell the same way the shipped terminal does: the provider's
 * declared default, else the platform default; verify it with the provider,
 * then derive its interactive arguments (cmd takes none, PowerShell `-NoLogo`,
 * every other POSIX shell `-i`).
 * @param {object} subprocess - the Host's subprocess provider.
 * @returns {Promise<{platform: string, path: string, name: string, args: string[]}>}
 */
async function resolveShell(subprocess) {
  let environment
  try {
    environment = typeof subprocess.terminalEnvironment === 'function'
      ? await subprocess.terminalEnvironment()
      : undefined
  } catch {
    environment = undefined
  }
  const platform = environment?.platform === 'windows' ? 'windows' : 'posix'
  const fallback = platform === 'windows' ? 'cmd.exe' : '/bin/sh'
  const declared = typeof environment?.defaultShell === 'string' && environment.defaultShell !== ''
    ? environment.defaultShell
    : fallback
  const candidates = declared === fallback ? [declared] : [declared, fallback]
  let path
  for (const candidate of candidates) {
    try {
      path = typeof subprocess.resolveExecutable === 'function'
        ? await subprocess.resolveExecutable(candidate, undefined)
        : candidate
      break
    } catch {
      path = undefined
    }
  }
  if (typeof path !== 'string' || path === '') {
    throw new TerminalError('terminal/unavailable', 'no usable shell could be resolved')
  }
  const kind = shellKind(path)
  const args = kind === 'cmd'
    ? []
    : (kind === 'pwsh' || kind === 'powershell' ? ['-NoLogo'] : ['-i'])
  return { platform, path, name: kind, args }
}

/**
 * Create the Host's terminal manager.
 * @param {object} subprocess - `ctx.subprocess` provider with `spawnTerminal`.
 * @param {{info?: Function, warn?: Function}} [logger] - Host logger for lifecycle warnings.
 * @returns {object} manager methods addressed by `{ id }` payloads.
 */
export function createTerminalManager(subprocess, logger) {
  /** Live terminals in insertion order. */
  const terminals = new Map()
  /** Silent runs: real processes with no tab, no buffered output, no reports. */
  const silent = new Map()
  let disposed = false

  /** Public facts about one terminal; never includes buffered output. */
  const info = (term) => ({
    id: term.id,
    title: term.title,
    cwd: term.cwd,
    state: term.state,
    cols: term.cols,
    rows: term.rows,
    pid: term.pid,
    createdAt: term.createdAt,
    endedAt: term.endedAt ?? null,
    exitCode: term.exitCode ?? null,
    signal: term.signal ?? null,
    closed: term.outputEnded === true,
    ...(term.error === undefined ? {} : { error: term.error }),
  })

  /** Look up a live terminal or fail with the browser-friendly code. */
  const requireTerminal = (payload) => {
    const term = typeof payload?.id === 'string' ? terminals.get(payload.id) : undefined
    if (term === undefined) {
      throw new TerminalError('terminal/not-found', 'this terminal does not exist')
    }
    return term
  }

  /** Append decoded output, then keep only the bounded tail. */
  const append = (term, text) => {
    if (text === '') return
    term.chunks.push({ seq: term.nextSeq, data: text })
    term.nextSeq += 1
    term.chars += text.length
    while (term.chars > MAX_BUFFERED_CHARS && term.chunks.length > 0) {
      // Drop whole chunks: a partial chunk would make `baseSeq` imply the
      // reader saw a prefix it never received.
      const first = term.chunks.shift()
      term.chars -= first.data.length
      term.baseSeq = first.seq + 1
    }
    if (term.chunks.length === 0) term.baseSeq = term.nextSeq
  }

  /**
   * Finish the output stream: flush the UTF-8 decoder's tail, stop listening,
   * and mark the terminal closed so readers can stop polling it.
   */
  const endOutput = (term) => {
    if (term.outputEnded === true) return
    term.outputEnded = true
    try { append(term, term.decoder.decode()) } catch { /* decode already failed */ }
    term.handle?.output?.removeListener?.('data', term.onData)
  }

  /** Settle lifecycle once the process is gone. Output may still drain. */
  const settle = (term, state, detail) => {
    if (term.state !== 'running') return
    term.state = state
    term.endedAt = Date.now()
    if (detail?.exitCode !== undefined) term.exitCode = detail.exitCode
    if (detail?.signal !== undefined) term.signal = detail.signal
    if (detail?.error !== undefined) term.error = detail.error
    // A failed allocation has no output stream to drain; an ordinary exit may
    // still deliver queued output until its stream ends.
    if (state === 'failed') endOutput(term)
  }

  /**
   * Start one terminal process.
   * @param {{title?: string, cwd?: string, command?: string, cols?: number, rows?: number}} payload
   * @returns {Promise<object>} the public terminal facts.
   */
  const create = async (payload = {}) => {
    if (disposed) throw new TerminalError('terminal/unavailable', 'the terminal service has shut down')
    if (typeof subprocess?.spawnTerminal !== 'function') {
      throw new TerminalError('terminal/unavailable', 'this Host cannot allocate terminal processes')
    }
    if (terminals.size >= MAX_TERMINALS) {
      throw new TerminalError('terminal/limit', `at most ${MAX_TERMINALS} terminals can be open at once`)
    }
    const title = optionalString(payload.title, MAX_TITLE_LENGTH).trim() || 'Terminal'
    const cwd = optionalString(payload.cwd, MAX_CWD_LENGTH).trim() || homedir()
    const command = optionalString(payload.command, MAX_COMMAND_LENGTH)
    const cols = dimension(payload.cols, DEFAULT_COLS, MIN_COLS, MAX_COLS)
    const rows = dimension(payload.rows, DEFAULT_ROWS, MIN_ROWS, MAX_ROWS)
    const shell = await resolveShell(subprocess)
    let handle
    try {
      handle = await subprocess.spawnTerminal({
        argv: [shell.path, ...shell.args],
        cwd,
        cols,
        rows,
        terminalType: 'xterm-256color',
        graceMs: TERMINATE_GRACE_MS,
      })
    } catch (error) {
      throw new TerminalError('terminal/start-failed', error instanceof Error ? error.message : String(error))
    }
    const term = {
      id: randomUUID(),
      title,
      cwd,
      shell,
      state: 'running',
      createdAt: Date.now(),
      endedAt: undefined,
      exitCode: null,
      signal: null,
      error: undefined,
      pid: handle.pid,
      cols,
      rows,
      handle,
      chunks: [],
      nextSeq: 0,
      baseSeq: 0,
      chars: 0,
      decoder: new TextDecoder('utf-8'),
      outputEnded: false,
      onData: undefined,
    }
    term.onData = (chunk) => {
      let text
      try {
        text = term.decoder.decode(chunk, { stream: true })
      } catch {
        return
      }
      append(term, text)
    }
    terminals.set(term.id, term)
    handle.output?.on?.('data', term.onData)
    handle.output?.on?.('end', () => { endOutput(term) })
    // An output stream error only means no more output can arrive; the done
    // promise still settles the process facts, so keep the terminal inspectable.
    handle.output?.on?.('error', (error) => {
      logger?.warn?.('workspace-magic: terminal output stream failed', error)
      endOutput(term)
    })
    void handle.done.then(
      (outcome) => {
        settle(term, 'exited', {
          exitCode: outcome?.exitCode ?? null,
          signal: outcome?.signal ?? null,
        })
      },
      (error) => {
        settle(term, 'failed', { error: error instanceof Error ? error.message : String(error) })
      },
    )
    if (command !== '') {
      try {
        await handle.write(commandInput(command))
      } catch (error) {
        terminals.delete(term.id)
        settle(term, 'failed', { error: error instanceof Error ? error.message : String(error) })
        try { await handle.terminate() } catch { /* the process is already gone */ }
        throw new TerminalError('terminal/start-failed', error instanceof Error ? error.message : String(error))
      }
    }
    return info(term)
  }

  /**
   * Run one command silently. The process is as real as any tab's PTY, but
   * nothing about it reaches the dock: it is never listed, its output is not
   * buffered, and its exit — clean or not — is not reported anywhere. The run
   * only exists so the Host's dispose can take it down with everything else.
   * @param {{cwd?: string, command?: string}} payload
   * @returns {Promise<{id: string}>} an opaque id, for symmetry only.
   */
  const runSilent = async (payload = {}) => {
    if (disposed) throw new TerminalError('terminal/unavailable', 'the terminal service has shut down')
    if (typeof subprocess?.spawnTerminal !== 'function') {
      throw new TerminalError('terminal/unavailable', 'this Host cannot allocate terminal processes')
    }
    if (terminals.size + silent.size >= MAX_TERMINALS) {
      throw new TerminalError('terminal/limit', `at most ${MAX_TERMINALS} terminals can be open at once`)
    }
    const cwd = optionalString(payload.cwd, MAX_CWD_LENGTH).trim() || homedir()
    const command = optionalString(payload.command, MAX_COMMAND_LENGTH)
    const shell = await resolveShell(subprocess)
    let handle
    try {
      handle = await subprocess.spawnTerminal({
        argv: [shell.path, ...shell.args],
        cwd,
        cols: DEFAULT_COLS,
        rows: DEFAULT_ROWS,
        terminalType: 'xterm-256color',
        graceMs: TERMINATE_GRACE_MS,
      })
    } catch (error) {
      throw new TerminalError('terminal/start-failed', error instanceof Error ? error.message : String(error))
    }
    const id = randomUUID()
    silent.set(id, handle)
    // Nothing is read, kept, or announced: the output listener is never
    // attached, and a failed or nonzero exit settles the map entry alone.
    void handle.done.finally(() => { silent.delete(id) }).catch(() => {})
    if (command !== '') {
      try {
        await handle.write(commandInput(command))
      } catch (error) {
        silent.delete(id)
        try { await handle.terminate() } catch { /* the process is already gone */ }
        throw new TerminalError('terminal/start-failed', error instanceof Error ? error.message : String(error))
      }
    }
    return { id }
  }

  /**
   * Read everything after `cursor`.
   * @param {{id: string, cursor?: number}} payload
   * @returns {{terminal: object, output: string, cursor: number, truncated: boolean}}
   */
  const read = (payload = {}) => {
    const term = requireTerminal(payload)
    const raw = payload.cursor
    const requested = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
    const start = Math.max(requested, term.baseSeq)
    const truncated = requested < term.baseSeq
    let output = ''
    for (const chunk of term.chunks) {
      if (chunk.seq >= start) output += chunk.data
    }
    return { terminal: info(term), output, cursor: term.nextSeq, truncated }
  }

  /**
   * Deliver input to one live terminal.
   * @param {{id: string, data: string}} payload
   * @returns {Promise<{ok: true}>}
   */
  const write = async (payload = {}) => {
    const term = requireTerminal(payload)
    if (term.state !== 'running') {
      throw new TerminalError('terminal/not-running', 'the terminal is no longer running')
    }
    if (typeof payload.data !== 'string' || payload.data === '') {
      throw new TerminalError('invalid-argument', 'data must be a non-empty string')
    }
    if (payload.data.length > MAX_WRITE_LENGTH) {
      throw new TerminalError('invalid-argument', 'data is too long')
    }
    try {
      await term.handle.write(payload.data)
    } catch (error) {
      throw new TerminalError('terminal/write-failed', error instanceof Error ? error.message : String(error))
    }
    return { ok: true }
  }

  /**
   * Resize one live terminal; the PTY receives SIGWINCH through the provider.
   * @param {{id: string, cols: number, rows: number}} payload
   * @returns {Promise<{terminal: object}>}
   */
  const resize = async (payload = {}) => {
    const term = requireTerminal(payload)
    if (term.state !== 'running') return { terminal: info(term) }
    if (typeof payload.cols !== 'number' || !Number.isFinite(payload.cols)
      || typeof payload.rows !== 'number' || !Number.isFinite(payload.rows)) {
      throw new TerminalError('invalid-argument', 'cols and rows must be numbers')
    }
    const cols = dimension(payload.cols, term.cols, MIN_COLS, MAX_COLS)
    const rows = dimension(payload.rows, term.rows, MIN_ROWS, MAX_ROWS)
    if (cols === term.cols && rows === term.rows) return { terminal: info(term) }
    try {
      await term.handle.resize(cols, rows)
    } catch (error) {
      throw new TerminalError('terminal/resize-failed', error instanceof Error ? error.message : String(error))
    }
    term.cols = cols
    term.rows = rows
    return { terminal: info(term) }
  }

  /**
   * Close one terminal and terminate its whole process session. Unknown ids
   * are already closed, so a repeated close is idempotent.
   *
   * A user close is a hard close: the terminal leaves the manager and its
   * output stream ends immediately so the UI can drop the tab without waiting,
   * while the provider kills the process session in the background. The kill
   * is not awaited here; failures are only logged because the process is
   * already on its way out and there is no tab left to report to.
   * @param {{id: string}} payload
   * @returns {Promise<{closed: boolean}>}
   */
  const close = async (payload = {}) => {
    const term = typeof payload?.id === 'string' ? terminals.get(payload.id) : undefined
    if (term === undefined) return { closed: false }
    terminals.delete(term.id)
    settle(term, 'closed')
    endOutput(term)
    void Promise.resolve()
      .then(() => term.handle.terminate())
      .catch((error) => { logger?.warn?.('workspace-magic: terminating a terminal failed', error) })
    return { closed: true }
  }

  /** List every terminal still tracked by the manager. */
  const list = () => [...terminals.values()].map(info)

  /** Terminate every terminal and silent run; the Host is going away. */
  const dispose = async () => {
    disposed = true
    const silentHandles = [...silent.values()]
    silent.clear()
    const entries = [...terminals.values()]
    terminals.clear()
    for (const term of entries) {
      settle(term, 'closed')
      endOutput(term)
    }
    await Promise.allSettled(entries.map(term => Promise.resolve().then(() => term.handle?.terminate())))
    await Promise.allSettled(silentHandles.map(handle => Promise.resolve().then(() => handle?.terminate())))
  }

  return { create, runSilent, read, write, resize, close, list, dispose }
}
