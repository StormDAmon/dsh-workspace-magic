/**
 * Durable group store for `dsh-workspace-magic`.
 *
 * Groups are plugin-owned application data, not session events: they describe
 * how a person arranges sessions and which starter prompt opens a session in
 * each group. Everything is kept as one JSON document under the DSH home, and
 * every mutation is written atomically (temp file + rename) so a crash cannot
 * leave a half-written document behind.
 *
 * @module dsh-workspace-magic/store
 */

import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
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
  const { id, workspaceId, name, prompt, directory, parentId, sessionIds, createdAt, expanded } = value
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
    // Optional working directory for the group; an older document without it
    // decodes as a group that sets no directory.
    directory: typeof directory === 'string' ? directory : '',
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
  #exists = false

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
      this.#exists = true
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

  /** Replace the whole document after the caller has serialized its migration. */
  async replace(document) {
    return this.write(() => document)
  }

  /** Whether the document file exists on disk; known once loaded. */
  get exists() {
    return this.#exists === true
  }

  /** Load exactly once; concurrent callers await the same read. */
  #ready() {
    this.#loading ??= (async () => {
      try {
        this.#document = decodeDocument(await readFile(this.path, 'utf8'))
        this.#exists = true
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

/** Project-local document location, relative to a registered Workspace root. */
export const PROJECT_STORE_DIRECTORY = '.dsh/dsh-workspace-magic'
export const PROJECT_STORE_FILENAME = 'groups.json'

/** Absolute project document path for one Workspace. */
export function projectStorePath(workspacePath) {
  return join(workspacePath, PROJECT_STORE_DIRECTORY, PROJECT_STORE_FILENAME)
}

/** Records of one Workspace: its groups, executions, and their prompt snapshots. */
function workspaceSlice(document, workspaceId) {
  const sessionIds = new Set()
  for (const group of document.groups) {
    if (group.workspaceId === workspaceId) for (const id of group.sessionIds) sessionIds.add(id)
  }
  return {
    ...emptyDocument(),
    groups: document.groups.filter(group => group.workspaceId === workspaceId),
    executions: (document.executions ?? []).filter(execution => execution.workspaceId === workspaceId),
    // A prompt snapshot belongs to the Workspace of the group its Session sits
    // in. Sessions that left every group keep their snapshot, so it follows the
    // Workspace that owned it when it was taken: tracked per Workspace below.
    sessionPrompts: Object.fromEntries(Object.entries(document.sessionPrompts ?? {})
      .filter(([sessionId]) => sessionIds.has(sessionId))),
  }
}

/**
 * Merge workspace slices into one document. Records keep the order of
 * `previous`, the last document the store published, so moving a Workspace
 * between the machine and its project never reorders its groups in the
 * sidebar. A record new since `previous` follows in its slice's own order.
 * @param {object} previous - the previously published document, for ordering.
 */
function mergeDocuments(previous, base, ...parts) {
  const sessionPrompts = { ...(base.sessionPrompts ?? {}) }
  /** Interleave one record kind by the ids' old positions, appending new ids in slice order. */
  const interleave = (records, old) => {
    const rank = new Map(old.map((record, index) => [record.id, index]))
    return records
      .map((record, index) => ({ record, index, old: rank.get(record.id) }))
      .sort((a, b) => (a.old ?? old.length + a.index) - (b.old ?? old.length + b.index))
      .map(entry => entry.record)
  }
  const groups = []
  const executions = []
  for (const part of [base, ...parts]) {
    groups.push(...part.groups)
    executions.push(...(part.executions ?? []))
    Object.assign(sessionPrompts, part.sessionPrompts ?? {})
  }
  return {
    ...emptyDocument(),
    groups: interleave(groups, previous.groups),
    executions: interleave(executions, previous.executions ?? []),
    sessionPrompts,
  }
}

/**
 * One logical document backed by the local store and zero or more project
 * stores. A Workspace is in exactly one place: a Workspace whose project
 * persistence is on keeps its records in `<workspace>/.dsh/dsh-workspace-magic/`
 * and none on this machine; every other Workspace stays in the local
 * document. Every operation shares one queue, so a migration can never
 * interleave with a mutation.
 *
 * Session prompt snapshots are the one record without a Workspace field. Each
 * Workspace tracks the snapshot ids it has ever carried, so a snapshot
 * follows its Workspace across a migration even after the Session leaves its
 * group.
 */
export class WorkspaceStore {
  #local
  /** workspaceId → { store, document, promptIds } for project-backed Workspaces. */
  #projects = new Map()
  /** Snapshot ids ever carried by each Workspace, workspaceId → Set. */
  #promptIds = new Map()
  #document = emptyDocument()
  #localDocument = emptyDocument()
  #loading
  #queue = Promise.resolve()

  /** @param {string} localPath - absolute local JSON document path. */
  constructor(localPath) {
    this.#local = new GroupStore(localPath)
  }

  #enqueue(run) {
    const result = this.#queue.then(run)
    // Keep the chain alive after a failure so the next operation still runs.
    this.#queue = result.then(() => undefined, () => undefined)
    return result
  }

  async #ready() {
    this.#loading ??= (async () => {
      this.#localDocument = await this.#local.read()
      this.#indexPromptIds(this.#localDocument)
      this.#refresh()
    })()
    await this.#loading
  }

  #indexPromptIds(document) {
    for (const group of document.groups) {
      let ids = this.#promptIds.get(group.workspaceId)
      if (ids === undefined) this.#promptIds.set(group.workspaceId, (ids = new Set()))
      for (const id of group.sessionIds) ids.add(id)
    }
  }

  /** The slice of one Workspace, extended with every snapshot it ever carried. */
  #sliceOf(document, workspaceId) {
    const slice = workspaceSlice(document, workspaceId)
    const carried = this.#promptIds.get(workspaceId)
    const prompts = document.sessionPrompts ?? {}
    for (const sessionId of carried ?? []) {
      if (sessionId in prompts) slice.sessionPrompts[sessionId] = prompts[sessionId]
    }
    return slice
  }

  /** The local document minus every project-backed Workspace's records. */
  #localPart(document) {
    const excluded = new Set(this.#projects.keys())
    return {
      ...emptyDocument(),
      groups: document.groups.filter(group => !excluded.has(group.workspaceId)),
      executions: (document.executions ?? []).filter(execution => !excluded.has(execution.workspaceId)),
      sessionPrompts: Object.fromEntries(Object.entries(document.sessionPrompts ?? {})
        .filter(([sessionId]) => !this.#snapshotOwnedBy(sessionId, excluded))),
    }
  }

  /**
   * Whether a prompt snapshot belongs to a Workspace in `owners`. The
   * tracking set decides, so a snapshot keeps following its Workspace after
   * its Session left every group; an untracked snapshot goes with whichever
   * group currently lists its Session.
   */
  #snapshotOwnedBy(sessionId, owners) {
    for (const [workspaceId, ids] of this.#promptIds) {
      if (owners.has(workspaceId) && ids.has(sessionId)) return true
    }
    return this.#document.groups.some(group => owners.has(group.workspaceId) && group.sessionIds.includes(sessionId))
  }

  #refresh() {
    const parts = [...this.#projects.entries()].map(([workspaceId, project]) => this.#sliceOf(project.document, workspaceId))
    this.#document = mergeDocuments(this.#document, this.#localPart(this.#localDocument), ...parts)
  }

  async read() {
    return this.#enqueue(async () => {
      await this.#ready()
      return this.#document
    })
  }

  snapshot() {
    return this.#document
  }

  /** Synchronous prompt access starts with local data; projects load on registration. */
  warmSync() {
    this.#local.warmSync()
    this.#localDocument = this.#local.snapshot()
    this.#promptIds.clear()
    this.#indexPromptIds(this.#localDocument)
    this.#refresh()
  }

  /** Workspace ids whose configuration lives in their project directory. */
  projectWorkspaces() {
    return [...this.#projects.keys()]
  }

  async write(mutate) {
    return this.#enqueue(async () => {
      await this.#ready()
      const next = mutate(this.#document)
      this.#indexPromptIds(next)
      // Project files first: a failure leaves the local document untouched,
      // so no record exists in neither place.
      for (const [workspaceId, project] of this.#projects) {
        const after = this.#sliceOf(next, workspaceId)
        if (JSON.stringify(project.document) === JSON.stringify(after)) continue
        await project.store.replace(after)
        project.document = after
      }
      const local = this.#localPart(next)
      if (JSON.stringify(local) !== JSON.stringify(this.#localDocument)) {
        await this.#local.replace(local)
        this.#localDocument = local
      }
      // The mutation's document is the intended order: reordering groups in
      // one Workspace must survive the refresh, and every slice on disk now
      // carries the same order, so publish `next` as it stands.
      this.#document = next
      return this.#document
    })
  }

  /** Read one project document, rebinding every record to the Workspace at that path. */
  async #readProject(workspaceId, workspacePath) {
    const store = new GroupStore(projectStorePath(workspacePath))
    const stored = await store.read()
    const document = {
      ...stored,
      groups: stored.groups.map(group => ({ ...group, workspaceId })),
      executions: (stored.executions ?? []).map(execution => ({ ...execution, workspaceId })),
    }
    // A file written by an older plugin without `executions` decodes empty.
    document.executions ??= []
    return { store, document }
  }

  /** Adopt one project document as the record of truth for its Workspace. */
  #adopt(workspaceId, project) {
    this.#projects.set(workspaceId, project)
    this.#indexPromptIds(project.document)
    // Stale local copies of the same Workspace are superseded, never merged.
    this.#localDocument = this.#localPart(this.#localDocument)
    this.#refresh()
  }

  /**
   * Import a Workspace's project document when its directory carries one.
   * Called for every registered Workspace at start-up and for each Workspace
   * added later. A project document makes the Workspace project-backed: it
   * wins over stale local data and is rebound to the current Workspace id.
   * @returns {Promise<boolean>} whether the Workspace is project-backed.
   */
  async inspectWorkspace(workspaceId, workspacePath) {
    if (typeof workspacePath !== 'string' || workspacePath === '') return false
    return this.#enqueue(async () => {
      await this.#ready()
      if (this.#projects.has(workspaceId)) return true
      const project = await this.#readProject(workspaceId, workspacePath)
      // No file at the Workspace's project path means persistence was never
      // turned on there; an unreadable one is an error worth reporting.
      if (!project.store.exists) return false
      this.#adopt(workspaceId, project)
      // Durably drop the superseded local copy; the file on disk already
      // holds the truth and is not rewritten until its first mutation.
      await this.#local.replace(this.#localDocument)
      return true
    })
  }

  /**
   * Move one Workspace's configuration between this machine and its project.
   * Turning it on moves the current records into the project directory;
   * turning it off writes them back here and deletes the project copy.
   * @returns {Promise<boolean>} whether the Workspace is now project-backed.
   */
  async setPersistence(workspaceId, workspacePath, enabled) {
    return this.#enqueue(async () => {
      await this.#ready()
      const current = this.#projects.get(workspaceId)
      if (enabled === (current !== undefined)) return enabled
      if (enabled) {
        if (typeof workspacePath !== 'string' || workspacePath === '') {
          throw new Error('workspace path is required to persist into the project')
        }
        // The records on this machine move into the project; an unrelated
        // file left at that path by a previous activation is replaced.
        const slice = this.#sliceOf(this.#document, workspaceId)
        const store = new GroupStore(projectStorePath(workspacePath))
        await store.replace(slice)
        this.#adopt(workspaceId, { store, document: slice })
        // The project copy is durable, so the machine copy can now drop the
        // records; until this write lands they exist in both places, which
        // is the safe direction for a crash.
        await this.#local.replace(this.#localDocument)
      } else {
        if (current === undefined) return false
        // The returning slice joins the local document as it is: the merged
        // result already is the complete local document, so it is taken
        // as-is rather than filtered again against the pre-move view.
        const local = mergeDocuments(this.#document, this.#localDocument, this.#sliceOf(this.#document, workspaceId))
        // The local document is durable before the project copy is removed,
        // so a failed write never loses the only remaining copy.
        await this.#local.replace(local)
        this.#projects.delete(workspaceId)
        this.#localDocument = local
        await removeProjectDocument(current.store.path)
        this.#refresh()
      }
      return enabled
    })
  }
}

/** Delete a migrated project document and only the directories left empty. */
async function removeProjectDocument(path) {
  try {
    await unlink(path)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  for (const directory of [dirname(path), dirname(dirname(path))]) {
    try {
      await rmdir(directory)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY' && error?.code !== 'EEXIST') throw error
    }
  }
}
