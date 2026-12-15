/**
 * Durable group store for `@local/dsh-workspace-magic`.
 *
 * Groups are plugin-owned application data, not session events: they describe
 * how a person arranges sessions and which starter prompt opens a session in
 * each group. Everything is kept as one JSON document under the DSH home, and
 * every mutation is written atomically (temp file + rename) so a crash cannot
 * leave a half-written document behind.
 *
 * @module @local/dsh-workspace-magic/store
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** Format version of the persisted document. */
export const STORE_VERSION = 1

/** An empty document. */
export function emptyDocument() {
  return { version: STORE_VERSION, groups: [] }
}

/** Validate one untrusted group record; returns the record or undefined. */
function parseGroup(value) {
  if (typeof value !== 'object' || value === null) return undefined
  const { id, workspaceId, name, prompt, sessionIds, createdAt, expanded } = value
  if (typeof id !== 'string' || id === '') return undefined
  if (typeof workspaceId !== 'string' || workspaceId === '') return undefined
  if (typeof name !== 'string' || name === '') return undefined
  if (prompt !== undefined && typeof prompt !== 'string') return undefined
  if (!Array.isArray(sessionIds)) return undefined
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return undefined
  return {
    id,
    workspaceId,
    name,
    prompt: typeof prompt === 'string' ? prompt : '',
    sessionIds: sessionIds.filter(entry => typeof entry === 'string' && entry !== ''),
    createdAt,
    // A group row in the sidebar folds like a folder. Absent on documents
    // written before groups were rows, where every group was expanded.
    expanded: expanded !== false,
  }
}

/**
 * Decode one stored document, discarding anything that does not match.
 * Unknown fields and newer versions are tolerated so an older plugin can still
 * start on a document a newer one wrote.
 * @param {string} text - raw JSON text.
 * @returns {{version: number, groups: object[]}} the decoded document.
 */
export function decodeDocument(text) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return emptyDocument()
  }
  if (typeof raw !== 'object' || raw === null) return emptyDocument()
  const groups = raw.groups
  if (!Array.isArray(groups)) return emptyDocument()
  return {
    version: STORE_VERSION,
    groups: groups.flatMap((entry) => {
      const group = parseGroup(entry)
      return group === undefined ? [] : [group]
    }),
  }
}

/** Atomic, serialized access to the group document. */
export class GroupStore {
  #document = emptyDocument()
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

  /**
   * Apply one mutation and persist the result before resolving.
   * @param {(document: object) => object} mutate - pure change over the current document.
   * @returns {Promise<object>} the document after the write.
   */
  async write(mutate) {
    const run = this.#queue.then(async () => {
      await this.#ready()
      const next = mutate(this.#document)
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
        this.#document = decodeDocument(await readFile(this.path, 'utf8'))
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        this.#document = emptyDocument()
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
