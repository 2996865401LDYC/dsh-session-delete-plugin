/**
 * @local/dsh-session-delete — host bundle providing the `session_delete` tool.
 *
 * Permanently deletes one stored session's data from the local JSONL session
 * store: its artifact directory under `<DSH_HOME>/sessions/<projectKey>/` and
 * its projection-cache record under
 * `<DSH_HOME>/storages/session_projcache/sessions/<id>.json`.
 *
 * Zero dependencies: roots resolve from DSH_HOME (or plugin config), and the
 * JSONL backend's path-segment encoding is replicated locally.
 *
 * Behavior contract:
 * - JSONL persistence backend only.
 * - A session that is live in this process (the calling session, subagents,
 *   resumed sessions) is stopped in place first: it is archived with
 *   `stopActivity`, whose `workspace/session-stop` dispatch cancels the
 *   running turn and disposes the Agent; the delete proceeds once the session
 *   has left the process store. The deletion core still refuses when the
 *   stop-and-archive path fails.
 * - Locates the session dir via `sessionPersistence.stat(id).location` when
 *   available, else by scanning every project directory for
 *   `<project>/<encodeSegment(id)>`; an id with artifacts in several project
 *   directories is refused as ambiguous.
 * - Only removes a directory that really contains a `*.jsonl*` log artifact.
 * - Deleted data cannot be recovered.
 *
 * Browser half (`client.js`): registers a danger "Delete session" action on
 * the Web GUI Session context menu. It calls back through an authenticated
 * exact HTTP route `POST /session-delete/api` (owner Peer admission plus a
 * same-origin check, mirroring the host's own bridge hardening) that shares
 * the deletion core below; the browser then refreshes the Session list.
 */

import { readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const name = '@local/dsh-session-delete'
export const inject = ['tools', 'webServer']

/** Replicates @deepseek-ai/dsh-session-persistence-jsonl format.encodeSegment. */
function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch
    } else {
      out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
    }
  }
  return out
}

function isMissing(error) {
  return (error ?? {}).code === 'ENOENT'
}

/** One log artifact: `*.jsonl`, or a generation-suffixed `*.jsonl.*`. */
function isLogName(fileName) {
  return /\.jsonl($|\.)/.test(fileName)
}

function configRoot(config, key, fallbackSegment, label) {
  const value = config?.[key]
  if (typeof value === 'string' && value.length > 0) return value
  const home = process.env.DSH_HOME ?? ''
  if (home.length === 0) {
    throw new Error(`session_delete: cannot resolve the ${label}; set DSH_HOME or plugin config "${key}"`)
  }
  return join(home, fallbackSegment)
}

/**
 * Locate the session directory when persistence.stat gives no location:
 * scan every project directory for its encoded id. Refuses an ambiguous id.
 */
async function findSessionDirByScan(root, id) {
  const segment = encodeSegment(id)
  const projects = await readdir(root, { withFileTypes: true })
  const matches = []
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const candidate = join(root, project.name, segment)
    let entries
    try {
      entries = await readdir(candidate, { withFileTypes: true })
    } catch (error) {
      if (isMissing(error)) continue
      throw error
    }
    if (entries.some((entry) => entry.isFile() && isLogName(entry.name))) matches.push(candidate)
  }
  if (matches.length === 0) return undefined
  if (matches.length > 1) {
    throw new Error(
      `session_delete: session "${id}" has artifacts in ${matches.length} project directories; `
      + `refusing an ambiguous id: ${matches.join(' | ')}`,
    )
  }
  return matches[0]
}

/** Verify the directory really holds a session log before removing anything. */
async function assertHasLog(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  if (!entries.some((entry) => entry.isFile() && isLogName(entry.name))) {
    throw new Error(`session_delete: no *.jsonl* log artifact inside "${dir}"; refusing to delete a non-session directory`)
  }
}

/** Remove one path; false when it was already absent. */
async function removePath(target, recursive) {
  try {
    await stat(target)
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
  await rm(target, { recursive, force: true })
  return true
}

function summaryText(value) {
  const parts = []
  if (value.archivedSession === true) parts.push(`Stopped and archived the live session ${value.sessionId} first.`)
  parts.push(
    value.sessionDirRemoved
      ? `Removed session directory "${value.sessionDir}".`
      : `Session directory "${value.sessionDir}" was already absent.`,
    value.projcacheRemoved
      ? `Removed projection cache file "${value.projcacheFile}".`
      : `Projection cache file "${value.projcacheFile}" was already absent.`,
  )
  return parts.join(' ')
}

/** Read one request body with a small size cap; rejects oversized bodies. */
function readBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const done = (fn, arg) => { if (!settled) { settled = true; fn(arg) } }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limitBytes) {
        done(reject, new Error('request body too large'))
        try { req.destroy() } catch { /* already ending */ }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => done(resolve, Buffer.concat(chunks).toString('utf8')))
    req.on('error', (error) => done(reject, error))
  })
}

/** One JSON response with no-store caching. */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * Owner admission for one request: only an authenticated owner Peer may use
 * the bridge. Resolves the Connection service through an injected scope
 * (a bare sibling lookup would fail cordis fiber rules) and answers every
 * unavailable state with 503 instead of admitting.
 */
function createOwnerAdmission(ctx) {
  let child
  try {
    ctx.inject(['connection', 'connection.authentication'], (scope) => { child = scope })
  } catch { /* admission fails closed below */ }
  return function allowOwner(req, res) {
    try {
      const connection = child?.connection ?? ctx.get('connection')
      if (typeof connection?.admit !== 'function') {
        sendJson(res, 503, { ok: false, error: 'Host owner authentication is unavailable.' })
        return false
      }
      const admission = connection.admit(req)
      if (typeof admission?.then === 'function' || !admission || typeof admission !== 'object') {
        sendJson(res, 503, { ok: false, error: 'Host owner authentication is unavailable.' })
        return false
      }
      if ('rejection' in admission) {
        const status = admission.rejection
        sendJson(res, status === 401 || status === 403 ? status : 503,
          { ok: false, error: 'Host owner authentication required.' })
        return false
      }
      if (admission.peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { ok: false, error: 'Host owner access required.' })
        return false
      }
    } catch {
      sendJson(res, 503, { ok: false, error: 'Host owner authentication is unavailable.' })
      return false
    }
    return true
  }
}

/** Cross-origin POST protection: same-host Origin, or no Origin on loopback (desktop forward). */
function sameOriginRequest(req) {
  const host = typeof req.headers.host === 'string' ? req.headers.host : ''
  const origin = req.headers.origin
  if (origin === undefined || origin === '') return true
  if (host.length === 0) return false
  let originHost
  try { originHost = new URL(origin).host } catch { return false }
  return originHost === host
}

/** Shared delete operation behind the tool and the HTTP bridge. */
async function deleteStoredSession(ctx, config, sessionId) {
  let archived = false
  let archivedSession = false
  if (typeof sessionId !== 'string'
    || sessionId.length === 0
    || sessionId === '.'
    || sessionId === '..'
    || !/^[A-Za-z0-9._-]+$/.test(sessionId)) {
    throw new Error('session_delete: "sessionId" must be a plain session id (letters, digits, ".", "_", "-")')
  }
  // Live guard: covers the calling session, subagents, and resumed sessions.
  const liveSession = ctx.get('sessions')?.get(sessionId)
  if (liveSession !== undefined) {
    // A live session is stopped and archived in place first: archiving
    // dispatches `workspace/session-stop`, whose built-in provider cancels the
    // session's turn and disposes its Agent; once the Agent leaves the store
    // the delete can proceed without restarting the Host.
    const stopOutcome = await stopLiveSessionForDelete(ctx, sessionId, liveSession)
    if (stopOutcome.stopped !== true) {
      throw new Error(`session_delete: session "${sessionId}" is live in this process and could not be `
        + `stopped automatically (${stopOutcome.reason ?? 'unknown reason'}); stop it before deleting`)
    }
    archived = stopOutcome.archived === true
    archivedSession = true
  }
  const root = configRoot(config, 'root', 'sessions', 'sessions root')
  const storages = configRoot(config, 'storagesRoot', 'storages', 'storages root')
  let sessionDir
  const persistence = ctx.get('sessionPersistence')
  if (persistence !== undefined) {
    // A created-but-unmaterialized session has no on-disk directory; refuse
    // instead of reporting a false "not found" after a no-op delete.
    let pending = false
    try {
      if (typeof persistence.hasPendingSession === 'function' && persistence.hasPendingSession(sessionId)) pending = true
    } catch { /* optional probe */ }
    if (pending) {
      throw new Error(`session_delete: session "${sessionId}" is created but not yet materialized in this process; stop or flush it first`)
    }
    try {
      const snapshot = await persistence.stat(sessionId)
      const location = snapshot?.location
      if (location?.kind === 'jsonl' && typeof location.path === 'string') {
        sessionDir = dirname(location.path)
      }
    } catch {
      // Fall through to the directory scan.
    }
  }
  if (sessionDir === undefined) {
    const found = await findSessionDirByScan(root, sessionId)
    if (found === undefined) {
      throw new Error(`session_delete: no stored session "${sessionId}" found under "${root}"`)
    }
    sessionDir = found
  }
  await assertHasLog(sessionDir)
  const sessionDirRemoved = await removePath(sessionDir, true)
  const projcacheFile = join(storages, 'session_projcache', 'sessions', `${sessionId}.json`)
  const projcacheRemoved = await removePath(projcacheFile, false)
  return { sessionId, archived, archivedSession, sessionDir, sessionDirRemoved, projcacheFile, projcacheRemoved }
}

/**
 * Stop one live session in place so its delete can proceed: archive it with
 * `stopActivity` (the registry dispatches `workspace/session-stop`, whose
 * agent provider cancels the running turn and the Agent teardown removes the
 * session from the store), then wait until the store no longer holds it.
 * @returns `{ stopped: true, archived }` on success, `{ stopped: false, reason }` otherwise.
 */
async function stopLiveSessionForDelete(ctx, sessionId, liveSession) {
  const registry = ctx.get('workspaceRegistry')
  const archived = registry?.archivedSessionIds ?? []
  if (!archived.includes(sessionId)) {
    try {
      await registry.archiveSession(sessionId, { stopActivity: true })
    } catch (error) {
      return { stopped: false, reason: `archive with stop failed: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  // Agent disposal is asynchronous (stop awaits the loop's exit); poll the
  // store briefly before giving up so the delete rarely needs a second call.
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (ctx.get('sessions')?.get(sessionId) === undefined) return { stopped: true, archived: true }
    await new Promise((resolve) => { setTimeout(resolve, 100) })
  }
  if (ctx.get('sessions')?.get(sessionId) === undefined) return { stopped: true, archived: true }
  return { stopped: false, reason: 'the session stayed live after stop-and-archive' }
}

/** Mount the authenticated HTTP bridge the browser half calls. */
function registerHttpBridge(ctx, config, deleteSession) {
  const allowOwner = createOwnerAdmission(ctx)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/session-delete/api',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'POST only' })
        return
      }
      if (!sameOriginRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' })
        return
      }
      if (!allowOwner(req, res)) return
      try {
        const raw = await readBody(req)
        const request = raw.trim().length > 0 ? JSON.parse(raw) : {}
        if (request?.op !== 'delete') {
          sendJson(res, 400, { ok: false, error: 'unknown op' })
          return
        }
        const value = await deleteSession(request.sessionId)
        sendJson(res, 200, { ok: true, ...value })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'session-delete: HTTP bridge')
}

function registerSessionDeleteTool(ctx, config) {
  ctx.tools.register({
    name: 'session_delete',
    host: 'independent',
    description: 'Permanently delete one stored session from the local JSONL session store: '
      + 'removes its artifact directory under the sessions root and its projection-cache record. '
      + 'The session cannot be recovered or resumed afterwards. '
      + 'A session that is live in this process is stopped and archived first '
      + '(its running turn is cancelled, then the Agent is disposed), so no Host restart is needed. '
      + 'Supports the JSONL persistence backend only.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Id of the stored session to delete, e.g. "session-0f3c2a…".',
        },
      },
      required: ['sessionId'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          archived: { type: 'boolean' },
          archivedSession: { type: 'boolean' },
          sessionDir: { type: 'string' },
          sessionDirRemoved: { type: 'boolean' },
          projcacheFile: { type: 'string' },
          projcacheRemoved: { type: 'boolean' },
        },
        required: ['sessionId', 'archived', 'archivedSession', 'sessionDir', 'sessionDirRemoved', 'projcacheFile', 'projcacheRemoved'],
      },
      render: (_args, value) => [{ type: 'text', text: summaryText(value) }],
    },
    async execute(args, exec) {
      exec.signal?.throwIfAborted()
      return deleteStoredSession(ctx, config, args?.sessionId)
    },
    presentCall: (args) => ({
      card: 'generic',
      title: 'Delete session',
      rawInput: typeof args?.sessionId === 'string' ? args.sessionId : undefined,
    }),
  })
}

export function apply(ctx, config = {}) {
  if (config?.enabled === false) return
  const config_ = config ?? {}
  registerSessionDeleteTool(ctx, config_)
  registerHttpBridge(ctx, config_, (sessionId) => deleteStoredSession(ctx, config_, sessionId))
}
