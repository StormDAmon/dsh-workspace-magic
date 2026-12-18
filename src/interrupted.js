/**
 * Abnormal-termination marks for `dsh-workspace-magic`.
 *
 * A Session whose stored log ends inside an open turn was cut off: the Host
 * process stopped before that turn reached its own `turn/end`. Whoever reads
 * such a log next — a cold read, or the resume that repairs it — closes the
 * turn with synthetic events whose `turn/end` carries the reason `interrupted`
 * (`interruptedTurnClosers` in the Session package). That reason is produced by
 * crash repair alone: a turn the user stopped ends `aborted` by the user, an
 * Agent disposal ends `aborted` by disposal, and a fork seed closes with
 * `forked`. So "the newest turn boundary of this log is an `interrupted`
 * `turn/end`" is the mark, and it survives the repair that a later resume
 * writes into the log.
 *
 * Nothing about the mark is stored by this plugin: it is derived from the
 * Session log, which is why it needs no project persistence. The only durable
 * data is the user's dismissal — which interruption of which Session was
 * acknowledged — so the mark stays gone until that Session is cut off again.
 * Dismissals are machine-local application data, like group membership, and
 * are never written into a project document.
 *
 * @module dsh-workspace-magic/interrupted
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** Format version of the dismissal document. */
export const DISMISSED_VERSION = 1

/** An empty dismissal document. */
export function emptyDismissed() {
  return { version: DISMISSED_VERSION, dismissed: {} }
}

/**
 * Decode one untrusted document, discarding anything that does not match.
 * Unknown fields and newer versions are tolerated so an older plugin can still
 * start on a document a newer one wrote.
 * @param {string} text - raw JSON text.
 * @returns {{version: number, dismissed: Record<string, number>}} the decoded document.
 */
export function decodeDismissed(text) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return emptyDismissed()
  }
  if (typeof raw !== 'object' || raw === null) return emptyDismissed()
  const dismissed = {}
  if (typeof raw.dismissed === 'object' && raw.dismissed !== null) {
    for (const [sessionId, seq] of Object.entries(raw.dismissed)) {
      // The value is the sequence number of the acknowledged `turn/end`. A
      // Session log only grows, so one acknowledgement covers every boundary
      // at or below it and a later interruption keeps its own higher number.
      if (sessionId !== '' && typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) {
        dismissed[sessionId] = seq
      }
    }
  }
  return { version: DISMISSED_VERSION, dismissed }
}

/**
 * Atomic, serialized access to the dismissal document. Every write goes
 * through a temp file and a rename, so a process killed mid-write leaves the
 * previous document intact instead of a half-written one.
 */
export class DismissedStore {
  #document = emptyDismissed()
  #loading
  #queue = Promise.resolve()

  /** @param {string} path - absolute path of the JSON document. */
  constructor(path) {
    this.path = path
  }

  /** Read the document, loading it on first use. */
  async read() {
    await this.#ready()
    return this.#document
  }

  /** The current document without awaiting the first load. */
  snapshot() {
    return this.#document
  }

  /**
   * Whether one interruption was already acknowledged by the user.
   * @param {string} sessionId - Session identity.
   * @param {number} seq - sequence number of the interrupted `turn/end` being judged.
   * @returns {boolean} true while the acknowledgement still covers that boundary.
   */
  isDismissed(sessionId, seq) {
    const acknowledged = this.#document.dismissed[sessionId]
    return acknowledged !== undefined && seq <= acknowledged
  }

  /**
   * Acknowledge one interruption and persist it before resolving.
   * @param {string} sessionId - Session identity.
   * @param {number} seq - sequence number of the interrupted `turn/end` being dismissed.
   * @returns {Promise<object>} the document after the write.
   */
  async dismiss(sessionId, seq) {
    if (typeof sessionId !== 'string' || sessionId === '') return this.#document
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return this.#document
    const run = this.#queue.then(async () => {
      await this.#ready()
      const current = this.#document.dismissed[sessionId]
      // A dismissal only moves forward: an older acknowledgement must never
      // resurrect a mark the user already removed for a later interruption.
      if (current !== undefined && current >= seq) return this.#document
      const next = {
        version: DISMISSED_VERSION,
        dismissed: { ...this.#document.dismissed, [sessionId]: seq },
      }
      await this.#persist(next)
      this.#document = next
      return next
    })
    // Keep the chain alive after a failure so the next write still runs.
    this.#queue = run.then(() => undefined, () => undefined)
    await run
    return this.#document
  }

  /** Load exactly once; concurrent callers await the same read. */
  #ready() {
    this.#loading ??= (async () => {
      try {
        this.#document = decodeDismissed(await readFile(this.path, 'utf8'))
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        this.#document = emptyDismissed()
      }
    })()
    return this.#loading
  }

  async #persist(next) {
    const directory = dirname(this.path)
    await mkdir(directory, { recursive: true })
    const temp = join(directory, `.${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.tmp`)
    await writeFile(temp, `${JSON.stringify(next, undefined, 2)}\n`, 'utf8')
    await rename(temp, this.path)
  }
}

/**
 * The newest turn boundary of one Session log.
 * @typedef {{seq: number, interrupted: boolean}} TurnBoundary
 */

/**
 * Fold the newest turn boundary out of a complete Session log.
 *
 * Only the last `turn/start` / `turn/end` pair matters: a later boundary
 * supersedes an earlier one, so an interruption that has since been continued
 * by a new turn is no longer the newest boundary and stops being a mark. An
 * open turn is never a mark — the Session is working, or its log was read
 * without the crash-repair closers. A record without its `data` (the
 * lightweight event listing) cannot answer the reason and is therefore not
 * interrupted.
 * @param {readonly object[]} events - complete raw event log in sequence order.
 * @returns {TurnBoundary | undefined} the newest boundary, or undefined when the log has none.
 */
export function foldTurnBoundary(events) {
  let boundary
  for (const event of Array.isArray(events) ? events : []) {
    const type = event?.type
    if (type !== 'turn/start' && type !== 'turn/end') continue
    const seq = event?.seq
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) continue
    boundary = {
      seq,
      interrupted: type === 'turn/end' && event?.data?.reason?.kind === 'interrupted',
    }
  }
  return boundary
}

/**
 * Release one Session observation lease. The lease pins a prepared read in the
 * query service's cache, so it is disposed even when the fold above it threw.
 * @param {object} observation - lease returned by `sessionQuery.observeSession`.
 */
export function disposeObservation(observation) {
  const dispose = observation?.[Symbol.dispose] ?? observation?.dispose
  if (typeof dispose !== 'function') return
  try {
    dispose.call(observation)
  } catch {
    // A lease that refuses to release only costs one cached entry; the answer
    // this plugin needed was already read from it.
  }
}
