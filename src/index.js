/**
 * Host half of `dsh-workspace-magic`.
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
 * @module dsh-workspace-magic
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  DismissedStore,
  disposeObservation,
  foldTurnBoundary,
} from './interrupted.js'
import { MIN_READ_VERSION, WorkspaceStore } from './store.js'
import { createTerminalManager } from './terminal.js'

/** Absolute route the browser half calls. */
const ROUTE_PATH = '/api/workspace-magic'

/** Longest accepted group name, in UTF-16 code units. */
const MAX_NAME_LENGTH = 80
/** Longest accepted starter prompt, in UTF-16 code units. */
const MAX_PROMPT_LENGTH = 20_000
/** Longest accepted group working directory, in UTF-16 code units. */
const MAX_DIRECTORY_LENGTH = 4_096
/** Most Sessions one group may list. */
const MAX_GROUP_SESSIONS = 500
/** Deepest accepted nesting: a top-level group sits at level 1. */
const MAX_GROUP_DEPTH = 8
/** Longest accepted concatenated group prompt: every level at its limit, joined by single spaces. */
const MAX_SESSION_PROMPT_LENGTH = MAX_PROMPT_LENGTH * MAX_GROUP_DEPTH + (MAX_GROUP_DEPTH - 1)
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

/** Project document directory inside a Workspace, as shown to the user. */
const PROJECT_STORE_RELATIVE = '.dsh/dsh-workspace-magic/'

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
 * Express a group directory relative to its Workspace root when the typed
 * absolute path lies inside that root, so a project-persisted group still
 * points at the same folder after a clone at another path. The Workspace
 * root itself becomes `.`, a child becomes `./<child>` with forward slashes
 * on every platform. Everything else — an empty value, an input already
 * relative, an unknown root, or a directory outside the root (a parent, a
 * sibling, another drive) — is returned exactly as given.
 * @param {string} directory - the trimmed directory as the user entered it.
 * @param {string | undefined} workspacePath - absolute Workspace directory, when known.
 * @param {{isAbsolute: (p: string) => boolean, relative: (from: string, to: string) => string, sep: string}} [paths]
 *   platform path functions; tests pass `path.win32`.
 * @returns {string} the stored form of the directory.
 */
export function toWorkspaceRelative(directory, workspacePath, paths = { isAbsolute, relative, sep }) {
  if (directory === '') return directory
  if (typeof workspacePath !== 'string' || workspacePath === '') return directory
  if (!paths.isAbsolute(directory)) return directory
  const child = paths.relative(workspacePath, directory)
  if (child === '') return '.'
  // `relative` answers with an absolute path across Windows drives and with
  // `..` segments for anything above the root; neither lies inside it.
  if (paths.isAbsolute(child) || child === '..' || child.startsWith(`..${paths.sep}`)) return directory
  return `./${child.split(paths.sep).join('/')}`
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
    return {
      run: async (_document, context) => {
        // Registered Workspaces are re-read on every request: a Workspace
        // added while the app runs is inspected here, and one whose
        // directory carries a project document becomes project-backed.
        await context.inspectWorkspaces()
        return { persistence: context.persistence(), projectDirectory: PROJECT_STORE_RELATIVE }
      },
    }
  },

  /**
   * Turn project persistence on or off for one Workspace. On moves its
   * records into the project directory; off writes them back to this machine
   * and deletes the project copy.
   */
  setPersistence(payload) {
    const workspaceId = requireText(payload.workspaceId, 'workspaceId', 200)
    if (typeof payload.enabled !== 'boolean') {
      throw new OpError('invalid-argument', 'enabled must be a boolean')
    }
    const path = typeof payload.path === 'string' ? payload.path.trim() : ''
    if (path === '') throw new OpError('invalid-argument', 'path must be the Workspace directory')
    return {
      run: async (_document, context) => {
        await context.setPersistence(workspaceId, path, payload.enabled)
        // Report what the store decided, not what was asked: a Workspace
        // whose project document could not be written stays as it was.
        return { persistence: context.persistence(), projectDirectory: PROJECT_STORE_RELATIVE }
      },
    }
  },

  createGroup(payload) {
    const workspaceId = requireText(payload.workspaceId, 'workspaceId', 200)
    const requested = payload.name === undefined || payload.name === null
      ? 'New group'
      : requireText(payload.name, 'name', MAX_NAME_LENGTH)
    const prompt = optionalText(payload.prompt, 'prompt', MAX_PROMPT_LENGTH)
    const directory = optionalText(payload.directory, 'directory', MAX_DIRECTORY_LENGTH).trim()
    return {
      write: (document, context) => {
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
          // A directory inside the Workspace is stored relative to it.
          directory: toWorkspaceRelative(directory, context.workspacePath?.(workspaceId)),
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
   * rejected name never leaves the prompt half-applied. The directory, when
   * sent, is stored relative to the group's Workspace like on creation.
   */
  editGroup(payload) {
    const name = requireText(payload.name, 'name', MAX_NAME_LENGTH)
    const prompt = optionalText(payload.prompt, 'prompt', MAX_PROMPT_LENGTH)
    // Older callers that predate the directory field leave it untouched.
    const directory = payload.directory === undefined
      ? undefined
      : optionalText(payload.directory, 'directory', MAX_DIRECTORY_LENGTH).trim()
    return {
      write: (document, context) => {
        const group = findGroup(document, payload.id)
        assertNameFree(document, group.workspaceId, name, group.id, group.parentId)
        return {
          ...document,
          groups: document.groups.map(entry => (entry.id === group.id
            ? {
              ...entry,
              name,
              prompt,
              ...(directory === undefined
                ? {}
                : { directory: toWorkspaceRelative(directory, context.workspacePath?.(group.workspaceId)) }),
            }
            : entry)),
        }
      },
    }
  },

  /**
   * Move one group under a parent and/or relative to a sibling. An absent,
   * null, or empty parentId moves it to the top level; `beforeId` or `afterId`
   * (never both) places it immediately next to that sibling, which must sit
   * under the same parent. Without an anchor the group lands after its new
   * sibling set. The move is refused when it would cross Workspaces, form a
   * cycle, exceed the depth cap, or collide with a sibling's name.
   */
  moveGroup(payload) {
    const beforeId = typeof payload.beforeId === 'string' && payload.beforeId !== ''
      ? payload.beforeId
      : undefined
    const afterId = typeof payload.afterId === 'string' && payload.afterId !== ''
      ? payload.afterId
      : undefined
    if (beforeId !== undefined && afterId !== undefined) {
      throw new OpError('invalid-argument', 'beforeId and afterId cannot both be set')
    }
    if ((payload.beforeId !== undefined && payload.beforeId !== null && typeof payload.beforeId !== 'string')
      || (payload.afterId !== undefined && payload.afterId !== null && typeof payload.afterId !== 'string')) {
      throw new OpError('invalid-argument', 'beforeId and afterId must be strings')
    }
    return {
      write: (document) => {
        const group = findGroup(document, payload.id)
        const topLevel = payload.parentId === undefined || payload.parentId === null || payload.parentId === ''
        let parent
        if (!topLevel) {
          parent = findGroup(document, payload.parentId)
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
        }
        const parentId = parent?.id
        assertNameFree(document, group.workspaceId, group.name, group.id, parentId)

        const anchorId = beforeId ?? afterId
        let anchor
        if (anchorId !== undefined) {
          if (anchorId === group.id) {
            throw new OpError('invalid-argument', 'a group cannot be placed relative to itself')
          }
          anchor = findGroup(document, anchorId)
          if (anchor.workspaceId !== group.workspaceId) {
            throw new OpError('invalid-parent', 'the anchor group must belong to the same workspace')
          }
          if ((anchor.parentId ?? undefined) !== parentId) {
            throw new OpError('invalid-parent', 'the anchor group must be a sibling under the target parent')
          }
        }

        // Drop the moved record first, then re-insert it at the resolved
        // position. Document order is the sibling order every tree render
        // follows, so the array order is the persisted ordering.
        const rest = document.groups.filter(entry => entry.id !== group.id)
        const moved = { ...group, parentId }
        let at
        if (anchor !== undefined) {
          const anchorIndex = rest.findIndex(entry => entry.id === anchor.id)
          at = beforeId !== undefined ? anchorIndex : anchorIndex + 1
        } else {
          // No anchor: land after the parent's existing children (the same
          // place a newly created group takes at the end of its sibling set).
          let last = -1
          for (let index = 0; index < rest.length; index += 1) {
            const entry = rest[index]
            if (entry.workspaceId === group.workspaceId
              && (entry.parentId ?? undefined) === parentId) last = index
          }
          at = last === -1 ? rest.length : last + 1
        }
        return {
          ...document,
          groups: [...rest.slice(0, at), moved, ...rest.slice(at)],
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
    // An empty cwd means "run in the Workspace (project) root"; it resolves
    // against the Workspace when the execution runs, not when it is saved.
    const cwd = optionalText(payload.cwd, 'cwd', MAX_EXECUTION_CWD_LENGTH).trim()
    const mode = ['terminal', 'background', 'silent'].includes(payload.mode) ? payload.mode : 'terminal'
    if (payload.mode !== undefined && payload.mode !== 'terminal' && payload.mode !== 'background' && payload.mode !== 'silent') {
      throw new OpError('invalid-argument', 'mode must be "terminal", "background" or "silent"')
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
    const cwd = optionalText(payload.cwd, 'cwd', MAX_EXECUTION_CWD_LENGTH).trim()
    const mode = ['terminal', 'background', 'silent'].includes(payload.mode) ? payload.mode : 'terminal'
    if (payload.mode !== undefined && payload.mode !== 'terminal' && payload.mode !== 'background' && payload.mode !== 'silent') {
      throw new OpError('invalid-argument', 'mode must be "terminal", "background" or "silent"')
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
   * List one directory level for the execution editor's insert-file picker.
   * Both files and directories are returned, so the operator can insert either
   * a file's path or a folder's path into the command textarea.
   * When `workspaceId` names a known Workspace, a relative `path` resolves
   * against that Workspace root and the answer carries `relativePath`: the
   * Workspace-relative spelling of the listed directory (or of the selected
   * file's directory), so an inserted path stays correct after the project is
   * cloned elsewhere.
   */
  listEntries(payload) {
    return {
      run: async (_document, context) => {
        const home = homedir()
        const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId : undefined
        let target = typeof payload.path === 'string' && payload.path.trim() !== ''
          ? payload.path.trim()
          : undefined
        if (target === undefined) target = context.workspacePath?.(workspaceId) ?? home
        if (target === '~') target = home
        else if (target.startsWith('~/') || target.startsWith('~\\')) target = join(home, target.slice(2))
        else if (!isAbsolute(target) && context.workspacePath?.(workspaceId) !== undefined) {
          target = resolve(context.workspacePath(workspaceId), target)
        }
        if (!isAbsolute(target)) {
          throw new OpError('unreadable', `cannot list "${target}": not an absolute path`)
        }
        let info
        try {
          info = await stat(target)
        } catch (error) {
          throw new OpError('unreadable', error instanceof Error ? error.message : String(error))
        }
        // A typed full file path selects that file in its parent directory,
        // so navigating to a file behaves like picking it from the list.
        let selected
        if (!info.isDirectory()) {
          if (!info.isFile()) throw new OpError('not-a-directory', `not a directory: ${target}`)
          selected = target
          target = dirname(target)
        }
        let dirents
        try {
          dirents = await readdir(target, { withFileTypes: true })
        } catch (error) {
          throw new OpError('unreadable', error instanceof Error ? error.message : String(error))
        }
        const entries = []
        const root = context.workspacePath?.(workspaceId)
        for (const dirent of dirents) {
          let kind = dirent.isDirectory() ? 'directory' : dirent.isFile() ? 'file' : undefined
          if (dirent.isSymbolicLink()) {
            try {
              const followed = await stat(join(target, dirent.name))
              kind = followed.isDirectory() ? 'directory' : followed.isFile() ? 'file' : undefined
            } catch {
              continue
            }
          }
          if (kind === undefined) continue
          entries.push({
            name: dirent.name,
            path: join(target, dirent.name),
            kind,
            hidden: dirent.name.startsWith('.'),
            relativePath: toWorkspaceRelative(join(target, dirent.name), root),
          })
        }
        entries.sort((left, right) => {
          if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1
          return left.name.localeCompare(right.name)
        })
        const crumbs = []
        let cursor = target
        for (;;) {
          const parent = dirname(cursor)
          crumbs.unshift({ name: parent === cursor ? cursor : basename(cursor), path: cursor })
          if (parent === cursor) break
          cursor = parent
        }
        return {
          path: target,
          home,
          crumbs,
          entries,
          selected,
          relativePath: toWorkspaceRelative(target, root),
        }
      },
    }
  },

  /**
   * List one directory level for the execution editor's working-directory
   * picker. The shipped in-app browser dialog consumes this shape: child
   * directories only, each with a `hidden` flag, plus the breadcrumb ancestry
   * and the home anchor. When the Host has composed the directory-picker
   * browse backend we delegate to it; a native-only deployment falls back to
   * the Host filesystem so the in-app dialog still works. A relative `path`
   * (a group directory saved as `./docs`) is taken against the Workspace
   * named by `workspaceId`. An empty group directory starts at that
   * Workspace root; without a known root it retains the lister's home default.
   */
  directoryList(payload) {
    const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId : undefined
    return {
      run: async (_document, context) => ({
        listing: await (async () => {
          const listing = await context.listDirectoryLevel(
            typeof payload.path === 'string' ? payload.path : undefined,
            workspaceId,
          )
          // The picker hands the chosen directory back to the group field;
          // spelling it the way the group stores it (Workspace-relative when
          // possible) keeps the Browse answer itself machine-independent.
          return {
            ...listing,
            relativePath: toWorkspaceRelative(listing.path, context.workspacePath?.(workspaceId)),
          }
        })(),
      }),
    }
  },

  directoryCreate(payload) {
    if (typeof payload.path !== 'string' || payload.path === '') {
      throw new OpError('invalid-argument', 'path must be a string')
    }
    if (typeof payload.name !== 'string' || payload.name.trim() === '') {
      throw new OpError('invalid-argument', 'name must be a string')
    }
    return {
      run: async (_document, context) => ({
        path: await context.createDirectoryLevel(payload.path, payload.name),
      }),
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

  /**
   * Put one Session back where it sat before a drag changed its membership:
   * remove it from whichever group holds it now, then insert it into its old
   * group at its old index (undefined means it was ungrouped). Only this
   * Session is touched, so later edits to other members survive the undo.
   * The old group and index are captured by the browser before the gesture;
   * a missing old group is reported so the browser can say the undo is stale.
   */
  restoreSessionPlacement(payload) {
    const sessionId = requireText(payload.sessionId, 'sessionId', 200)
    const groupId = payload.groupId === undefined || payload.groupId === null || payload.groupId === ''
      ? undefined
      : requireText(payload.groupId, 'groupId', 200)
    const requestedIndex = payload.index
    if (requestedIndex !== undefined && requestedIndex !== null
      && (!Number.isSafeInteger(requestedIndex) || requestedIndex < 0)) {
      throw new OpError('invalid-argument', 'index must be a non-negative integer')
    }
    return {
      write: (document) => {
        const target = groupId === undefined ? undefined : findGroup(document, groupId)
        if (target !== undefined && !target.sessionIds.includes(sessionId)
          && target.sessionIds.length >= MAX_GROUP_SESSIONS) {
          throw new OpError('too-many-sessions', `a group lists at most ${MAX_GROUP_SESSIONS} sessions`)
        }
        return {
          ...document,
          groups: document.groups.map((entry) => {
            const without = entry.sessionIds.filter(id => id !== sessionId)
            if (target === undefined || entry.id !== target.id) {
              return without.length === entry.sessionIds.length ? entry : { ...entry, sessionIds: without }
            }
            const at = requestedIndex === undefined || requestedIndex === null
              ? 0
              : Math.min(requestedIndex, without.length)
            return {
              ...entry,
              sessionIds: [...without.slice(0, at), sessionId, ...without.slice(at)],
            }
          }),
        }
      },
    }
  },

  /**
   * Put a group back to an earlier placement: its previous parent, and its
   * previous position relative to its then-parent's neighbours. The browser
   * captures `parentId` and the next sibling (or previous sibling) before the
   * gesture. Unlike replaying a `moveGroup` placement, this works even when
   * the parent it left was the group's own descendant during the gesture:
   * placing under that parent again would be a cycle now, so the restore is
   * built from the recorded tree position directly. A group or anchor that
   * vanished since the gesture falls back to the end of its recorded parent,
   * and a placement that would now be illegal (the recorded parent has since
   * moved into the group's own subtree, or the restore would exceed the depth
   * cap) falls back one level up until the top level, so the undo never
   * corrupts the tree.
   */
  restoreGroupPlacement(payload) {
    const id = requireText(payload.id, 'id', 200)
    const parentId = payload.parentId === undefined || payload.parentId === null || payload.parentId === ''
      ? undefined
      : requireText(payload.parentId, 'parentId', 200)
    const beforeId = typeof payload.beforeId === 'string' && payload.beforeId !== '' ? payload.beforeId : undefined
    const afterId = typeof payload.afterId === 'string' && payload.afterId !== '' ? payload.afterId : undefined
    if (beforeId !== undefined && afterId !== undefined) {
      throw new OpError('invalid-argument', 'beforeId and afterId cannot both be set')
    }
    return {
      write: (document) => {
        const group = findGroup(document, id)
        // Walk the recorded parent chain down to the first usable level. A
        // missing parent, a parent in another Workspace, a parent that would
        // make the group its own ancestor, or one that would exceed the depth
        // cap climbs one level up (towards the top level) instead of writing
        // a record the renderers cannot show.
        let usableParentId
        let cursorParentId = parentId
        while (cursorParentId !== undefined) {
          const candidate = document.groups.find(entry => entry.id === cursorParentId)
          if (candidate === undefined || candidate.workspaceId !== group.workspaceId) break
          // The recorded parent must not be the group itself or sit inside
          // the group's subtree — that would vanish the subtree from every
          // tree render.
          let cycles = false
          const seen = new Set([group.id])
          let ancestor = candidate
          while (ancestor !== undefined) {
            if (seen.has(ancestor.id)) { cycles = true; break }
            seen.add(ancestor.id)
            ancestor = document.groups.find(entry => entry.id === ancestor.parentId)
          }
          if (cycles) break
          if (levelOf(document, candidate) + subtreeHeight(document, group) > MAX_GROUP_DEPTH) break
          usableParentId = candidate.id
          // Climb: if this level is unusable, try the recorded parent's own
          // parent rather than giving up on the undo entirely.
          cursorParentId = candidate.parentId
        }
        const rest = document.groups.filter(entry => entry.id !== group.id)
        const anchorId = beforeId ?? afterId
        const anchor = anchorId === undefined
          ? undefined
          : rest.find(entry => entry.id === anchorId)
        const usableAnchor = anchor !== undefined
          && anchor.workspaceId === group.workspaceId
          && (anchor.parentId ?? undefined) === usableParentId
          ? anchor
          : undefined
        const moved = { ...group, parentId: usableParentId }
        let at
        if (usableAnchor !== undefined) {
          const anchorIndex = rest.findIndex(entry => entry.id === usableAnchor.id)
          at = beforeId !== undefined ? anchorIndex : anchorIndex + 1
        } else {
          let last = -1
          for (let index = 0; index < rest.length; index += 1) {
            const entry = rest[index]
            if (entry.workspaceId === group.workspaceId
              && (entry.parentId ?? undefined) === usableParentId) last = index
          }
          at = last === -1 ? rest.length : last + 1
        }
        return {
          ...document,
          groups: [...rest.slice(0, at), moved, ...rest.slice(at)],
        }
      },
    }
  },
}

/**
 * Track the wall-clock time of the newest committed Session event per Session.
 *
 * The native Session list `updatedAt` only moves when the user sends a prompt
 * (`lastPromptAt`), so it misses assistant replies, tool calls, subagent
 * results and other AI-driven activity. This tracker folds every committed
 * `session/event`; for Sessions that were already cold (or existed before this
 * plugin attached), the optional `sessionQuery` service supplies the log tail
 * lazily, once per Session. Missing or unreadable history simply yields no
 * extra timestamp; callers fall back to the native `updatedAt`.
 */
export function createSessionActivityTracker() {
  /** sessionId → newest committed event time (epoch ms). */
  const times = new Map()
  /** sessionId → first unread-delivery view, returned separately from activity. */
  const viewTimes = new Map()
  /** Sessions whose history was already asked of `sessionQuery`, including misses. */
  const asked = new Set()
  /** In-flight history reads, one per Session. */
  const reading = new Map()
  let query

  const note = (sessionId, time) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (!Number.isFinite(time)) return
    const previous = times.get(sessionId)
    if (previous === undefined || time > previous) times.set(sessionId, time)
  }

  const isPending = (sessionId) => reading.has(sessionId)

  /**
   * Start (or join) the one history read for a Session this tracker has not
   * seen an event from yet. Never throws and never blocks the caller; the
   * answer arrives on the next query once the read settles.
   */
  const request = (sessionId) => {
    if (times.has(sessionId) || asked.has(sessionId) || typeof sessionId !== 'string' || sessionId === '') return
    if (reading.has(sessionId)) return
    const listEvents = query?.listEvents
    if (typeof listEvents !== 'function') return
    const promise = Promise.resolve()
      .then(() => listEvents.call(query, sessionId))
      .then((events) => {
        for (const event of Array.isArray(events) ? events : []) note(sessionId, event?.time)
      })
      .catch(() => {})
      .finally(() => {
        reading.delete(sessionId)
        asked.add(sessionId)
      })
    reading.set(sessionId, promise)
  }

  /** Re-read a Session log after its first unread-delivery view. */
  const refresh = async (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    // Viewing is not Session activity. The browser keeps its delivery-view
    // time separately for display; the Host copy survives a page reload. This
    // activity tracker carries committed events only, so this answer and later
    // polls cannot move the row through inspection.
    if (!viewTimes.has(sessionId)) viewTimes.set(sessionId, Date.now())
    const listEvents = query?.listEvents
    if (typeof listEvents !== 'function') return times.get(sessionId) ?? null
    // A background cold-start read may satisfy `request`, but it is not a
    // forced refresh. A forced call joins only another forced read, so its
    // answer cannot merely replay the cache established by that background
    // request.
    const currentRead = reading.get(sessionId)
    if (currentRead?.forced === true) {
      await currentRead
      return times.get(sessionId) ?? null
    }
    if (currentRead !== undefined) await currentRead
    const promise = Promise.resolve()
      .then(() => listEvents.call(query, sessionId))
      .then((events) => {
        for (const event of Array.isArray(events) ? events : []) note(sessionId, event?.time)
      })
      .catch(() => {})
      .finally(() => { reading.delete(sessionId) })
    promise.forced = true
    reading.set(sessionId, promise)
    await promise
    asked.add(sessionId)
    return times.get(sessionId) ?? null
  }

  return {
    /** Observe live Session events and forget disposed Sessions. */
    attach(ctx) {
      if (typeof ctx?.on !== 'function') return
      ctx.on('session/event', (session, event) => { note(session?.id, event?.time) })
      ctx.on('session/disposed', (session) => {
        const id = session?.id
        if (typeof id === 'string') {
          times.delete(id)
          viewTimes.delete(id)
          asked.delete(id)
        }
      })
    },
    /** Wire the optional history provider used for cold-Session priming. */
    setQuery(service) {
      query = service
      // A newly available provider can answer Sessions that were asked before
      // it mounted; forget the misses so they may be primed once.
      asked.clear()
    },
    /** Whether the optional query service is still the one this tracker uses. */
    isCurrentQuery(service) { return query === service },
    note,
    request,
    refresh,
    viewedAt(sessionId) { return viewTimes.get(sessionId) ?? null },
    isPending,
    /** Newest known committed event time, or null when none is known yet. */
    latest(sessionId) { return times.get(sessionId) ?? null },
    snapshot: () => Object.fromEntries(times),
  }
}

/**
 * Track which Sessions were cut off by an abnormal Host termination.
 *
 * A Session's stored log that ends inside an open turn is repaired by whoever
 * reads it next: the synthetic `turn/end` carries the reason `interrupted`,
 * which only crash repair produces (see `./interrupted.js`). The newest turn
 * boundary of a Session's log therefore answers the question, and a later turn
 * supersedes it, so continuing an interrupted Session clears its mark without
 * this plugin writing anything.
 *
 * The check needs the complete raw log, which the lightweight event listing
 * does not carry. The optional `sessionQuery` service is asked through its
 * observation lease when it offers one — that lease caches the prepared read
 * by storage revision, so polling unchanged Sessions costs no log read — and
 * through `readSession` otherwise. A deployment without that service answers
 * nothing, which the browser shows as no mark rather than as a guess. Results
 * are cached per Session and superseded by its own committed turn boundaries,
 * so a new turn clears the mark at once.
 * @param {object} [dismissed] - durable acknowledgements; read only here.
 * @returns {object} the tracker.
 */
export function createInterruptedTracker(dismissed) {
  /** sessionId → newest turn boundary once a read answered it. */
  const boundaries = new Map()
  /** Sessions whose state was already asked of the query service, including misses. */
  const asked = new Set()
  /** In-flight reads, one per Session. */
  const reading = new Map()
  let query

  /** Remember one boundary unless a newer one is already known. */
  const note = (sessionId, boundary) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (boundary === undefined) {
      boundaries.delete(sessionId)
      return
    }
    const previous = boundaries.get(sessionId)
    // A log only grows, so a lower seq is a late answer from an older read.
    if (previous !== undefined && previous.seq > boundary.seq) return
    boundaries.set(sessionId, boundary)
  }

  /** Read one complete log and fold its newest turn boundary out of it. */
  const read = async (sessionId) => {
    const observe = typeof query?.observeSession === 'function' ? query.observeSession : undefined
    if (observe !== undefined) {
      const observation = await observe.call(query, sessionId, { projectionMode: 'none' })
      try {
        return foldTurnBoundary(observation?.events)
      } finally {
        disposeObservation(observation)
      }
    }
    const readSession = typeof query?.readSession === 'function' ? query.readSession : undefined
    if (readSession === undefined) return undefined
    return foldTurnBoundary((await readSession.call(query, sessionId))?.events)
  }

  /**
   * Start (or join) the one read for a Session whose state is unknown. Never
   * throws and never blocks the caller; the answer arrives on a later query.
   */
  const request = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (boundaries.has(sessionId) || asked.has(sessionId) || reading.has(sessionId)) return
    if (query === undefined) return
    const promise = Promise.resolve()
      .then(() => read(sessionId))
      .then((boundary) => { note(sessionId, boundary) })
      .catch(() => {})
      .finally(() => {
        reading.delete(sessionId)
        asked.add(sessionId)
      })
    reading.set(sessionId, promise)
  }

  /** Whether one Session currently carries an unacknowledged mark. */
  const marked = (sessionId) => {
    const boundary = boundaries.get(sessionId)
    if (boundary === undefined || !boundary.interrupted) return false
    // An acknowledgement covers this boundary and every older one; a later
    // cut-off of the same Session carries a higher seq and marks again.
    return dismissed?.isDismissed(sessionId, boundary.seq) !== true
  }

  return {
    /** Observe live turn boundaries: a new turn supersedes an older one. */
    attach(ctx) {
      if (typeof ctx?.on !== 'function') return
      ctx.on('session/event', (session, event) => {
        const type = event?.type
        if (type !== 'turn/start' && type !== 'turn/end') return
        const sessionId = session?.id
        if (typeof sessionId !== 'string') return
        const seq = event?.seq
        if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return
        // A committed boundary is authoritative: a resume that stores its
        // repair appends exactly this `turn/end`, and the next turn clears it.
        note(sessionId, {
          seq,
          interrupted: type === 'turn/end' && event?.data?.reason?.kind === 'interrupted',
        })
      })
      ctx.on('session/disposed', (session) => {
        const sessionId = session?.id
        if (typeof sessionId !== 'string') return
        // The Session left the store; its log is asked again when it returns.
        boundaries.delete(sessionId)
        asked.delete(sessionId)
      })
    },
    /** Wire the optional log provider; a newly available one answers misses again. */
    setQuery(service) {
      query = service
      asked.clear()
    },
    /** Whether the optional query service is still the one this tracker uses. */
    isCurrentQuery(service) { return query === service },
    note,
    request,
    /** Marked Sessions among the given ids, as id → boundary seq. */
    marks(sessionIds) {
      const found = {}
      for (const sessionId of sessionIds) {
        if (!marked(sessionId)) continue
        found[sessionId] = boundaries.get(sessionId).seq
      }
      return found
    },
    isPending(sessionId) { return reading.has(sessionId) },
  }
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
 * @param {WorkspaceStore} store - durable group document.
 * @param {Request} request - POSTed JSON body naming one operation.
 * @returns {Promise<Response>} the JSON answer.
 */
async function serve(store, request, context) {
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
  // Terminals live above the group document, so their operations neither read
  // nor return it. Keeping them off the document path matters: the browser
  // polls them continuously, and every group answer carries every Workspace's
  // groups and executions.
  if (body.op.startsWith('terminal.')) {
    return serveTerminal(body, context)
  }
  if (body.op === 'sessionActivity') {
    return serveSessionActivity(body, context)
  }
  // Acknowledging an abnormal termination writes its own machine-local
  // document, never the group document: the acknowledgement is a per-Session
  // fact and must not be fenced by a project store's readability.
  if (body.op === 'dismissInterrupted') {
    return serveDismissInterrupted(body, context)
  }
  // The git marks answer the browser's own poll without publishing the group
  // document. A group-directory probe reads the groups, but a store failure
  // degrades only those marks and never hides the Workspace marks.
  if (body.op === 'gitWorkspaces') {
    return serveGitWorkspaces(body, context, store)
  }
  const operation = OPERATIONS[body.op]
  if (operation === undefined) {
    return json({ ok: false, code: 'unknown-operation', message: `unknown operation ${body.op}` }, 400)
  }
  try {
    const prepared = operation(body)
    if (prepared.run !== undefined) {
      if (body.op === 'setPersistence') await context.inspectWorkspaces({ strict: true })
      const document = await store.read()
      // The `state` operation inspects Workspaces, which can change the
      // document; publish what the run left behind, not the earlier read.
      const value = await prepared.run(document, context)
      return json({ ok: true, value: { ...stateValue(await store.read(), context), ...value } })
    }
    if (prepared.read === true) {
      const document = await store.read()
      return json({ ok: true, value: stateValue(document, context) })
    }
    // Project discovery must also fence writes. A `state` read can publish a
    // machine-local fallback while a project store is temporarily unreadable;
    // never save that fallback over the real records. Both writes and the
    // persistence switch must retry adoption before changing any data.
    await context.inspectWorkspaces({ strict: true })
    await store.write(document => prepared.write(document, context))
    const document = await store.read()
    return json({ ok: true, value: stateValue(document, context) })
  } catch (error) {
    if (error instanceof OpError) return json({ ok: false, code: error.code, message: error.message }, 400)
    throw error
  }
}

/**
 * Answer the latest committed event time for the requested Session ids.
 * Deliberately separate from the group document: the browser refreshes it
 * without reading or publishing groups. Unknown Sessions start one lazy
 * history read and are reported as pending until it settles; the response
 * itself never waits on cold log reads.
 * @param {object} body - POSTed body naming `sessionActivity` and `sessionIds`.
 * @param {object} context - Host context holding the session activity tracker.
 * @returns {Promise<Response>} the JSON answer carrying `times` (id → epoch ms) and `pending`.
 */
async function serveSessionActivity(body, context) {
  const tracker = context.sessionActivity?.()
  if (tracker === undefined) return json({ ok: true, value: { times: {}, viewTimes: {}, pending: false } })
  const requested = Array.isArray(body.sessionIds) ? body.sessionIds : []
  const ids = [...new Set(requested.filter(id => typeof id === 'string' && id !== ''))].slice(0, 2000)
  const times = {}
  const viewTimes = {}
  let pending = false
  for (const sessionId of ids) {
    if (body.refresh === true) {
      const time = await tracker.refresh(sessionId)
      if (time !== null) times[sessionId] = time
      const viewedAt = tracker.viewedAt(sessionId)
      if (viewedAt !== null) viewTimes[sessionId] = viewedAt
      if (tracker.isPending(sessionId)) pending = true
      continue
    }
    const viewedAt = tracker.viewedAt(sessionId)
    if (viewedAt !== null) viewTimes[sessionId] = viewedAt
    const time = tracker.latest(sessionId)
    if (time !== null) {
      times[sessionId] = time
      continue
    }
    tracker.request(sessionId)
    if (tracker.isPending(sessionId)) pending = true
  }
  // The abnormal-termination marks ride on the same poll: both answers are
  // per-Session facts about the Session log, and one request keeps them in
  // step. The marks never touch the group document.
  return json({
    ok: true,
    value: { times, viewTimes, pending, ...(await interruptedAnswer(ids, context)) },
  })
}

/**
 * The abnormal-termination part of one Session answer. Unknown Sessions start
 * one lazy log read and are reported as pending, so a cold sidebar renders
 * immediately and picks the marks up on the next poll.
 * @param {readonly string[]} ids - requested Session identities.
 * @param {object} context - Host context holding the tracker.
 * @returns {Promise<{interrupted: Record<string, number>, interruptedPending: boolean}>} marks by Session id.
 */
async function interruptedAnswer(ids, context) {
  const tracker = context.interruptedTracker?.()
  if (tracker === undefined) return { interrupted: {}, interruptedPending: false }
  // An acknowledgement the browser never loaded would re-mark a Session the
  // user already cleared, so the marks wait for that document.
  await context.interruptedReady?.()
  let pending = false
  for (const sessionId of ids) {
    tracker.request(sessionId)
    if (tracker.isPending(sessionId)) pending = true
  }
  return { interrupted: tracker.marks(ids), interruptedPending: pending }
}

/**
 * Acknowledge one Session's abnormal termination so its mark stays gone.
 * The acknowledgement is machine-local application data and never touches a
 * project document.
 * @param {object} body - POSTed body naming the Session and its boundary seq.
 * @param {object} context - Host context holding the tracker and the store.
 * @returns {Promise<Response>} the JSON answer.
 */
async function serveDismissInterrupted(body, context) {
  const tracker = context.interruptedTracker?.()
  if (tracker === undefined) {
    return json({
      ok: false,
      code: 'interrupted-unavailable',
      message: 'the session log service is unavailable in this environment',
    }, 400)
  }
  try {
    const sessionId = requireText(body.sessionId, 'sessionId', 200)
    const seq = body.seq
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      throw new OpError('invalid-argument', 'seq must be a non-negative integer')
    }
    await context.dismissInterrupted(sessionId, seq)
    return json({ ok: true, value: { sessionId, seq } })
  } catch (error) {
    if (error instanceof OpError) return json({ ok: false, code: error.code, message: error.message }, 400)
    throw error
  }
}

/**
 * Answer one terminal operation without touching the group document.
 * @param {object} body - POSTed body naming a `terminal.*` operation.
 * @param {object} context - Host context holding the manager accessor.
 * @returns {Promise<Response>} the JSON answer.
 */
async function serveTerminal(body, context) {
  const manager = context.terminals?.()
  if (manager === undefined) {
    return json({ ok: false, code: 'terminal-unavailable', message: 'the terminal service is unavailable in this environment' }, 400)
  }
  const name = body.op.slice('terminal.'.length)
  const methods = {
    list: () => manager.list(),
    create: () => manager.create(body),
    runSilent: () => manager.runSilent(body),
    read: () => manager.read(body),
    write: () => manager.write(body),
    resize: () => manager.resize(body),
    close: () => manager.close(body),
  }
  const method = methods[name]
  if (method === undefined) {
    return json({ ok: false, code: 'unknown-operation', message: `unknown operation ${body.op}` }, 400)
  }
  try {
    return json({ ok: true, value: await method() })
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'terminal/error'
    const message = error instanceof Error ? error.message : String(error)
    if (typeof error?.code === 'string') return json({ ok: false, code, message }, 400)
    throw error
  }
}

/**
 * Shared state payload every successful response carries. The persistence
 * table rides on every operation, not only `state`: the browser republishes
 * whichever document a mutation returns, so a missing table would reset the
 * Workspace menu's checkbox to unchecked until the next full read.
 */
function stateValue(document, context) {
  return {
    groups: document.groups,
    executions: document.executions ?? [],
    // Records on disk the running validators refused (a store written by a
    // newer plugin release). The browser grays every execution button out
    // and asks for an upgrade instead of showing a quietly short list.
    executionsDropped: context.droppedExecutions(),
    minReadVersion: MIN_READ_VERSION,
    persistence: context.persistence(),
    projectDirectory: PROJECT_STORE_RELATIVE,
    platform: process.platform,
    dshVersion: dshRuntimeVersion(),
  }
}

/**
 * Fallback browser-directory listing for deployments whose directory-picker
 * backend is native-only (no `browse` capability). Mirrors the shipped browse
 * contract: fully qualified absolute paths only, directories only, hidden
 * entries flagged, ancestry breadcrumbs, and a bounded level.
 */
async function listDirectoryFallback(requested) {
  const home = homedir()
  let input = requested === undefined ? '' : String(requested).trim()
  if (input === '~') input = home
  else if (input.startsWith('~/') || input.startsWith('~\\')) input = join(home, input.slice(2))
  if (input !== '' && !isAbsolute(input)) {
    throw new OpError('unreadable', `cannot list "${input}": not an absolute path`)
  }
  const target = resolve(input === '' ? home : input)
  let info
  try {
    info = await stat(target)
  } catch (error) {
    throw new OpError('unreadable', error instanceof Error ? error.message : String(error))
  }
  if (!info.isDirectory()) throw new OpError('not-a-directory', `not a directory: ${target}`)
  let dirents
  try {
    dirents = await readdir(target, { withFileTypes: true })
  } catch (error) {
    throw new OpError('unreadable', error instanceof Error ? error.message : String(error))
  }
  const entries = []
  let truncated = false
  for (const dirent of dirents) {
    let isDirectory = dirent.isDirectory()
    if (!isDirectory && dirent.isSymbolicLink()) {
      try {
        isDirectory = (await stat(join(target, dirent.name))).isDirectory()
      } catch {
        continue
      }
    }
    if (!isDirectory) continue
    if (entries.length >= 1000) {
      truncated = true
      break
    }
    entries.push({
      name: dirent.name,
      path: join(target, dirent.name),
      hidden: dirent.name.startsWith('.'),
    })
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  const crumbs = []
  let cursor = target
  for (;;) {
    const parent = dirname(cursor)
    crumbs.unshift({ name: parent === cursor ? cursor : basename(cursor), path: cursor, hidden: false })
    if (parent === cursor) break
    cursor = parent
  }
  return { path: target, home, crumbs, entries, truncated }
}

/** Fallback child-directory creation for a native-only picker deployment. */
async function createDirectoryFallback(parent, name) {
  if (!isAbsolute(parent)) {
    throw new OpError('create-failed', `cannot create under "${parent}": not an absolute path`)
  }
  if (name.trim() === '' || name === '.' || name === '..' || /[/\\]/.test(name)) {
    throw new OpError('create-failed', `"${name}" is not a single path segment`)
  }
  const target = join(resolve(parent), name)
  try {
    await mkdir(target)
    return target
  } catch (error) {
    throw new OpError('create-failed', error instanceof Error ? error.message : String(error))
  }
}

/**
 * Detect the repository rooted at one Workspace directory, without shelling
 * out to Git. A `.git` entry is enough, whatever its kind: Git itself accepts
 * both spellings — a plain directory is a repository's object store, a file
 * is a worktree or submodule pointer — so the answer covers normal clones,
 * worktrees and submodules alike, and a folder without one never mislabels
 * itself a repository.
 * @param {string} path - absolute Workspace directory.
 * @returns {Promise<boolean>} whether this directory roots a repository.
 */
export async function isGitRepository(path) {
  try {
    await stat(join(path, '.git'))
    return true
  } catch {
    return false
  }
}

/**
 * Ask the installed Git whether a repository has uncommitted work (staged or
 * unstaged, tracked or untracked) or commits that were never pushed. Read
 * with `--no-optional-locks` so a poll never writes Git's index refresh:
 * inspecting a repository must not itself dirty the working tree. Both Git
 * failures and a missing upstream mean "not known to be dirty", never an
 * error — the badge only turns yellow on positive evidence.
 * @param {string} path - absolute Workspace directory rooting the repository.
 * @returns {Promise<{ dirty: boolean, unpushed: boolean }>}
 */
export async function readGitStatus(path) {
  const run = (args) => new Promise((resolve) => {
    execFile('git', ['--no-optional-locks', ...args], {
      cwd: path,
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout) => resolve({ ok: error === null, stdout: typeof stdout === 'string' ? stdout : '' }))
  })
  const [status, ahead] = await Promise.all([
    // Porcelain short format: `??` is untracked, any other line is a change
    // (staged or unstaged, including deletions and renames). Ignored files
    // stay silent without `--ignored`.
    run(['status', '--porcelain']),
    // `<left>\t<right>` counts commits only on the upstream and only on HEAD.
    // A repository without an upstream fails here and simply never turns
    // yellow for "unpushed": there is no remote to compare against.
    run(['rev-list', '--left-right', '--count', '@{u}...HEAD']),
  ])
  const dirty = status.ok && status.stdout.trim() !== ''
  let unpushed = false
  if (ahead.ok) {
    const right = Number.parseInt(ahead.stdout.trim().split(/\s+/)[1] ?? '0', 10)
    unpushed = Number.isFinite(right) && right > 0
  }
  return { dirty, unpushed }
}

/** How long a git answer may be reused before the next request re-probes. */
const GIT_PROBE_TTL_MS = 10_000
/** Most rows one git answer may probe; the rest stay unmarked until the next round. */
const GIT_PROBE_LIMIT = 200

/**
 * A small time-to-better cache over one directory-backed row's Git state: the answer
 * lives GIT_PROBE_TTL_MS, so a repo created, dirtied or pushed a moment ago
 * is picked up on the poll after the next without a probe per request.
 * Failures are not cached — a transient hiccup retries at once.
 * @returns {{ cached: (id: string) => { git: boolean, dirty: boolean, unpushed: boolean }, refresh: (paths: Array<{id: string, path: string}>) => Promise<void> }}
 */
export function createGitWorkspacesProbe() {
  const cache = new Map()
  const EMPTY = { git: false, dirty: false, unpushed: false }
  return {
    /** The fresh cached state of one row, or an all-false state while it awaits the probe below. */
    cached(id) {
      const hit = cache.get(id)
      return hit !== undefined && hit.expires > Date.now() ? hit.value : EMPTY
    },
    /** Probe every unknown or stale row, oldest expiry first, within the per-round budget. */
    async refresh(paths) {
      const now = Date.now()
      const due = paths.filter((entry) => {
        const hit = cache.get(entry.id)
        return hit === undefined || hit.expires <= now
      })
      due.sort((left, right) => (cache.get(left.id)?.expires ?? 0) - (cache.get(right.id)?.expires ?? 0))
      for (const entry of due.slice(0, GIT_PROBE_LIMIT)) {
        let value = EMPTY
        if (await isGitRepository(entry.path)) {
          const { dirty, unpushed } = await readGitStatus(entry.path)
          value = { git: true, dirty, unpushed }
        }
        cache.set(entry.id, { value, expires: Date.now() + GIT_PROBE_TTL_MS })
      }
    },
  }
}

/**
 * Resolve a group's stored directory exactly like its directory picker: a
 * relative path belongs to its Workspace, `~` belongs to the local home, and
 * an absolute path stays outside that Workspace. An empty value is not a
 * directory request, even though an explicitly stored `.` means the root.
 * @param {unknown} directory - stored group directory.
 * @param {string | undefined} workspacePath - absolute Workspace directory.
 * @param {string} [home] - local home, injectable for tests.
 * @returns {string | undefined} absolute directory to probe, when resolvable.
 */
export function resolveGroupDirectory(directory, workspacePath, home = homedir()) {
  if (typeof directory !== 'string') return undefined
  const target = directory.trim()
  if (target === '') return undefined
  if (target === '~') return resolve(home)
  if (target.startsWith('~/') || target.startsWith('~\\')) return resolve(home, target.slice(2))
  if (isAbsolute(target)) return resolve(target)
  // Preserve the existing picker's non-posix behavior: a typed Windows path
  // must not become a Workspace child merely because the Host runs elsewhere.
  if (/^[A-Za-z]:[\\/]/.test(target) || target.startsWith('\\\\')) return undefined
  if (typeof workspacePath !== 'string' || !isAbsolute(workspacePath)) return undefined
  return resolve(workspacePath, target)
}

/**
 * Answer which Workspaces and explicitly configured group directories root a
 * Git repository, and which have uncommitted work or unpushed commits. A
 * subdirectory merely contained by a parent repository stays unmarked: the
 * probe intentionally requires its own `.git` entry. Unknown ids are absent.
 * The group document is read for this operation but never published here; if
 * it cannot be read, Workspace marks still answer and only group marks are
 * empty for this round.
 * @param {object} body - POSTed body naming `gitWorkspaces`, `workspaceIds` and `groupIds`.
 * @param {object} context - Host context holding the git probe and the registry accessor.
 * @param {WorkspaceStore} store - durable group document, used only for requested group ids.
 * @returns {Promise<Response>} Workspace id lists plus the same lists under `groups`.
 */
async function serveGitWorkspaces(body, context, store) {
  const idsOf = value => [...new Set((Array.isArray(value) ? value : [])
    .filter(id => typeof id === 'string' && id !== ''))].slice(0, 2000)
  const ids = idsOf(body.workspaceIds)
  const groupIds = idsOf(body.groupIds)
  const paths = []
  for (const id of ids) {
    const path = context.workspacePath?.(id)
    if (typeof path !== 'string' || path === '' || !isAbsolute(path)) continue
    paths.push({ key: `workspace:${id}`, id, path, kind: 'workspace' })
  }
  let groups = []
  if (groupIds.length > 0) {
    try {
      const document = await store.read()
      groups = Array.isArray(document.groups) ? document.groups : []
    } catch (error) {
      context.logger?.warn('workspace-magic: reading group directories for git marks failed', error)
    }
  }
  const requestedGroups = new Set(groupIds)
  for (const group of groups) {
    if (!requestedGroups.has(group.id)) continue
    const path = resolveGroupDirectory(group.directory, context.workspacePath?.(group.workspaceId))
    if (path === undefined) continue
    paths.push({ key: `group:${group.id}`, id: group.id, path, kind: 'group' })
  }
  await context.gitProbe?.refresh(paths.map(({ key, path }) => ({ id: key, path })))
  const git = []
  const dirty = []
  const unpushed = []
  const groupGit = []
  const groupDirty = []
  const groupUnpushed = []
  for (const entry of paths) {
    const state = context.gitProbe?.cached(entry.key)
    if (state?.git !== true) continue
    const target = entry.kind === 'group'
      ? { git: groupGit, dirty: groupDirty, unpushed: groupUnpushed }
      : { git, dirty, unpushed }
    target.git.push(entry.id)
    if (state.dirty) target.dirty.push(entry.id)
    if (state.unpushed) target.unpushed.push(entry.id)
  }
  return json({ ok: true, value: {
    git, dirty, unpushed,
    groups: { git: groupGit, dirty: groupDirty, unpushed: groupUnpushed },
  } })
}

/**
 * Register the group endpoint and its durable store.
 * @param {object} ctx - Host plugin context.
 */
export function apply(ctx) {
  const store = new WorkspaceStore(join(dshHome(), 'workspace-magic', 'groups.json'))
  /**
   * Acknowledged abnormal terminations. Kept in its own machine-local document
   * beside the groups: it is per-Session state that never belongs in a project
   * store, and an unreadable project document must never block acknowledging an
   * interruption.
   */
  const dismissed = new DismissedStore(join(dshHome(), 'workspace-magic', 'interrupted.json'))
  /** Application-wide terminal manager; assigned once the subprocess provider is active. */
  let terminalManager
  /** Per-Session last-event wall-clock times, fed by committed session events. */
  const sessionActivity = createSessionActivityTracker()
  sessionActivity.attach(ctx)
  /** Per-Session newest turn boundary, fed by committed events and cold log reads. */
  const interrupted = createInterruptedTracker(dismissed)
  interrupted.attach(ctx)
  /** The one load of the acknowledgement document; every mark answer awaits it. */
  let interruptedLoad
  const hostContext = {
    logger: ctx.logger,
    sessionActivity: () => sessionActivity,
    interruptedTracker: () => interrupted,
    /** Small TTL cache behind the git marks the browser polls. */
    gitProbe: createGitWorkspacesProbe(),
    /**
     * Make sure the acknowledgements are in memory. A mark answered before
     * that load would re-mark a Session the user already cleared, so the first
     * answer waits for it; an unreadable document only silences the marks.
     */
    interruptedReady: async () => {
      interruptedLoad ??= dismissed.read().catch((error) => {
        ctx.logger.warn('workspace-magic: reading the acknowledged interruptions failed', error)
      })
      return interruptedLoad
    },
    /**
     * Acknowledge one Session's abnormal termination. The acknowledgement is
     * machine-local application data, like group membership, so it is written
     * to its own document and never into a project one.
     */
    dismissInterrupted: async (sessionId, seq) => {
      await dismissed.dismiss(sessionId, seq)
    },
    /**
     * The application-wide terminal manager, once the subprocess provider is
     * active. Read through this closure on every request: the provider may
     * activate after the route is registered, and may withdraw later.
     */
    terminals: () => terminalManager,
    /**
     * Adopt every registered Workspace whose directory carries a project
     * document. Reads tolerate one broken store; writes require this scan to
     * complete so a stale machine-local fallback can never replace it.
     */
    inspectWorkspaces: async ({ strict = false } = {}) => {
      const fail = (error) => {
        const reason = error instanceof Error ? error.message : String(error)
        throw new OpError('project-unavailable', `cannot inspect project documents: ${reason}`)
      }
      const registry = ctx.get('workspaceRegistry')
      let workspaces
      try {
        workspaces = registry?.list?.() ?? []
      } catch (error) {
        // The registry is still bootstrapping; the next request retries.
        if (strict) fail(error)
        workspaces = []
      }
      for (const workspace of workspaces) {
        if (typeof workspace?.id !== 'string' || typeof workspace?.path !== 'string') continue
        // Already adopted stores are reloaded too: a legacy sessions/ folder
        // restored by Git or an older plugin must be migrated and removed
        // again instead of surviving until the next restart.
        try {
          await store.inspectWorkspace(workspace.id, workspace.path)
        } catch (error) {
          if (strict) {
            const reason = error instanceof Error ? error.message : String(error)
            throw new OpError('project-unavailable', `cannot read the project document of ${workspace.path}: ${reason}`)
          }
          // One unreadable project document must not hide every other
          // Workspace's groups; say so and keep the local copy in charge.
          ctx.logger.warn(`workspace-magic: reading the project document of ${workspace.path} failed`, error)
        }
      }
    },
    persistence: () => store.projectWorkspaces(),
    droppedExecutions: () => store.droppedExecutions(),
    setPersistence: (workspaceId, path, enabled) => store.setPersistence(workspaceId, path, enabled),
    /**
     * Absolute directory of one registered Workspace, read from the registry
     * on every call so a Workspace added while the app runs is known at once.
     * Undefined while the registry cannot say, in which case a group
     * directory keeps the absolute spelling the user typed.
     */
    workspacePath: (workspaceId) => {
      let workspaces
      try {
        workspaces = ctx.get('workspaceRegistry')?.list?.() ?? []
      } catch {
        return undefined
      }
      const path = workspaces.find(entry => entry?.id === workspaceId)?.path
      return typeof path === 'string' && path !== '' ? path : undefined
    },
    /**
     * List one directory level. A relative request that is not a home
     * shorthand (a group directory saved as `./docs` or `.`) is taken
     * against its Workspace root: the lister, like the picker behind it,
     * only accepts absolute paths. An omitted path also starts at that root,
     * so Browse on an empty group directory opens its own Workspace.
     */
    listDirectoryLevel: async (path, workspaceId) => {
      const picker = ctx.get('directoryPicker')
      let capability
      try {
        capability = typeof picker?.capability === 'function' ? picker.capability() : undefined
      } catch {
        capability = undefined
      }
      let requested = typeof path === 'string' && path.trim() !== '' ? path.trim() : undefined
      const root = hostContext.workspacePath(workspaceId)
      if (requested === undefined) requested = root
      else if (!isAbsolute(requested) && !requested.startsWith('~')) {
        if (root !== undefined) requested = resolve(root, requested)
      }
      if (capability?.kind === 'browse') {
        const listing = await capability.list(requested)
        return {
          path: listing.path,
          home: listing.home,
          crumbs: listing.crumbs ?? [],
          entries: listing.entries ?? [],
          truncated: listing.truncated === true,
        }
      }
      return listDirectoryFallback(requested)
    },
    createDirectoryLevel: async (parent, name) => {
      const picker = ctx.get('directoryPicker')
      let capability
      try {
        capability = typeof picker?.capability === 'function' ? picker.capability() : undefined
      } catch {
        capability = undefined
      }
      if (capability?.kind === 'browse') return capability.createDirectory(parent, name)
      return createDirectoryFallback(parent, name)
    },
  }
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
    // The acknowledgements decide whether a mark is shown at all, so they must
    // be in memory before the first abnormal-termination answer. This is the
    // same single load the answer itself awaits.
    void hostContext.interruptedReady()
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
      fetch: request => serve(store, request, hostContext),
    }), `workspace-magic: ${ROUTE_PATH}`)
    // The browser can be interactive before this row finishes activating, and
    // the difference between "not yet registered" and "never registered" is
    // invisible from a 404 alone; one line per activation settles it.
    scope.logger.debug(`workspace-magic: serving ${ROUTE_PATH}`)
  })

  // Session history supplies the cold-start baseline for last-event times.
  // The optional service may activate after this plugin; live `session/event`
  // observation above needs no async setup and keeps warm Sessions current.
  ctx.inject(['sessionQuery'], (scope) => {
    const service = scope.sessionQuery
    sessionActivity.setQuery(service)
    interrupted.setQuery(service)
    scope.effect?.(() => () => {
      if (sessionActivity.isCurrentQuery(service)) sessionActivity.setQuery(undefined)
      if (interrupted.isCurrentQuery(service)) interrupted.setQuery(undefined)
    }, 'workspace-magic: session activity query')
  })

  // The terminal dock needs a real PTY, which the subprocess provider
  // allocates. Declaring it defers the manager until a provider is active and
  // withdraws it (terminating every PTY) when the provider goes away. A
  // composition without one simply keeps the terminal unavailable.
  ctx.inject(['subprocess'], (scope) => {
    const subprocess = scope.subprocess ?? scope.get?.('subprocess')
    if (subprocess === undefined) return
    terminalManager = createTerminalManager(subprocess, scope.logger ?? ctx.logger)
    scope.effect(() => async () => {
      const manager = terminalManager
      terminalManager = undefined
      await manager?.dispose?.()
    }, 'workspace-magic: global terminals')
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
