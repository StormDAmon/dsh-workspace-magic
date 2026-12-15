/**
 * Host half of `@local/dsh-workspace-magic`.
 *
 * Owns the durable group document and one owner-only JSON endpoint the browser
 * half calls. Groups are application data (how a person arranges sessions and
 * which starter prompt opens a session inside each group), so they live here
 * rather than in a Session log: archiving or deleting a Session never rewrites
 * group membership, and a group outlives the Sessions it lists.
 *
 * Transport: `ctx.connection.fetch` registers an exact route on the shared
 * `/api` channel, which admits only the owner Peer and answers 403 to every
 * other principal. Without a Connection service the plugin stays loaded and
 * warns instead of throwing, so a headless composition still boots.
 *
 * @module @local/dsh-workspace-magic
 */

import { randomUUID } from 'node:crypto'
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

/** Resolve the DSH home without importing another package's module. */
function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured !== '') return configured
  return join(process.env.HOME ?? process.env.USERPROFILE ?? '.', '.dsh')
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
 * Reject a name already used inside one Workspace.
 * @param {object} document - current document.
 * @param {string} workspaceId - owning Workspace.
 * @param {string} name - requested name.
 * @param {string} [exceptId] - group allowed to keep the name.
 */
function assertNameFree(document, workspaceId, name, exceptId) {
  const taken = document.groups.some(group => group.workspaceId === workspaceId
    && group.id !== exceptId
    && group.name.toLocaleLowerCase() === name.toLocaleLowerCase())
  if (taken) throw new OpError('duplicate-name', `a group named "${name}" already exists in this workspace`)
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
        // A duplicate is refused rather than silently suffixed: the browser
        // shows the same conflict inline, so both faces agree on one rule.
        assertNameFree(document, workspaceId, requested)
        const group = {
          id: randomUUID(),
          workspaceId,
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

  renameGroup(payload) {
    const name = requireText(payload.name, 'name', MAX_NAME_LENGTH)
    return {
      write: (document) => {
        const group = findGroup(document, payload.id)
        assertNameFree(document, group.workspaceId, name, group.id)
        return {
          ...document,
          groups: document.groups.map(entry => (entry.id === group.id ? { ...entry, name } : entry)),
        }
      },
    }
  },

  setPrompt(payload) {
    const prompt = optionalText(payload.prompt, 'prompt', MAX_PROMPT_LENGTH)
    return {
      write: (document) => {
        const group = findGroup(document, payload.id)
        return {
          ...document,
          groups: document.groups.map(entry => (entry.id === group.id ? { ...entry, prompt } : entry)),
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
        return { ...document, groups: document.groups.filter(entry => entry.id !== group.id) }
      },
    }
  },

  addSession(payload) {
    const sessionId = requireText(payload.sessionId, 'sessionId', 200)
    return {
      write: (document) => {
        const group = findGroup(document, payload.id)
        if (group.sessionIds.includes(sessionId)) return document
        if (group.sessionIds.length >= MAX_GROUP_SESSIONS) {
          throw new OpError('too-many-sessions', `a group lists at most ${MAX_GROUP_SESSIONS} sessions`)
        }
        // A Session sits in at most one group per Workspace: adding it
        // elsewhere moves it instead of duplicating it.
        return {
          ...document,
          groups: document.groups.map((entry) => {
            const without = entry.sessionIds.filter(id => id !== sessionId)
            if (entry.id === group.id) return { ...entry, sessionIds: [...without, sessionId] }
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
    if (prepared.read === true) {
      const document = await store.read()
      return json({ ok: true, value: { groups: document.groups } })
    }
    await store.write(document => prepared.write(document))
    const document = await store.read()
    return json({ ok: true, value: { groups: document.groups } })
  } catch (error) {
    if (error instanceof OpError) return json({ ok: false, code: error.code, message: error.message }, 400)
    throw error
  }
}

/**
 * Register the group endpoint and its durable store.
 * @param {object} ctx - Host plugin context.
 */
export function apply(ctx) {
  const store = new GroupStore(join(dshHome(), 'workspace-magic', 'groups.json'))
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
}
