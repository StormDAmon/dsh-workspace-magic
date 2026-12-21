/**
 * Durable group store for `dsh-workspace-magic`.
 *
 * Groups are plugin-owned application data, not session events: they describe
 * how a person arranges sessions and which starter prompt opens a session in
 * each group. The machine document is one JSON file under the DSH home; a
 * project-backed Workspace is split into one pretty-printed file per group
 * and execution so concurrent edits on different records merge in Git.
 * Session membership, order, prompt snapshots, and group expanded state are
 * private machine data: they always stay in the local document, including for
 * project-backed Workspaces. Every write is atomic (temp file + rename) so a
 * crash cannot leave a half-written file behind.
 *
 * @module dsh-workspace-magic/store
 */

import { readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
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

/**
 * Lowest plugin release that still reads the current store format without
 * silently dropping records. A store written by a newer release can carry
 * shapes an older plugin's validators refuse; the Host counts those refusals
 * so the browser can gray the execution buttons out and ask for an upgrade
 * instead of showing a quietly empty list. Bump this constant whenever a
 * validator accepts a shape an earlier release rejected.
 */
export const MIN_READ_VERSION = '0.3.25'

/**
 * Validate one untrusted execution record.
 * @param {object} value - the raw record.
 * @param {{dropped: number}} [telemetry] - counts every refused record, so a
 *   plugin/version mismatch becomes visible instead of a silent empty list.
 * @returns {object | undefined} the record, or undefined when invalid.
 */
function parseExecution(value, telemetry) {
  if (typeof value !== 'object' || value === null) return undefined
  const { id, workspaceId, groupId, name, command, cwd, mode, createdAt } = value
  if (typeof id !== 'string' || id === '') return undefined
  if (typeof workspaceId !== 'string' || workspaceId === '') return undefined
  if (typeof name !== 'string' || name.trim() === '') return undefined
  if (typeof command !== 'string' || command.trim() === '') return undefined
  // An empty cwd is valid: the execution then runs in its Workspace root.
  if (typeof cwd !== 'string') {
    if (telemetry !== undefined) telemetry.dropped += 1
    return undefined
  }
  if (mode !== 'terminal' && mode !== 'background' && mode !== 'silent') return undefined
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
    if (telemetry !== undefined) telemetry.dropped += 1
    return undefined
  }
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
export function decodeDocument(text, telemetry) {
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
      const execution = parseExecution(entry, telemetry)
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
      // Adoption may have refreshed this store while a caller awaited the
      // serialized queue. Mutate the latest disk state, never an empty
      // pre-adoption snapshot.
      const next = mutate(await this.read())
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

/** Format version of the split, git-friendly project store. */
export const PROJECT_FORMAT_VERSION = 1

/** Name of the marker file that distinguishes the split store from a legacy single file. */
export const PROJECT_MANIFEST_FILENAME = 'manifest.json'

/** Order tokens are safe integers; spacing leaves room for inserts without rewriting siblings. */
const ORDER_STEP = 1024

/** The sort key of one record: its order token, then its id as a deterministic tie-break. */
function compareRecords(left, right, orders) {
  const leftOrder = Number.isSafeInteger(orders.get(left.id)) ? orders.get(left.id) : 0
  const rightOrder = Number.isSafeInteger(orders.get(right.id)) ? orders.get(right.id) : 0
  if (leftOrder !== rightOrder) return leftOrder - rightOrder
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/** One record kind maps to its directory inside the project store. */
const PROJECT_RECORD_DIRECTORIES = {
  groups: 'groups',
  executions: 'executions',
}

/** Content of the manifest; it carries no per-Workspace data, so it never conflicts. */
const PROJECT_MANIFEST = `${JSON.stringify({
  format: 'dsh-workspace-magic',
  version: PROJECT_FORMAT_VERSION,
}, undefined, 2)}\n`

/** Absolute directory of one Workspace's project store. */
export function projectStoreDirectory(workspacePath) {
  return join(workspacePath, PROJECT_STORE_DIRECTORY)
}

/** Absolute path of one record inside a Workspace's project store. */
export function projectRecordPath(workspacePath, kind, id) {
  return join(projectStoreDirectory(workspacePath), PROJECT_RECORD_DIRECTORIES[kind], `${encodeRecordId(id)}.json`)
}

/**
 * Turn a record id into a portable file name. Human-readable ids (the UUIDs
 * this plugin generates) stay readable; anything else is hashed so a Session
 * id can never escape the directory or exceed a filesystem's name limit.
 */
function encodeRecordId(id) {
  if (/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id) && id.length <= 120) return id
  return `~${createHash('sha256').update(id).digest('hex')}`
}

/**
 * Serialize one flat record with a blank line between fields. Git merges
 * changes line by line and gives each changed line three context lines; the
 * blank separator keeps two edits to different fields of the same record in
 * separate hunks, so they merge on their own instead of conflicting. The
 * result is still plain JSON, and fields always appear in the same order.
 */
function serializeRecord(value) {
  const lines = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .map(([key, entry]) => `  ${JSON.stringify(key)}: ${JSON.stringify(entry)}`)
  return `{\n${lines.join(',\n\n')}\n}\n`
}

/** Parse one project record, naming the file in the error so corruption is actionable. */
function parseRecord(text, path) {
  try {
    const value = JSON.parse(text)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('a record must be a JSON object')
    }
    return value
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`cannot parse project record ${path}: ${reason}`)
  }
}

/** Read one file, treating absence as "not here". */
async function readTextIfExists(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** List the `.json` records in one directory; a missing directory holds none. */
async function listRecordFiles(directory) {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  return entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => entry.name)
    .sort()
}

/** Previous sibling scope of every group, used to tell re-nests from pure reorders. */
function groupScopes(document) {
  return new Map(document.groups.map(group => [group.id, group.parentId ?? null]))
}

/** Previous scope of every execution: its group, or null for a Workspace-level execution. */
function executionScopes(document) {
  return new Map((document.executions ?? []).map(execution => [execution.id, execution.groupId ?? null]))
}

/**
 * Assign an order token to every record while preserving as many existing
 * tokens as still form an increasing sequence in the desired order. A record
 * that kept its scope and order changes nothing on disk; a new or moved record
 * gets a token between its neighbours, so two branches inserting different
 * records at the same spot touch different files and merge on their own.
 *
 * Groups and executions each have one document-wide order.
 * @param {Array<{id: string, scope: string | null}>} items - desired order.
 * @param {Map<string, string | null>} previousScopes - scope before this write.
 * @param {Map<string, number>} previousOrders - token before this write.
 * @param {boolean} [byScope] - whether each scope has its own token sequence.
 * @returns {Map<string, number>} token for every item.
 */
function assignOrders(items, previousScopes, previousOrders, byScope = false) {
  const buckets = new Map()
  for (const item of items) {
    const scope = byScope ? (item.scope ?? null) : null
    let bucket = buckets.get(scope)
    if (bucket === undefined) buckets.set(scope, (bucket = []))
    bucket.push(item)
  }
  const result = new Map()
  for (const [scope, bucket] of buckets) {
    const count = bucket.length
    const order = bucket.map(item => previousOrders.get(item.id))
    const keepable = bucket.map((item, index) => (!byScope || previousScopes.get(item.id) === scope)
      && Number.isSafeInteger(order[index]))
    // Longest increasing subsequence of the old tokens that remain valid:
    // those records keep their file content byte for byte.
    const length = new Array(count).fill(1)
    const previous = new Array(count).fill(-1)
    let bestLength = 0
    let bestEnd = -1
    for (let index = 0; index < count; index += 1) {
      if (!keepable[index]) continue
      for (let earlier = 0; earlier < index; earlier += 1) {
        if (keepable[earlier] && order[earlier] < order[index] && length[earlier] + 1 > length[index]) {
          length[index] = length[earlier] + 1
          previous[index] = earlier
        }
      }
      if (length[index] > bestLength) {
        bestLength = length[index]
        bestEnd = index
      }
    }
    const tokens = new Array(count)
    for (let index = bestEnd; index >= 0; index = previous[index]) tokens[index] = order[index]

    let rebalance = false
    for (let start = 0; start < count;) {
      if (tokens[start] !== undefined) {
        start += 1
        continue
      }
      let end = start
      while (end < count && tokens[end] === undefined) end += 1
      const missing = end - start
      const left = start > 0 ? tokens[start - 1] : undefined
      const right = end < count ? tokens[end] : undefined
      if (right === undefined) {
        const base = left ?? 0
        for (let offset = 1; offset <= missing; offset += 1) {
          const value = base + ORDER_STEP * offset
          if (!Number.isSafeInteger(value)) rebalance = true
          tokens[start + offset - 1] = value
        }
      } else if (left === undefined) {
        for (let offset = 0; offset < missing; offset += 1) {
          const value = right - ORDER_STEP * (missing - offset)
          if (!Number.isSafeInteger(value)) rebalance = true
          tokens[start + offset] = value
        }
      } else if (right - left - 1 >= missing) {
        const available = right - left - 1
        for (let offset = 1; offset <= missing; offset += 1) {
          tokens[start + offset - 1] = left + Math.floor((offset * (available + 1)) / (missing + 1))
        }
      } else {
        rebalance = true
      }
      start = end
    }
    if (rebalance) {
      for (let index = 0; index < count; index += 1) tokens[index] = ORDER_STEP * (index + 1)
    }
    for (let index = 0; index < count; index += 1) result.set(bucket[index].id, tokens[index])
  }
  return result
}

/** Seed tokens from a legacy array order, leaving room for later inserts. */
function seedOrders(document) {
  const groups = new Map(document.groups.map((group, index) => [group.id, (index + 1) * ORDER_STEP]))
  const executions = new Map((document.executions ?? [])
    .map((execution, index) => [execution.id, (index + 1) * ORDER_STEP]))
  return { groups, executions }
}

/**
 * Git-friendly project store. Each group and execution lives in its own
 * pretty-printed JSON file named by stable id, and sibling order is an
 * explicit `order` field inside the record. Two people adding or editing
 * different records therefore touch different files. Sessions are never
 * written here; legacy Session records are only read for local migration.
 *
 * A legacy `groups.json` is still read; WorkspaceStore migrates it as soon as
 * the project is adopted, after its Session data is durable locally.
 */
export class ProjectStore {
  #directory
  #legacyPath
  #manifestPath
  #document = emptyDocument()
  #files = {
    groups: new Map(),
    executions: new Map(),
  }
  #orders = { groups: new Map(), executions: new Map() }
  #legacySessions = { groups: [], sessionPrompts: {} }
  #sharedDocument = emptyDocument()
  #droppedExecutions = 0
  #exists = false
  #legacy = false
  #manifest = false
  #loading
  #needsMigration = false
  #migratedSessions = false

  /** @param {string} workspacePath - absolute registered Workspace root. */
  constructor(workspacePath) {
    this.#directory = projectStoreDirectory(workspacePath)
    this.#legacyPath = projectStorePath(workspacePath)
    this.#manifestPath = join(this.#directory, PROJECT_MANIFEST_FILENAME)
  }

  /** Absolute project store directory. */
  get path() {
    return this.#directory
  }

  /** Whether the project directory carries a legacy or split document. */
  get exists() {
    return this.#exists
  }

  /** Read the document, loading it on first use. */
  async read() {
    await this.#ready()
    return this.#document
  }

  /** Shared project records without legacy or locally overlaid Sessions. */
  get sharedDocument() {
    return this.#sharedDocument
  }

  /** Session data recovered from an older project store, for local migration. */
  get legacySessions() {
    return this.#legacySessions
  }

  /** Whether inspection must remove a legacy layout or machine-local fields. */
  get needsMigration() {
    return this.#needsMigration
  }

  /** Whether old project Session data was found during this load. */
  get migratedSessions() {
    return this.#migratedSessions
  }

  /**
   * How many execution record files the validators refused during this load.
   * A nonzero count means the on-disk store carries records this plugin
   * cannot read (usually written by a newer release), so the lists built on
   * them are silently incomplete until the plugin is upgraded.
   */
  get droppedExecutions() {
    return this.#droppedExecutions
  }

  #ready() {
    this.#loading ??= this.#load()
    return this.#loading
  }

  /** Re-examine the project so self-healing sees externally restored files. */
  async reload() {
    this.#loading = undefined
    this.#legacySessions = { groups: [], sessionPrompts: {} }
    this.#sharedDocument = emptyDocument()
    this.#droppedExecutions = 0
    this.#needsMigration = false
    this.#migratedSessions = false
    await this.read()
  }

  async #load() {
    const manifest = await readTextIfExists(this.#manifestPath)
    if (manifest !== undefined) {
      const parsed = parseRecord(manifest, this.#manifestPath)
      if (parsed.format !== 'dsh-workspace-magic' || parsed.version !== PROJECT_FORMAT_VERSION) {
        throw new Error(`unsupported project store format in ${this.#manifestPath}`)
      }
      await this.#loadSplit()
      await this.#readLegacySessions()
      this.#manifest = true
      this.#exists = true
      return
    }
    // A directory carrying split record files but no manifest is still a
    // store: the manifest is written lazily and may be absent from an older
    // checkout. Only the legacy single file or split files mark a store.
    if (await this.#hasSplitFiles()) {
      await this.#loadSplit()
      await this.#readLegacySessions()
      this.#manifest = false
      this.#exists = true
      return
    }
    const legacy = await readTextIfExists(this.#legacyPath)
    if (legacy !== undefined) {
      // Invalid JSON is not an empty legacy store: fail adoption before any
      // migration can delete or overwrite the user's original document.
      this.#document = decodeDocument(JSON.stringify(JSON.parse(legacy)))
      this.#sharedDocument = this.#document
      this.#legacySessions = {
        groups: this.#document.groups,
        sessionPrompts: this.#document.sessionPrompts,
      }
      this.#needsMigration = true
      this.#document = { ...this.#document, groups: this.#document.groups.map(group => ({ ...group, sessionIds: [] })), sessionPrompts: {} }
      this.#files = { groups: new Map(), executions: new Map() }
      this.#droppedExecutions = 0
      this.#orders = seedOrders(this.#document)
      this.#legacy = true
      this.#manifest = false
      this.#exists = true
      return
    }
    this.#document = emptyDocument()
    this.#files = { groups: new Map(), executions: new Map() }
    this.#orders = { groups: new Map(), executions: new Map() }
    this.#droppedExecutions = 0
    this.#legacy = false
    this.#manifest = false
    this.#exists = false
  }

  async #hasSplitFiles() {
    for (const kind of Object.values(PROJECT_RECORD_DIRECTORIES)) {
      if ((await listRecordFiles(join(this.#directory, kind))).length > 0) return true
    }
    return false
  }

  /** Recover legacy Sessions even when a migration left split files behind. */
  async #readLegacySessions() {
    const legacy = await readTextIfExists(this.#legacyPath)
    if (legacy === undefined) {
      this.#legacy = false
      return
    }
    const document = decodeDocument(JSON.stringify(JSON.parse(legacy)))
    this.#legacySessions = {
      groups: [...this.#legacySessions.groups, ...document.groups],
      sessionPrompts: { ...document.sessionPrompts, ...this.#legacySessions.sessionPrompts },
    }
    this.#needsMigration = true
    this.#migratedSessions = true
    this.#legacy = true
  }

  async #loadSplit() {
    const files = {
      groups: new Map(),
      executions: new Map(),
    }
    const rawGroups = []
    const rawExecutions = []
    const rawSessions = []
    const groupOrders = new Map()
    const executionOrders = new Map()
    const telemetry = { dropped: 0 }

    for (const name of await listRecordFiles(join(this.#directory, PROJECT_RECORD_DIRECTORIES.groups))) {
      const path = join(this.#directory, PROJECT_RECORD_DIRECTORIES.groups, name)
      const text = await readFile(path, 'utf8')
      files.groups.set(name, text)
      const record = parseRecord(text, path)
      if (typeof record.id !== 'string' || record.id === '') throw new Error(`project group record ${path} has no id`)
      // This used to be a shared field. Re-save once so inspection also heals
      // old checkouts instead of leaving the local-only preference in Git.
      if (Object.hasOwn(record, 'expanded')) this.#needsMigration = true
      if (Number.isSafeInteger(record.order)) groupOrders.set(record.id, record.order)
      rawGroups.push({ ...record, workspaceId: 'project', sessionIds: [] })
    }
    for (const name of await listRecordFiles(join(this.#directory, PROJECT_RECORD_DIRECTORIES.executions))) {
      const path = join(this.#directory, PROJECT_RECORD_DIRECTORIES.executions, name)
      const text = await readFile(path, 'utf8')
      files.executions.set(name, text)
      const record = parseRecord(text, path)
      if (typeof record.id !== 'string' || record.id === '') throw new Error(`project execution record ${path} has no id`)
      if (Number.isSafeInteger(record.order)) executionOrders.set(record.id, record.order)
      // Validate now, before the document decode below re-validates: a record
      // file the current validators refuse (written by a newer release) must
      // still be counted, so the gap in the list is explained, not just
      // visible. Counting lives here — the only pass over the record files —
      // so the telemetry equals the number of files the lists are missing.
      // The probe keeps the document decode's own refusals out of this count.
      const probe = {}
      if (parseExecution({ ...record, workspaceId: 'project' }, probe) === undefined) {
        telemetry.dropped += 1
      }
      rawExecutions.push({ ...record, workspaceId: 'project' })
    }
    for (const name of await listRecordFiles(join(this.#directory, 'sessions'))) {
      const path = join(this.#directory, 'sessions', name)
      const text = await readFile(path, 'utf8')
      const record = parseRecord(text, path)
      if (typeof record.id !== 'string' || record.id === '') throw new Error(`project session record ${path} has no id`)
      if (record.prompt !== undefined && typeof record.prompt !== 'string') {
        throw new Error(`project session record ${path} has a non-string prompt`)
      }
      if (record.groupId !== undefined && (typeof record.groupId !== 'string' || record.groupId === '')) {
        throw new Error(`project session record ${path} has an invalid groupId`)
      }
      if (record.order !== undefined && !Number.isSafeInteger(record.order)) {
        throw new Error(`project session record ${path} has an invalid order`)
      }
      rawSessions.push(record)
    }

    const groupById = new Map(rawGroups.map(group => [group.id, group]))
    const sessionPrompts = {}
    rawSessions
      .filter(session => session.groupId !== undefined)
      .sort((left, right) => {
        const leftOrder = Number.isSafeInteger(left.order) ? left.order : 0
        const rightOrder = Number.isSafeInteger(right.order) ? right.order : 0
        if (leftOrder !== rightOrder) return leftOrder - rightOrder
        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
      })
      .forEach((session) => {
        const group = groupById.get(session.groupId)
        if (group !== undefined) group.sessionIds.push(session.id)
      })
    for (const session of rawSessions) {
      if (typeof session.prompt === 'string' && session.prompt.trim() !== '') {
        sessionPrompts[session.id] = session.prompt
      }
    }
    this.#legacySessions = { groups: rawGroups, sessionPrompts }
    this.#needsMigration ||= rawSessions.length > 0
    this.#migratedSessions = rawSessions.length > 0

    const document = decodeDocument(JSON.stringify({
      version: STORE_VERSION,
      groups: rawGroups,
      executions: rawExecutions,
      sessionPrompts: {},
    }))
    document.groups.sort((left, right) => compareRecords(left, right, groupOrders))
    document.executions.sort((left, right) => compareRecords(left, right, executionOrders))
    this.#document = document
    this.#sharedDocument = document
    this.#files = files
    this.#orders = { groups: groupOrders, executions: executionOrders }
    // The per-file loop above is the one count that matters: it validates
    // exactly the record files on disk, so the telemetry equals the number of
    // files the execution lists are missing. The document decode re-validates
    // without telemetry — its drops are already counted here.
    this.#droppedExecutions = telemetry.dropped
  }

  /**
   * Persist one full document. Only record files whose serialized content
   * changed are written, and record files that disappeared are removed, so an
   * edit shows up as a diff in exactly the records it touched.
   */
  async replace(document) {
    // A caller enabling persistence may hand us a fresh store whose
    // directory already held a previous activation. Adopt what is there so
    // unchanged records are not rewritten, then overwrite with the handed
    // document below.
    await this.#ready()

    const next = {
      version: STORE_VERSION,
      groups: document.groups.map(group => ({ ...group, sessionIds: [] })),
      executions: document.executions ?? [],
      sessionPrompts: {},
    }

    const groupOrders = assignOrders(
      next.groups.map(group => ({ id: group.id, scope: group.parentId ?? null })),
      groupScopes(this.#document),
      this.#orders.groups,
    )
    const executionOrders = assignOrders(
      next.executions.map(execution => ({ id: execution.id, scope: execution.groupId ?? null })),
      executionScopes(this.#document),
      this.#orders.executions,
    )

    const groupTargets = new Map()
    for (const group of next.groups) {
      groupTargets.set(`${encodeRecordId(group.id)}.json`, serializeRecord({
        id: group.id,
        ...(group.parentId === undefined ? {} : { parentId: group.parentId }),
        name: group.name,
        prompt: group.prompt,
        directory: group.directory,
        createdAt: group.createdAt,
        order: groupOrders.get(group.id),
      }))
    }
    const executionTargets = new Map()
    for (const execution of next.executions) {
      executionTargets.set(`${encodeRecordId(execution.id)}.json`, serializeRecord({
        id: execution.id,
        ...(execution.groupId === undefined ? {} : { groupId: execution.groupId }),
        name: execution.name,
        command: execution.command,
        cwd: execution.cwd,
        mode: execution.mode,
        createdAt: execution.createdAt,
        order: executionOrders.get(execution.id),
      }))
    }

    await this.#syncKind('groups', groupTargets)
    await this.#syncKind('executions', executionTargets)
    if (!this.#manifest) {
      await this.#writeFile(this.#manifestPath, PROJECT_MANIFEST)
      this.#manifest = true
    }
    // Drop any single-file document left by an older plugin (or a directory
    // that carried both shapes) once the split records are durable.
    try {
      await unlink(this.#legacyPath)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    this.#legacy = false
    this.#document = next
    this.#sharedDocument = next
    this.#orders = {
      groups: groupOrders,
      executions: executionOrders,
    }
    this.#exists = true
  }

  async #syncKind(kind, target) {
    const directory = join(this.#directory, PROJECT_RECORD_DIRECTORIES[kind])
    await mkdir(directory, { recursive: true })
    for (const name of await listRecordFiles(directory)) {
      if (!target.has(name)) {
        try {
          await unlink(join(directory, name))
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
      }
    }
    for (const [name, text] of target) {
      if (this.#files[kind].get(name) === text) continue
      await this.#writeFile(join(directory, name), text)
    }
    this.#files[kind] = new Map(target)
  }

  async #writeFile(path, text) {
    await mkdir(dirname(path), { recursive: true })
    const temp = join(dirname(path), `.${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.tmp`)
    await writeFile(temp, text, 'utf8')
    await rename(temp, path)
  }

  /** Delete the whole plugin-owned project directory, leaving sibling `.dsh` files alone. */
  async remove() {
    await rm(this.#directory, { recursive: true, force: true })
    try {
      await rmdir(dirname(this.#directory))
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY' && error?.code !== 'EEXIST') throw error
    }
    this.#document = emptyDocument()
    this.#files = { groups: new Map(), executions: new Map() }
    this.#orders = { groups: new Map(), executions: new Map() }
    this.#exists = false
    this.#legacy = false
    this.#manifest = false
  }

  /** Remove legacy project Session files after their local copy is durable. */
  async removeLegacySessions() {
    await rm(join(this.#directory, 'sessions'), { recursive: true, force: true })
    this.#legacySessions = { groups: [], sessionPrompts: {} }
    this.#needsMigration = false
  }
}

/** Shared project records only; machine-local fields are stripped before writing. */
function projectSlice(document, workspaceId) {
  return {
    ...emptyDocument(),
    groups: document.groups.filter(group => group.workspaceId === workspaceId)
      .map(({ expanded: _expanded, ...group }) => ({ ...group, sessionIds: [] })),
    executions: (document.executions ?? []).filter(execution => execution.workspaceId === workspaceId),
  }
}

/**
 * Overlay private Session state and expanded preferences on shared project
 * groups. Existing machine values win; records found only in an old project
 * are imported. Orphan prompts survive even when their group no longer exists.
 */
function withLocalSessions(project, local, legacy = { groups: [], sessionPrompts: {} }) {
  const projectIds = new Set(project.groups.map(group => group.id))
  const localMembership = new Set(local.groups
    .filter(group => projectIds.has(group.id))
    .flatMap(group => group.sessionIds))
  const sessionPrompts = { ...legacy.sessionPrompts, ...local.sessionPrompts }
  const groups = project.groups.map((group) => {
    const localGroup = local.groups.find(entry => entry.id === group.id)
    const localIds = localGroup?.sessionIds ?? []
    const legacyIds = legacy.groups.filter(entry => entry.id === group.id).flatMap(entry => entry.sessionIds)
    return {
      ...group,
      expanded: localGroup?.expanded !== false,
      sessionIds: [...new Set([...localIds, ...legacyIds.filter(id => !localMembership.has(id))])],
    }
  })
  return { ...project, groups, sessionPrompts }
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
 * stores. Shared groups and executions move between the two; Session
 * membership, order, prompt snapshots, and group expanded state always remain
 * in the local store. Every operation shares one queue, so a migration cannot
 * interleave with a mutation.
 */
export class WorkspaceStore {
  #local
  /** workspaceId → { store, document } for project-backed Workspaces. */
  #projects = new Map()
  #document = emptyDocument()
  #localDocument = emptyDocument()
  /** Sum of every adopted project store's unreadable execution records. */
  #droppedExecutions = 0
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
      this.#refresh()
    })()
    await this.#loading
  }

  /** The local slice of one Workspace, including every private snapshot. */
  #sliceOf(document, workspaceId) {
    const slice = workspaceSlice(document, workspaceId)
    return { ...slice, sessionPrompts: { ...(this.#localDocument.sessionPrompts ?? {}) } }
  }

  /** The complete private document; project-backed Sessions stay here too. */
  #localPart(document) {
    return {
      ...emptyDocument(),
      groups: document.groups,
      executions: document.executions ?? [],
      sessionPrompts: document.sessionPrompts ?? {},
    }
  }

  #refresh() {
    const parts = [...this.#projects.entries()].map(([workspaceId, project]) => this.#sliceOf(project.document, workspaceId))
    const excluded = new Set(this.#projects.keys())
    const local = {
      ...this.#localDocument,
      groups: this.#localDocument.groups.filter(group => !excluded.has(group.workspaceId)),
      executions: (this.#localDocument.executions ?? []).filter(execution => !excluded.has(execution.workspaceId)),
    }
    this.#document = mergeDocuments(this.#document, local, ...parts)
  }

  /** Recount every adopted project store's refused execution records. */
  #refreshDropped() {
    this.#droppedExecutions
      = [...this.#projects.values()].reduce((sum, project) => sum + project.store.droppedExecutions, 0)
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
    this.#refresh()
  }

  /** Workspace ids whose configuration lives in their project directory. */
  projectWorkspaces() {
    return [...this.#projects.keys()]
  }

  /**
   * How many execution records the adopted stores refused, across every
   * project-backed Workspace. A nonzero count means the execution lists are
   * silently incomplete — usually a store written by a newer plugin release
   * than the one running — and the browser should say so instead of showing
   * a quietly short list.
   */
  droppedExecutions() {
    return this.#droppedExecutions
  }

  async write(mutate) {
    return this.#enqueue(async () => {
      await this.#ready()
      const next = mutate(this.#document)
      // Project files receive only shared records. Local-only mutations skip
      // them entirely and are committed to the machine document below.
      for (const [workspaceId, project] of this.#projects) {
        const after = projectSlice(next, workspaceId)
        if (JSON.stringify(projectSlice(project.document, workspaceId)) === JSON.stringify(after)) continue
        await project.store.replace(after)
        project.document = this.#sliceOf(next, workspaceId)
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
    const store = new ProjectStore(workspacePath)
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
  #adopt(workspaceId, project, legacy = { groups: [], sessionPrompts: {} }) {
    this.#projects.set(workspaceId, project)
    // Keep the private records locally even though their shared group
    // metadata now comes from the project. The visible tree hides these local
    // copies and uses the overlaid project document above.
    this.#localDocument = {
      ...this.#localDocument,
      groups: [...this.#localDocument.groups.filter(group => group.workspaceId !== workspaceId), ...project.document.groups],
      executions: (this.#localDocument.executions ?? []).filter(execution => execution.workspaceId !== workspaceId),
      sessionPrompts: { ...this.#localDocument.sessionPrompts, ...project.document.sessionPrompts },
    }
    this.#refresh()
    this.#refreshDropped()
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
      const current = this.#projects.get(workspaceId)
      if (current !== undefined) {
        await current.store.reload()
        current.document = current.store.sharedDocument
        this.#refreshDropped()
        await this.#recoverSessions(workspaceId, current, current.store.legacySessions)
        return true
      }
    const project = await this.#readProject(workspaceId, workspacePath)
      // No file at the Workspace's project path means persistence was never
      // turned on there; an unreadable one is an error worth reporting.
      if (!project.store.exists) return false
      // Copy first. Only after every recovered Session is durable locally may
      // the old project Session files and legacy single document be removed.
      await this.#recoverSessions(workspaceId, project, project.store.legacySessions)
      this.#adopt(workspaceId, project)
      return true
    })
  }

  /** Copy legacy project Sessions locally before every destructive cleanup. */
  async #recoverSessions(workspaceId, project, legacy = { groups: [], sessionPrompts: {} }) {
    project.document = {
      ...project.store.sharedDocument,
      groups: project.store.sharedDocument.groups.map(group => ({ ...group, workspaceId })),
      executions: (project.store.sharedDocument.executions ?? []).map(execution => ({ ...execution, workspaceId })),
    }
    project.document = withLocalSessions(project.document, this.#localDocument, legacy)
    await this.#local.write(local => ({
      ...local,
      groups: [...local.groups.filter(group => group.workspaceId !== workspaceId), ...project.document.groups],
      executions: (local.executions ?? []).filter(execution => execution.workspaceId !== workspaceId),
      sessionPrompts: { ...local.sessionPrompts, ...project.document.sessionPrompts },
    }))
    this.#localDocument = await this.#local.read()
    // Recover the local view preference before rewriting the old project copy.
    if (project.store.needsMigration) await project.store.replace(project.document)
    await project.store.removeLegacySessions()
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
        // Only shared records move. The local Session and view-state document
        // is untouched.
        const slice = this.#sliceOf(this.#document, workspaceId)
        const store = new ProjectStore(workspacePath)
        await store.replace(slice)
        if (store.migratedSessions) await store.removeLegacySessions()
        this.#adopt(workspaceId, { store, document: slice })
      } else {
        if (current === undefined) return false
        // The returning slice joins the local document as it is: the merged
        // result already is the complete local document, so it is taken
        // as-is rather than filtered again against the pre-move view.
        const retained = {
          ...this.#localDocument,
          groups: this.#localDocument.groups.filter(group => group.workspaceId !== workspaceId),
          executions: (this.#localDocument.executions ?? []).filter(execution => execution.workspaceId !== workspaceId),
        }
        const local = mergeDocuments(this.#document, retained, this.#sliceOf(this.#document, workspaceId))
        local.sessionPrompts = { ...this.#localDocument.sessionPrompts }
        // The local document is durable before the project copy is removed,
        // so a failed write never loses the only remaining copy.
        await this.#local.replace(local)
        await current.store.remove()
        this.#projects.delete(workspaceId)
        this.#localDocument = local
        this.#refresh()
        this.#refreshDropped()
      }
      return enabled
    })
  }
}
