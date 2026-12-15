/**
 * Host half of `@local/dsh-workspace-magic`.
 *
 * Owns the durable group document and one owner-only JSON endpoint the browser
 * half calls. Groups are application data (how a person arranges sessions into
 * nested trees and which starter prompt opens a session inside each group), so
 * they live here rather than in a Session log: archiving or deleting a Session
 * never rewrites group membership, and a group outlives the Sessions it lists.
 *
 * Transport: `ctx.connection.fetch` registers an exact route on the shared
 * `/api` channel, which admits only the owner Peer and answers 403 to every
 * other principal. Without a Connection service the plugin stays loaded and
 * warns instead of throwing, so a headless composition still boots.
 *
 * @module @local/dsh-workspace-magic
 */

import { randomUUID } from 'node:crypto'
import { readRun, startBackgroundRun } from './executions.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GroupStore } from './store.js'

/** Absolute route the browser half calls. */
const ROUTE_PATH = '/api/workspace-magic'

/** Longest accepted group name, in UTF-16 code units. */
const MAX_NAME_LENGTH = 80
/** Longest accepted starter prompt, in UTF-16 code units. */
const MAX_PROMPT_LENGTH = 20_000
/** Most Sessions one group may list. */
const MAX_GROUP_SESSIONS = 500
/** Deepest accepted nesting: a top-level group sits at level 1. */
const MAX_GROUP_DEPTH = 8
/** Longest accepted concatenated group prompt: every level at its limit, joined by blank lines. */
const MAX_SESSION_PROMPT_LENGTH = MAX_PROMPT_LENGTH * MAX_GROUP_DEPTH + 2 * (MAX_GROUP_DEPTH - 1)
/** Longest accepted execution name, in UTF-16 code units. */
const MAX_EXECUTION_NAME_LENGTH = 120
/** Longest accepted execution command, in UTF-16 code units. */
const MAX_EXECUTION_COMMAND_LENGTH = 20_000
/** Longest accepted execution working directory, in UTF-16 code units. */
const MAX_EXECUTION_CWD_LENGTH = 4_096

/** Resolve the DSH home without importing another package's module. */
function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured !== '') return configured
  return join(process.env.HOME ?? process.env.USERPROFILE ?? '.', '.dsh')
}

/** Result of the one probe behind {@linkcode dshRuntimeVersion}. */
let runtimeVersionProbe

/**
 * Read the running DSH release from the installation anchor. `DSH_INSTALL_DIR`
 * names the CLI package directory, whose manifest is the authority for the
 * running release. The answer rides on every group response, so the browser
 * half can compare it against the release this build was adapted against and
 * announce compatibility mode while it differs. Probed once, then cached; any
 * failure yields undefined, which simply silences the announcement.
 * @returns {string | undefined} the running version, when readable.
 */
function dshRuntimeVersion() {
  runtimeVersionProbe ??= (() => {
    try {
      const anchor = process.env.DSH_INSTALL_DIR
      if (typeof anchor !== 'string' || anchor === '') return undefined
      const manifest = JSON.parse(readFileSync(join(anchor, 'package.json'), 'utf8'))
      return typeof manifest?.version === 'string' ? manifest.version : undefined
    } catch {
      return undefined
    }
  })()
  return runtimeVersionProbe
}

/** One rejected operation with a stable code the browser can branch on. */
class OpError extends Error {
  /**
   * @param {string} code - stable failure code.
   * @param {string} message - human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** Require a non-empty trimmed string. */
function requireText(value, field, max) {
  if (typeof value !== 'string') throw new OpError('invalid-argument', `${field} must be a string`)
  const text = value.trim()
  if (text === '') throw new OpError('invalid-argument', `${field} must not be empty`)
  if (text.length > max) throw new OpError('invalid-argument', `${field} exceeds ${max} characters`)
  return text
}

/** Read an optional string, kept verbatim apart from its length. */
function optionalText(value, field, max) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new OpError('invalid-argument', `${field} must be a string`)
  if (value.length > max) throw new OpError('invalid-argument', `${field} exceeds ${max} characters`)
  return value
}

/**
 * Find one group by id or fail.
 * @param {object} document - current document.
 * @param {unknown} id - requested group id.
 * @returns {object} the group record.
 */
function findGroup(document, id) {
  if (typeof id !== 'string' || id === '') throw new OpError('invalid-argument', 'id must be a string')
  const group = document.groups.find(entry => entry.id === id)
  if (group === undefined) throw new OpError('not-found', `group ${id} does not exist`)
  return group
}

/**
 * Nesting fact about the document: how deep a group sits. A defensive `seen`
 * set keeps a corrupt document from looping forever.
 * @param {object} document - current document.
 * @param {object} group - group to measure.
 * @returns {number} one-based level; a top-level group is level 1.
 */
function levelOf(document, group) {
  let level = 1
  const seen = new Set([group.id])
  let cursor = group
  while (typeof cursor.parentId === 'string') {
    if (seen.has(cursor.parentId)) return level
    seen.add(cursor.parentId)
    const parent = document.groups.find(entry => entry.id === cursor.parentId)
    if (parent === undefined) return level
    cursor = parent
    level += 1
  }
  return level
}

/** Height of the subtree rooted at one group; a leaf is 1. */
function subtreeHeight(document, group) {
  let height = 1
  for (const child of document.groups) {
    if (child.parentId === group.id) height = Math.max(height, 1 + subtreeHeight(document, child))
  }
  return height
}

/**
 * Reject a parent that would drag a group into another Workspace or past the
 * depth cap. `extraDepth` is how much of a subtree will hang below the parent:
 * 1 for a fresh group, the moved subtree's height for a re-parent.
 * Cycle rejection lives with the writers, which know the group.
 */
function assertParentUsable(document, workspaceId, parent, extraDepth = 1) {
  if (parent.workspaceId !== workspaceId) {
    throw new OpError('invalid-parent', 'a parent group must belong to the same workspace')
  }
  if (levelOf(document, parent) + extraDepth > MAX_GROUP_DEPTH) {
    throw new OpError('too-deep', `groups nest at most ${MAX_GROUP_DEPTH} levels deep`)
  }
}

/**
 * Reject a name already used among the sibling groups of one Workspace:
 * siblings share a parent, so two nested branches may reuse a name and menus
 * disambiguate with the full path.
 * @param {object} document - current document.
 * @param {string} workspaceId - owning Workspace.
 * @param {string} name - requested name.
 * @param {string} [exceptId] - group allowed to keep the name.
 * @param {string} [parentId] - parent whose siblings must be name-free.
 */
function assertNameFree(document, workspaceId, name, exceptId, parentId) {
  const taken = document.groups.some(group => group.workspaceId === workspaceId
    && (group.parentId ?? undefined) === (parentId ?? undefined)
    && group.id !== exceptId
    && group.name.toLocaleLowerCase() === name.toLocaleLowerCase())
  if (taken) throw new OpError('duplicate-name', `a group named "${name}" already exists at this level in this workspace`)
}

/**
 * Every mutation: it receives the current document and returns the next one, so
 * the store's serialized `write()` stays the only concurrency boundary.
 * An operation returns either `{ read: true }` or `{ write(document) }`.
 */
const OPERATIONS = {
  state() {
    return { read: true }
  },

  createGroup(payload) {
    const workspaceId = requireText(payload.workspaceId, 'workspaceId', 200)
    const requested = payload.name === undefined || payload.name === null
      ? 'New group'
      : requireText(payload.name, 'name', MAX_NAME_LENGTH)
    const prompt = optionalText(payload.prompt, 'prompt', MAX_PROMPT_LENGTH)
    return {
      write: (document) => {
        // Nesting is optional: an absent or empty parentId places the group at
        // the top level of its Workspace.
        let parentId
        if (payload.parentId !== undefined && payload.parentId !== null && payload.parentId !== '') {
          const parent = findGroup(document, payload.parentId)
          assertParentUsable(document, workspaceId, parent)
          parentId = parent.id
        }
        // A duplicate is refused rather than silently suffixed: the browser
        // shows the same conflict inline, so both faces agree on one rule.
        assertNameFree(document, workspaceId, requested, undefined, parentId)
        const group = {
          id: randomUUID(),
          workspaceId,
          parentId,
          name: requested,
          prompt,
          sessionIds: [],
          createdAt: Date.now(),
          expanded: true,
        }
        return { ...document, groups: [...document.groups, group] }
      },
    }
  },

  /**
   * Edit one group's name and starter prompt in a single atomic write, so a
   * rejected name never leaves the prompt half-applied.
   */
  editGroup(payload) {
    const name = requireText(payload.name, 'name', MAX_NAME_LENGTH)
    const prompt = optionalText(payload.prompt, 'prompt', MAX_PROMPT_LENGTH)
    return {
      write: (document) => {
        const group = findGroup(document, payload.id)
        assertNameFree(document, group.workspaceId, name, group.id, group.parentId)
        return {
          ...document,
          groups: document.groups.map(entry => (entry.id === group.id ? { ...entry, name, prompt } : entry)),
        }
      },
    }
  },

  /**
   * Re-parent one group. An absent, null, or empty parentId moves it to the
   * top level; the move is refused when it would cross Workspaces, form a
   * cycle, exceed the depth cap, or collide with a sibling's name.
   */
  moveGroup(payload) {
    return {
      write: (document) => {
        const group = findGroup(document, payload.id)
        if (payload.parentId === undefined || payload.parentId === null || payload.parentId === '') {
          assertNameFree(document, group.workspaceId, group.name, group.id, undefined)
          return {
            ...document,
            groups: document.groups.map(entry => (entry.id === group.id ? { ...entry, parentId: undefined } : entry)),
          }
        }
        const parent = findGroup(document, payload.parentId)
        // The moved subtree keeps its height, so the cap counts all of it,
        // not just the group's own new level.
        assertParentUsable(document, group.workspaceId, parent, subtreeHeight(document, group))
        // Walking up from the new parent must never reach the group itself;
        // otherwise the subtree would become its own ancestor and vanish from
        // every tree render.
        const seen = new Set([group.id])
        let cursor = parent
        while (cursor !== undefined) {
          if (seen.has(cursor.id)) {
            throw new OpError('invalid-parent', 'a group cannot move under itself or one of its descendants')
          }
          seen.add(cursor.id)
          cursor = document.groups.find(entry => entry.id === cursor.parentId)
        }
        assertNameFree(document, group.workspaceId, group.name, group.id, parent.id)
        return {
          ...document,
          groups: document.groups.map(entry => (entry.id === group.id ? { ...entry, parentId: parent.id } : entry)),
        }
      },
    }
  },

  setExpanded(payload) {
    if (typeof payload.expanded !== 'boolean') {
      throw new OpError('invalid-argument', 'expanded must be a boolean')
    }
    const expanded = payload.expanded
    return {
      write: (document) => {
        const group = findGroup(document, payload.id)
        return {
          ...document,
          groups: document.groups.map(entry => (entry.id === group.id ? { ...entry, expanded } : entry)),
        }
      },
    }
  },

  deleteGroup(payload) {
    return {
      write: (document) => {
        const group = findGroup(document, payload.id)
        // Subgroups move up one level rather than vanishing with their parent:
        // deleting a group never takes prompts or members with it.
        // Executions owned by the deleted group fall back to the Workspace's
        // top level so the user does not lose them.
        return {
          ...document,
          groups: document.groups.flatMap((entry) => {
            if (entry.id === group.id) return []
            return [entry.parentId === group.id ? { ...entry, parentId: group.parentId } : entry]
          }),
          executions: (document.executions ?? []).map(entry => (entry.groupId === group.id
            ? { ...entry, groupId: undefined }
            : entry)),
        }
      },
    }
  },

  createExecution(payload) {
    const workspaceId = requireText(payload.workspaceId, 'workspaceId', 200)
    const name = requireText(payload.name, 'name', MAX_EXECUTION_NAME_LENGTH)
    const command = requireText(payload.command, 'command', MAX_EXECUTION_COMMAND_LENGTH)
    const cwd = requireText(payload.cwd, 'cwd', MAX_EXECUTION_CWD_LENGTH)
    const mode = payload.mode === 'background' ? 'background' : 'terminal'
    if (payload.mode !== undefined && payload.mode !== 'terminal' && payload.mode !== 'background') {
      throw new OpError('invalid-argument', 'mode must be "terminal" or "background"')
    }
    return {
      write: (document) => {
        let groupId
        if (payload.groupId !== undefined && payload.groupId !== null && payload.groupId !== '') {
          const group = findGroup(document, payload.groupId)
          if (group.workspaceId !== workspaceId) {
            throw new OpError('invalid-argument', 'the group must belong to the same workspace')
          }
          groupId = group.id
        }
        const execution = {
          id: randomUUID(),
          workspaceId,
          groupId,
          name,
          command,
          cwd,
          mode,
          createdAt: Date.now(),
        }
        return { ...document, executions: [...(document.executions ?? []), execution] }
      },
    }
  },

  editExecution(payload) {
    if (typeof payload.id !== 'string' || payload.id === '') {
      throw new OpError('invalid-argument', 'id must be a string')
    }
    const name = requireText(payload.name, 'name', MAX_EXECUTION_NAME_LENGTH)
    const command = requireText(payload.command, 'command', MAX_EXECUTION_COMMAND_LENGTH)
    const cwd = requireText(payload.cwd, 'cwd', MAX_EXECUTION_CWD_LENGTH)
    const mode = payload.mode === 'background' ? 'background' : 'terminal'
    if (payload.mode !== undefined && payload.mode !== 'terminal' && payload.mode !== 'background') {
      throw new OpError('invalid-argument', 'mode must be "terminal" or "background"')
    }
    return {
      write: (document) => {
        const execution = (document.executions ?? []).find(entry => entry.id === payload.id)
        if (execution === undefined) throw new OpError('not-found', `execution ${payload.id} does not exist`)
        return {
          ...document,
          executions: (document.executions ?? []).map(entry => (entry.id === execution.id
            ? { ...entry, name, command, cwd, mode }
            : entry)),
        }
      },
    }
  },

  deleteExecution(payload) {
    if (typeof payload.id !== 'string' || payload.id === '') {
      throw new OpError('invalid-argument', 'id must be a string')
    }
    return {
      write: (document) => {
        const execution = (document.executions ?? []).find(entry => entry.id === payload.id)
        if (execution === undefined) throw new OpError('not-found', `execution ${payload.id} does not exist`)
        return {
          ...document,
          executions: (document.executions ?? []).filter(entry => entry.id !== execution.id),
        }
      },
    }
  },

  /**
   * Start one background execution. `terminal` executions are driven by the
   * browser (they need a live sidebar terminal), so the Host refuses them
   * here with a clear code instead of silently doing nothing.
   */
  runExecution(payload) {
    return {
      run: async (document, context) => {
        const execution = (document.executions ?? []).find(entry => entry.id === payload.id)
        if (execution === undefined) throw new OpError('not-found', `execution ${payload.id} does not exist`)
        if (execution.mode !== 'background') {
          throw new OpError('not-background', 'this execution runs in the sidebar terminal, not in the background')
        }
        return { run: context.startBackgroundRun(execution) }
      },
    }
  },

  executionRun(payload) {
    return {
      run: async (_document, context) => {
        if (typeof payload.runId !== 'string' || payload.runId === '') {
          throw new OpError('invalid-argument', 'runId must be a string')
        }
        const run = context.getRun(payload.runId)
        if (run === undefined) throw new OpError('not-found', `run ${payload.runId} does not exist`)
        return { run }
      },
    }
  },

  addSession(payload) {
    const sessionId = requireText(payload.sessionId, 'sessionId', 200)
    const prompt = optionalText(payload.prompt, 'prompt', MAX_SESSION_PROMPT_LENGTH)
    return {
      write: (document) => {
        const group = findGroup(document, payload.id)
        const sessionPrompts = document.sessionPrompts ?? {}
        // Snapshot the prompt once, when the Session is started from a group.
        // Moves into a group carry no prompt, and later edits to the group must
        // not rewrite a Session's context, so an existing snapshot wins.
        const next = prompt.trim() !== '' && sessionPrompts[sessionId] === undefined
          ? { ...document, sessionPrompts: { ...sessionPrompts, [sessionId]: prompt } }
          : document
        if (group.sessionIds.includes(sessionId)) return next
        if (group.sessionIds.length >= MAX_GROUP_SESSIONS) {
          throw new OpError('too-many-sessions', `a group lists at most ${MAX_GROUP_SESSIONS} sessions`)
        }
        // A Session sits in at most one group per Workspace: adding it
        // elsewhere moves it instead of duplicating it. The Session joins the
        // top of the target group, so a Session started in the group (or
        // moved into it) is the first row under that group.
        return {
          ...next,
          groups: next.groups.map((entry) => {
            const without = entry.sessionIds.filter(id => id !== sessionId)
            if (entry.id === group.id) return { ...entry, sessionIds: [sessionId, ...without] }
            return without.length === entry.sessionIds.length ? entry : { ...entry, sessionIds: without }
          }),
        }
      },
    }
  },

  removeSession(payload) {
    const sessionId = requireText(payload.sessionId, 'sessionId', 200)
    return {
      write: (document) => {
        const group = findGroup(document, payload.id)
        return {
          ...document,
          groups: document.groups.map(entry => (entry.id === group.id
            ? { ...entry, sessionIds: entry.sessionIds.filter(id => id !== sessionId) }
            : entry)),
        }
      },
    }
  },
}

/** Answer one JSON value. */
function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Serve one JSON operation request.
 * @param {GroupStore} store - durable group document.
 * @param {Request} request - POSTed JSON body naming one operation.
 * @returns {Promise<Response>} the JSON answer.
 */
async function serve(store, request) {
  if (request.method !== 'POST') return json({ ok: false, code: 'method-not-allowed', message: 'use POST' }, 405)
  let body
  try {
    body = await request.json()
  } catch {
    return json({ ok: false, code: 'invalid-body', message: 'the body must be JSON' }, 400)
  }
  if (typeof body !== 'object' || body === null || typeof body.op !== 'string') {
    return json({ ok: false, code: 'invalid-body', message: 'the body must name an operation' }, 400)
  }
  const operation = OPERATIONS[body.op]
  if (operation === undefined) {
    return json({ ok: false, code: 'unknown-operation', message: `unknown operation ${body.op}` }, 400)
  }
  try {
    const prepared = operation(body)
    if (prepared.run !== undefined) {
      const document = await store.read()
      const value = await prepared.run(document, runContext)
      return json({ ok: true, value: { ...stateValue(document), ...value } })
    }
    if (prepared.read === true) {
      const document = await store.read()
      return json({ ok: true, value: stateValue(document) })
    }
    await store.write(document => prepared.write(document))
    const document = await store.read()
    return json({ ok: true, value: stateValue(document) })
  } catch (error) {
    if (error instanceof OpError) return json({ ok: false, code: error.code, message: error.message }, 400)
    throw error
  }
}

/** Shared state payload every successful response carries. */
function stateValue(document) {
  return {
    groups: document.groups,
    executions: document.executions ?? [],
    platform: process.platform,
    dshVersion: dshRuntimeVersion(),
  }
}

/**
 * Background execution runs kept by the Host for the life of the process.
 * They are deliberately in memory: a run ends with the process it belongs to,
 * and the browser polls `executionRun` while its page is open to learn when a
 * run finished and show the completion notice.
 */
const runs = new Map()

const runContext = {
  startBackgroundRun: execution => startBackgroundRun(execution, runs),
  getRun: id => readRun(id, runs),
}

/**
 * Register the group endpoint and its durable store.
 * @param {object} ctx - Host plugin context.
 */
export function apply(ctx) {
  const store = new GroupStore(join(dshHome(), 'workspace-magic', 'groups.json'))
  // Prompt assembly is synchronous, so the document must already be in memory
  // before the first Session assembles its system prompt.
  try {
    store.warmSync()
  } catch (error) {
    ctx.logger.warn('workspace-magic: reading the group document failed', error)
  }
  // Warm the document once so the first browser read does not pay for it.
  ctx.effect(() => {
    void store.read().catch((error) => {
      ctx.logger.warn('workspace-magic: reading the group document failed', error)
    })
    return () => {}
  }, 'workspace-magic: warm group store')

  // Declared through `ctx.inject` rather than read with `ctx.get`: Connection is
  // provided only after its own asynchronous start-up (the browser-auth secret is
  // loaded first), so a mount-order read found no service and the route was never
  // registered — the browser then saw a bare 404. The declared scope defers this
  // registration until Connection is active and withdraws it when it goes away.
  ctx.inject(['connection'], async (scope) => {
    scope.effect(() => scope.connection.fetch.register({
      path: ROUTE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => serve(store, request),
    }), `workspace-magic: ${ROUTE_PATH}`)
    // The browser can be interactive before this row finishes activating, and
    // the difference between "not yet registered" and "never registered" is
    // invisible from a 404 alone; one line per activation settles it.
    scope.logger.debug(`workspace-magic: serving ${ROUTE_PATH}`)
  })

  // A Session started from a group carries the concatenated group prompt as a
  // system-prompt section keyed by its Session id. The fragment stays the same
  // for the life of the Session (it is snapshotted at creation), so it is
  // admitted once as initial context and never shows as a system-prompt update
  // or a transcript row.
  ctx.inject(['systemPrompt'], (scope) => {
    scope.effect(() => scope.systemPrompt.section({
      name: 'workspace-magic:group-prompt',
      order: scope.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') + 1,
      interpolate: false,
      text: (context) => {
        const sessionId = context?.session?.id ?? context?.agent?.session?.id
        if (typeof sessionId !== 'string' || sessionId === '') return ''
        const prompt = store.snapshot().sessionPrompts?.[sessionId]
        return typeof prompt === 'string' ? prompt : ''
      },
    }), 'workspace-magic: group prompt')
  })
}
