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

import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** Format version of the persisted document. */
export const STORE_VERSION = 4

/** An empty document. */
export function emptyDocument() {
  return { version: STORE_VERSION, groups: [], sessionPrompts: {}, executions: [] }
}

/** Validate one untrusted group record; returns the record or undefined. */
function parseGroup(value) {
  if (typeof value !== 'object' || value === null) return undefined
  const { id, workspaceId, name, prompt, parentId, sessionIds, createdAt, expanded } = value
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
    // Absent on top-level groups; documents written before nesting kept no
    // parent anywhere, which decodes as an all-top-level forest.
    parentId: typeof parentId === 'string' && parentId !== '' ? parentId : undefined,
    prompt: typeof prompt === 'string' ? prompt : '',
    sessionIds: sessionIds.filter(entry => typeof entry === 'string' && entry !== ''),
    createdAt,
    // A group row in the sidebar folds like a folder. Absent on documents
    // written before groups were rows, where every group was expanded.
    expanded: expanded !== false,
  }
}

/** Validate one untrusted execution record; returns the record or undefined. */
function parseExecution(value) {
  if (typeof value !== 'object' || value === null) return undefined
  const { id, workspaceId, groupId, name, command, cwd, mode, createdAt } = value
  if (typeof id !== 'string' || id === '') return undefined
  if (typeof workspaceId !== 'string' || workspaceId === '') return undefined
  if (typeof name !== 'string' || name.trim() === '') return undefined
  if (typeof command !== 'string' || command.trim() === '') return undefined
  if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
  if (mode !== 'terminal' && mode !== 'background') return undefined
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return undefined
  return {
    id,
    workspaceId,
    groupId: typeof groupId === 'string' && groupId !== '' ? groupId : undefined,
    name,
    command,
    cwd,
    mode,
    createdAt,
  }
}

/**
 * Decode one stored document, discarding anything that does not match.
 * Unknown fields and newer versions are tolerated so an older plugin can still
 * start on a document a newer one wrote.
 * @param {string} text - raw JSON text.
   * @returns {{version: number, groups: object[], sessionPrompts: Record<string, string>, executions: object[]}} the decoded document.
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
  // Prompts snapshotted when a Session was created in a group. They are frozen
  // for the life of that Session, so later edits to the group never rewrite
  // its hidden context.
  const sessionPrompts = {}
  if (typeof raw.sessionPrompts === 'object' && raw.sessionPrompts !== null) {
    for (const [sessionId, prompt] of Object.entries(raw.sessionPrompts)) {
      if (sessionId !== '' && typeof prompt === 'string' && prompt.trim() !== '') {
        sessionPrompts[sessionId] = prompt
      }
    }
  }
  const sanitizedGroups = sanitizeGroups(groups.flatMap((entry) => {
    const group = parseGroup(entry)
    return group === undefined ? [] : [group]
  }))
  // Executions attached to a group that no longer exists (or moved to another
  // Workspace) fall back to their Workspace's top level instead of vanishing.
  const groupById = new Map(sanitizedGroups.map(group => [group.id, group]))
  const executions = Array.isArray(raw.executions)
    ? raw.executions.flatMap((entry) => {
      const execution = parseExecution(entry)
      if (execution === undefined) return []
      if (execution.groupId !== undefined) {
        const group = groupById.get(execution.groupId)
        if (group === undefined || group.workspaceId !== execution.workspaceId) execution.groupId = undefined
      }
      return [execution]
    })
    : []
  return {
    version: STORE_VERSION,
    sessionPrompts,
    groups: sanitizedGroups,
    executions,
  }
}

/**
 * Detach parents that would break the tree: a parent that no longer exists,
 * sits in another Workspace, or forms a cycle would hide its subtree from
 * every render, so decoded documents always describe a forest.
 */
function sanitizeGroups(groups) {
  const byId = new Map(groups.map(group => [group.id, group]))
  for (const group of groups) {
    // `clean` marks every member of a verified, cycle-free ancestor chain, so
    // a pure 2-cycle (or any cycle) breaks at the deepest link instead of
    // walking forever or agreeing with itself: seen starts empty, and a node
    // that reappears cuts its own parent link.
    const seen = new Set()
    let cursor = group
    while (cursor !== undefined && cursor.parentId !== undefined) {
      if (seen.has(cursor.id)) {
        cursor.parentId = undefined
        break
      }
      seen.add(cursor.id)
      const parent = byId.get(cursor.parentId)
      if (parent === undefined || parent.workspaceId !== group.workspaceId) {
        cursor.parentId = undefined
        break
      }
      cursor = parent
    }
  }
  return groups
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
   * The current document without awaiting the first load. Used by synchronous
   * prompt providers after {@link warmSync} has read it.
   * @returns {object} the current document.
   */
  snapshot() {
    return this.#document
  }

  /**
   * Load the document synchronously once so a prompt provider can answer on
   * the very first assembly of a Session. Later reads reuse this load.
   */
  warmSync() {
    if (this.#loading !== undefined) return
    try {
      this.#document = decodeDocument(readFileSync(this.path, 'utf8'))
      this.#loading = Promise.resolve()
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      this.#document = emptyDocument()
      this.#loading = Promise.resolve()
    }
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
