/**
 * Execution runner and record helpers for `dsh-workspace-magic`'s Host
 * half. Kept in its own module so the group store stays focused on durable
 * documents and the route can serve both halves with one import.
 *
 * Background runs are held in memory: a run belongs to the Host process that
 * started it, and the browser polls its status while the page is open so a
 * completion notice can be raised. Sidebar-terminal runs are driven from the
 * browser (they need a live terminal) and only persist their configuration in
 * the group document.
 *
 * @module dsh-workspace-magic/executions
 */

import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'

/** Most retained settled runs kept in memory. */
export const MAX_RETAINED_RUNS = 50
/** Most characters of a run's combined output retained with its record. */
export const MAX_RUN_OUTPUT_LENGTH = 8_000

/**
 * Start one background execution and settle its record when the process ends.
 * @param {object} execution - stored execution configuration.
 * @returns {object} the live run record.
 */
export function startBackgroundRun(execution, runs) {
  const record = {
    id: randomUUID(),
    executionId: execution.id,
    name: execution.name,
    command: execution.command,
    cwd: execution.cwd,
    status: 'running',
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    output: '',
  }
  runs.set(record.id, record)
  while (runs.size > MAX_RETAINED_RUNS) {
    // Never evict a live run: the running guard and the menus depend on it.
    const oldest = [...runs.values()].find(entry => entry.status !== 'running')
    if (oldest === undefined) break
    runs.delete(oldest.id)
  }
  let output = ''
  let child
  try {
    child = spawn(execution.command, {
      cwd: execution.cwd,
      shell: true,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (error) {
    record.status = 'failed'
    record.error = error instanceof Error ? error.message : String(error)
    record.endedAt = Date.now()
    return { ...record }
  }
  const collect = (chunk) => {
    output += String(chunk)
    if (output.length > MAX_RUN_OUTPUT_LENGTH) output = output.slice(-MAX_RUN_OUTPUT_LENGTH)
    record.output = output
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  child.on('error', (error) => {
    record.status = 'failed'
    record.error = error instanceof Error ? error.message : String(error)
    record.endedAt = Date.now()
    record.output = output
  })
  child.on('close', (code, signal) => {
    if (record.status === 'running') {
      record.status = code === 0 ? 'completed' : 'failed'
      record.exitCode = code
      if (signal !== null && signal !== undefined) record.signal = String(signal)
      record.endedAt = Date.now()
    }
    record.output = output
  })
  return { ...record }
}

/**
 * Read one run record as a plain copy.
 * @param {string} id - run identity.
 * @param {Map} runs - retained runs.
 * @returns {object | undefined} the record copy.
 */
export function readRun(id, runs) {
  const record = runs.get(id)
  return record === undefined ? undefined : { ...record }
}
