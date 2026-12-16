// team — agent-to-agent messaging for OpenCode v2.
//
// Four tools, all registered `codemode: true` (catalog-only in Code Mode, so
// they cost ~zero context there):
//
//   team_send       deliver a message to another session — a ses_… ID,
//                   'parent', 'siblings', 'children', or a hierarchy verb
//                   ('up'/'down'/'peers') — with MESSAGE/URGENT
//                   priority and an optional wake flag.
//   team_query      list | read | status | wait over other sessions.
//   team_spawn      create a persistent root or child, optionally in a new
//                   worktree, with a default team level.
//   team_configure  switch a subordinate's model or team level.
//
// Scoping policy is enforced HERE, not by the server: the HTTP API will
// happily message or read any session by ID. This plugin refuses
// cross-project sends and defaults all reads to the current project;
// `project` opts into others — verified against the target, so refusals
// can name the real project and the retry value.
//
// Delivery rides the session inbox as durable synthetic user input; the
// event stream is deliberately unused (volatile: missed on disconnect).
// There is no polling loop — agents that want replies read their own history
// via `team_query list` (full text of any message via `team_query read`),
// optionally after `team_query wait`.
import { basename } from "node:path"
import { Plugin } from "@opencode/plugin"
import {
  OpenCode,
  type OpenCodeClient,
  type SessionMessageInfo,
  type SessionInfo,
} from "@opencode/client"
import { Service } from "@opencode/client/service"
import { agentMessage, DEFAULT_PRIORITY, deliveryFor, PRIORITIES, type Priority } from "./agent-message.ts"
import {
  directReports,
  levelAssignmentError,
  mayConfigure,
  nearestSuperior,
  peers,
  resolveLevel,
} from "./hierarchy.ts"
import { spawnSession, validateModelForLocation, type SpawnInput } from "./spawn.ts"

// Message listing is triage, not consumption: ~PREVIEW-char heads plus
// message IDs, with `read` (sessionID + messageID) fetching any message
// in full. Full-fidelity paths are deliberately uncapped: an explicit
// full read must return the whole message.
const PREVIEW = 200
const DEFAULT_LIMIT = 20
// `wait` bounds: the wait API has no timeout parameter of its own.
const DEFAULT_WAIT_S = 300

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/**
 * Full API client (loopback to the service this plugin runs inside).
 * The plugin ctx still omits `active` and message APIs. Use its native
 * session.list (available in the 2.2 SDK), and discover only for missing APIs
 * instead of relying on undocumented ctx internals.
 * The discovered endpoint is kept alongside the client: the promise client
 * lacks `message.get`, so singular full reads fetch the message raw
 * (see the query read action).
 */
type Loopback = {
  client: OpenCodeClient
  endpoint: NonNullable<Awaited<ReturnType<typeof Service.discover>>>
}

let loopback: Promise<Loopback> | null = null

function connect(): Promise<Loopback> {
  loopback ??= (async () => {
    const endpoint = await Service.discover()
    if (!endpoint) throw new Error("team: no healthy opencode service found")
    const client = OpenCode.make({
      baseUrl: endpoint.url,
      headers: Service.headers(endpoint),
    })
    return { client, endpoint }
  })()
  // If discovery/connection failed once, allow a fresh attempt next call.
  loopback.catch(() => {
    loopback = null
  })
  return loopback
}

function api(): Promise<OpenCodeClient> {
  return connect().then(({ client }) => client)
}

/** Aggregate tool-call parts into one summary line, e.g.
 *  "3 tool calls: read×2, grep" — previews spend their budget on text,
 *  not on [tool:…] spam. */
function toolSummary(names: string[]): string | undefined {
  if (names.length === 0) return undefined
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  const parts = [...counts].map(([name, n]) => (n > 1 ? `${name}×${n}` : name))
  return `${names.length} tool call${names.length > 1 ? "s" : ""}: ${parts.join(", ")}`
}

/**
 * Triage row for a session message: the message ID plus a ~PREVIEW-char
 * head preview, so a caller can decide which message(s) to fetch in full
 * via `read`. Synthetic messages are expected to carry the in-text
 * "[agent-message from …]" frame added at send time; unframed ones (older
 * history, other producers) render as bare text with no provenance.
 * Returns `null` to skip low-signal noise (idle).
 */
function previewRow(message: SessionMessageInfo): Record<string, unknown> | null {
  switch (message.type) {
    case "idle":
      return null
    case "user":
    case "synthetic":
      return { id: message.id, kind: message.type, preview: truncate(message.text, PREVIEW) }
    case "system":
      return { id: message.id, kind: "system", preview: message.text ? truncate(message.text, PREVIEW) : "" }
    case "assistant": {
      const text = message.content
        .map((part) => (part.type === "text" && part.text ? part.text : ""))
        .join(" ")
      const tools = toolSummary(message.content.flatMap((part) => (part.type === "tool" ? [part.name] : [])))
      return {
        id: message.id,
        kind: "assistant",
        ...(message.agent ? { agent: message.agent } : {}),
        preview: truncate(text, PREVIEW),
        ...(tools ? { tools } : {}),
      }
    }
    default:
      return { id: message.id, kind: message.type, preview: "" }
  }
}

/**
 * Full-fidelity render for a singular `read`. Unlike previews, whitespace
 * is preserved (deliverables are often markdown) and there is no cap: the
 * caller asked for this message in full.
 */
function fullRow(message: SessionMessageInfo): Record<string, unknown> {
  let text = ""
  let agent: string | undefined
  switch (message.type) {
    case "user":
    case "synthetic":
      text = message.text
      break
    case "system":
      text = message.text ?? ""
      break
    case "assistant":
      agent = message.agent
      text = message.content
        .map((part) => (part.type === "text" && part.text ? part.text : ""))
        .join("\n\n")
      break
    default:
      text = ""
  }
  return {
    id: message.id,
    kind: message.type,
    ...(agent ? { agent } : {}),
    text,
  }
}

/** The project identity `project` values are matched and reported against. */
type ProjectIdentity = { id: string; canonical: string; name?: string }

/** A project's human label: registered name, else its directory basename. */
function projectLabel(project: { name?: string; canonical: string }): string {
  return project.name ?? basename(project.canonical)
}

/**
 * `project` matches a project by id, registered name, directory basename,
 * or full path — case-insensitive, exact. Raw project IDs (the only value
 * the old scoping accepted) keep working.
 */
function projectMatches(value: string, project: ProjectIdentity): boolean {
  const v = value.toLowerCase()
  return (
    v === project.id.toLowerCase() ||
    v === project.canonical.toLowerCase() ||
    v === basename(project.canonical).toLowerCase() ||
    (project.name !== undefined && v === project.name.toLowerCase())
  )
}

/**
 * Refusals are the discovery mechanism: name the target's real project and
 * end with the exact retry value, so a mis-scoped call costs one round
 * trip. `given` undefined = no `project` was passed (cross-project
 * refused); otherwise the passed value didn't match.
 */
function projectRefusal(
  prefix: string,
  targetID: string,
  title: string | undefined,
  identity: ProjectIdentity,
  across: string,
  given?: string,
): Error {
  const label = projectLabel(identity)
  const where = `${label} (${identity.canonical})`
  // The missing case quotes the title too: the caller may not know which
  // agent an opaque ID names.
  if (given === undefined) {
    const who = `"${targetID}"${title ? ` ("${title}")` : ""}`
    return new Error(
      `${prefix}: ${who} is the agent in ${where} — did you mean the agent in ${label}? pass project: "${label}" ${across}`,
    )
  }
  return new Error(
    `${prefix}: project "${given}" doesn't match — "${targetID}" is the agent in ${where}. did you mean the agent in ${label}? pass project: "${label}"`,
  )
}

/**
 * A target's project identity: the registry carries names and canonical
 * paths; the session itself always has the id and directory, so a registry
 * miss degrades to those rather than failing the check.
 */
async function targetProjectIdentity(target: SessionInfo): Promise<ProjectIdentity> {
  const fallback: ProjectIdentity = { id: target.projectID, canonical: target.location.directory }
  try {
    const projects = await (await api()).project.list()
    return projects.find((p) => p.id === target.projectID) ?? fallback
  } catch {
    return fallback
  }
}

/**
 * Blocked-but-running detection for status/list rows: a session stuck on a
 * permission ask or a form is busy yet cannot progress until it is answered.
 * Both listings are location-wide one-shots keyed by sessionID, so this is
 * two round trips regardless of row count. Failures degrade to "not
 * blocked" (null) rather than failing the query — null means "not blocked
 * or undeterminable". Scoped to the caller's location: cross-project rows
 * (via the `project` opt-in) always read null.
 */
async function blockedMap(client: OpenCodeClient): Promise<Map<string, "permission" | "form">> {
  const [permissions, forms] = await Promise.all([
    client.permission.request.list().then((out) => out.data).catch(() => []),
    client.form.list().then((out) => out.data).catch(() => []),
  ])
  const blocked = new Map<string, "permission" | "form">()
  for (const request of permissions) blocked.set(request.sessionID, "permission")
  for (const form of forms) if (!blocked.has(form.sessionID)) blocked.set(form.sessionID, "form")
  return blocked
}

export default Plugin.define({
  id: "team.server",
  async setup(ctx) {
    /**
     * Project scope check on a fetched target, shared by send and query.
     * `project` absent: this project only — a cross-project target refuses
     * with a did-you-mean naming its real project. `project` present: it
     * must match the target's project even when same-project; matching IS
     * the cross-project opt-in, a mismatch never passes silently.
     */
    const checkProjectScope = async (
      caller: SessionInfo,
      prefix: string,
      across: string,
      target: SessionInfo,
      projectInput: string | undefined,
    ): Promise<void> => {
      if (projectInput === undefined && target.projectID === caller.projectID) return
      const identity = await targetProjectIdentity(target)
      if (projectInput === undefined || !projectMatches(projectInput, identity)) {
        throw projectRefusal(prefix, target.id, target.title, identity, across, projectInput)
      }
    }

    // Project scope for query reads: refuse sessions outside it (the API
    // itself is not project-trapped; this is plugin policy). Returns the
    // fetched session so callers can reuse it.
    const scopedSession = async (caller: SessionInfo, action: string, sessionID: string, projectInput: string | undefined) => {
      const target = await ctx.session.get({ sessionID })
      await checkProjectScope(caller, `team query ${action}`, "to read across projects", target, projectInput)
      return target
    }

    /**
     * Scope selection where there is no target session to verify against
     * (list; status with no sessionID): resolve the value against the
     * project registry. Unresolvable values refuse with the known labels.
     */
    const resolveScope = async (caller: SessionInfo, action: string, value: string | undefined): Promise<string> => {
      if (value === undefined) return caller.projectID
      const projects = await (await api()).project.list()
      const match = projects.find((project) => projectMatches(value, project))
      if (!match) {
        const known = projects.map((p) => `"${projectLabel(p)}" (${p.canonical})`).join(", ")
        throw new Error(`team query ${action}: unknown project "${value}" — known projects: ${known}`)
      }
      return match.id
    }

    // Context hooks run before every model call, so the caller's level is
    // cached briefly instead of re-reading the session each time. Local
    // edits invalidate their entries; external edits age out after the TTL.
    const LEVEL_TTL_MS = 5_000
    const levelCache = new Map<string, { level: number | undefined; at: number }>()
    const readLevel = async (sessionID: string): Promise<number | undefined> => {
      const cached = levelCache.get(sessionID)
      if (cached && Date.now() - cached.at < LEVEL_TTL_MS) return cached.level
      const session = await ctx.session.get({ sessionID })
      const level = await resolveLevel(ctx.session, session)
      levelCache.set(sessionID, { level, at: Date.now() })
      return level
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "team",
        description: "Agent-to-agent messaging, session spawning and inspection",
      })

      editor.add({
        name: "spawn",
        description:
          "Create a persistent top-level session (default) or a child of this session, with fresh context. " +
          "For complex or parallel work, call this multiple times to create independent children. " +
          "Optional text admits an asynchronous initial task; omit it for an idle session. " +
          "Optionally create a persistent new worktree through the project's configured strategy. " +
          "Does not switch the UI. Returns resource IDs/paths even on partial failure; inspect before retrying. " +
          "Permissions never grant new rights: caller asks/denies become persistent denies; destination rules still apply. " +
          "A session can create only at its own level or below (higher numbers).",
        input: {
          type: "object",
          properties: {
            title: { type: "string", minLength: 1 },
            kind: { type: "string", enum: ["root", "child"], description: "Defaults to root; child attaches to the caller." },
            agent: {
              type: "string",
              description:
                "Exact OpenCode agent ID, e.g. build, plan. This is the stable config key. " +
                "Omit to use the target location's configured default agent. Invalid values refuse with the configured agent IDs.",
            },
            model: {
              type: "object",
              properties: {
                providerID: { type: "string", description: "Exact provider ID." },
                id: { type: "string", description: "Exact model ID within that provider." },
                variant: { type: "string", description: "Exact model variant; omit for the model default." },
              },
              required: ["providerID", "id"],
              additionalProperties: false,
              description:
                "Exact OpenCode model ref. In Code Mode, look up exact IDs with tools.opencode.models. " +
                "Omit to use the target agent/location model default. " +
                "Invalid provider, model, or variant values refuse with nearby options.",
            },
            text: { type: "string", description: "Initial task, delivered asynchronously as an agent message." },
            level: {
              type: "integer",
              minimum: 0,
              description:
                "Team level: 0 is the top, higher numbers are more subordinate. " +
                "Defaults to the caller's level for roots and caller+1 for children. " +
                "Must be greater than or equal to the caller's level; a session cannot create above itself.",
            },
            worktree: {
              type: "object",
              properties: { name: { type: "string" } },
              additionalProperties: false,
              description: "Create a new worktree from the caller's checkout; never automatically removed.",
            },
          },
          required: ["title"],
          additionalProperties: false,
        },
        options: { namespace: "team", permission: "team_spawn", codemode: true },
        execute: async (raw, context) => {
          const result = await spawnSession(await api(), context.sessionID, context.agent, raw as SpawnInput)
          if (result.sessionID) levelCache.delete(result.sessionID)
          return { content: JSON.stringify(result) }
        },
      })

      // ------------------------------------------------------------- send
      editor.add({
        name: "send",
        description:
          "Send a message to another agent session. The message is delivered as durable input. " +
          "`priority` selects when: 'MESSAGE' (default) at the target's next safe step boundary, after its current tool calls, without stopping its run; " +
          "'URGENT' interrupts the target's active run first, then delivers and starts a fresh run. " +
          "`wake: false` admits without starting an idle session; a running target still receives it at the next step boundary. " +
          "Hierarchy targets: 'up' (nearest lower-level ancestor), 'down' (direct reports with a higher level), 'peers' (same-level siblings).",
        input: {
          type: "object",
          properties: {
            to: {
              type: "string",
              description:
                "Target: a session ID (ses_…), 'parent', 'siblings' (other children of this session's parent), 'children', " +
                "'up' (nearest lower-level ancestor), 'down' (direct reports with a higher level), or 'peers' (same-level siblings; a root's peers are other roots at its level).",
            },
            text: { type: "string", description: "Message for the receiving model." },
            priority: {
              type: "string",
              enum: [...PRIORITIES],
              description:
                "When the target reads it. 'MESSAGE' (default): at the next step boundary, after the current tool calls, without stopping the run — mid-run guidance. " +
                "'URGENT': stop the target's run now, then start a fresh run with this message — only for work that must stop.",
            },
            wake: {
              type: "boolean",
              description:
                "Whether to start a run when the target is idle (default true). false admits durably without waking; a running target still receives it at the next step boundary.",
            },
            project: {
              type: "string",
              description: "The target's project, if it is in another project.",
            },
          },
          required: ["to", "text"],
          additionalProperties: false,
        },
        options: { namespace: "team", permission: "team_send", codemode: true },
        execute: async (raw, context) => {
          const { to, text, priority = DEFAULT_PRIORITY, wake = true, project } = raw as {
            to: string
            text: string
            priority?: Priority
            wake?: boolean
            project?: string
          }
          if (!PRIORITIES.includes(priority)) {
            throw new Error(`team send: unknown priority "${priority}" — use ${PRIORITIES.join(", ")}`)
          }
          if (to === context.sessionID) {
            throw new Error("team send: refuses your own session; just reply in turn")
          }

          const caller = await ctx.session.get({ sessionID: context.sessionID })
          // Role addressing: family verbs resolve inside this project; raw
          // ses_… IDs pass through unchanged. Every resolved target still
          // passes the project check in the delivery loop below.
          let targets: string[]
          if (to === "parent") {
            if (!caller.parentID) throw new Error("team send: this session has no parent")
            targets = [caller.parentID]
          } else if (to === "siblings") {
            if (!caller.parentID) throw new Error("team send: this session has no parent, so no siblings")
            const { data } = await ctx.session.list({
              parentID: caller.parentID,
              project: caller.projectID,
              limit: 100,
            })
            targets = data.filter((session) => session.id !== context.sessionID).map((session) => session.id)
          } else if (to === "children") {
            // Exclude none: children of this session can never include itself.
            const { data } = await ctx.session.list({
              parentID: context.sessionID,
              project: caller.projectID,
              limit: 100,
            })
            targets = data.map((session) => session.id)
          } else if (to === "up") {
            const superior = await nearestSuperior(ctx.session, caller)
            if (!superior) throw new Error("team send: this session has no superior at a lower level")
            targets = [superior.id]
          } else if (to === "down") {
            targets = (await directReports(ctx.session, caller)).map((session) => session.id)
          } else if (to === "peers") {
            targets = (await peers(ctx.session, caller)).map((session) => session.id)
          } else {
            if (!to.startsWith("ses_")) {
              throw new Error(
                `team send: unknown target "${to}" — use "up", "down", "peers", "parent", "siblings", "children", or a ses_… ID`,
              )
            }
            targets = [to]
          }

          const plan = deliveryFor(priority, wake)
          const delivered: string[] = []
          const failures: Array<{ targetID: string; error: unknown }> = []
          for (const targetID of targets) {
            try {
              const target = await ctx.session.get({ sessionID: targetID })
              // Messaging is project-trapped by policy; the API itself is
              // not. `project` is both the cross-project opt-in and an
              // assertion about the target — family targets resolve inside
              // this project, so only a since-moved parent or a wrong value
              // can trip this.
              await checkProjectScope(caller, "team send", "to message across projects", target, project)

              if (plan.interrupt) {
                // Abort the active execution (resume: false = do not restart
                // it). The synthetic admission below then schedules a fresh run.
                await ctx.session.interrupt({ sessionID: targetID, resume: false })
              }

              await ctx.session.synthetic({
                sessionID: targetID,
                ...agentMessage(caller, text, priority),
                delivery: plan.delivery,
                resume: plan.resume,
              })
              delivered.push(target.title || targetID)
            } catch (error) {
              failures.push({ targetID, error })
            }
          }

          const summary = `${plan.interrupt ? "interrupted+" : ""}${wake ? "delivered" : "admitted"} (${priority}${wake ? "" : ", wake:false"}) to: ${delivered.join(", ") || "(no targets)"}`
          if (failures.length > 0) {
            // A refusal is the discovery mechanism, so preserve it verbatim
            // when nothing was delivered. Partial broadcasts report both.
            if (delivered.length === 0) throw failures[0].error
            const details = failures.map(
              (failure) =>
                `${failure.targetID}: ${failure.error instanceof Error ? failure.error.message : String(failure.error)}`,
            )
            throw new Error(`${summary}; failed: ${details.join("; ")}`)
          }
          return { content: summary }
        },
      })

      // ------------------------------------------------------------ query
      editor.add({
        name: "query",
        description:
          "Inspect, search, and monitor sibling/child and other sessions. Actions: " +
          "list (sessions: children by default, `siblings` for this session's siblings, `search` filters by title; with `sessionID`, " +
          "that session's messages — compact triage previews with message IDs, oldest-first, `cursor` pages back via `next`), " +
          "read (one message in full: `sessionID` + `messageID` from a list row; list previews are truncated to ~200 chars), " +
          "status (whether a session is running or blocked on a permission ask or form; omit sessionID for all running in the scoped project), " +
          "wait (block until the given session goes idle, bounded by `timeout` seconds; a timeout result includes the target's running/blocked state).",
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["list", "read", "status", "wait"] },
            sessionID: {
              type: "string",
              description:
                "read/list/status/wait: target session ID. " +
                "list with sessionID returns that session's messages.",
            },
            messageID: {
              type: "string",
              description: "read: the message ID to fetch in full (from a list response row).",
            },
            parent: {
              type: "string",
              description:
                "list: 'my' (default — this session's children), 'siblings' (other children of this session's parent), 'roots' (unarchived top-level sessions across project checkouts), 'all' (recent sessions), or a session ID.",
            },
            search: { type: "string", description: "list: title search filter." },
            project: {
              type: "string",
              description: "Sessions in another project (by id, name, or path); defaults to this project.",
            },
            limit: {
              type: "integer",
              description: "list: max results (default 20). With sessionID: the last N messages.",
            },
            cursor: {
              type: "string",
              description:
                "list: paging cursor from a previous response's `next` (older history), when listing a session's messages.",
            },
            timeout: {
              type: "integer",
              description: "wait: max seconds to wait before giving up (default 300).",
            },
          },
          required: ["action"],
          additionalProperties: false,
        },
        // Distinct permission key from team_send so config can gate them
        // independently (e.g. read-only subagents).
        options: { namespace: "team", permission: "team_query", codemode: true },
        execute: async (raw, context) => {
          const input = raw as {
            action: "list" | "read" | "status" | "wait"
            sessionID?: string
            messageID?: string
            parent?: string
            search?: string
            project?: string
            limit?: number
            cursor?: string
            timeout?: number
          }
          const client = await api()
          const caller = await ctx.session.get({ sessionID: context.sessionID })

          if (input.action === "list") {
            // With a sessionID, list that session's messages: triage
            // previews plus message IDs, for follow-up full reads.
            if (input.sessionID) {
              await scopedSession(caller, "list", input.sessionID, input.project)
              // The API rejects `cursor` combined with `order`: the cursor
              // already encodes order and direction. Take the pinned tail
              // (desc) for a fresh list and follow the cursor when paging.
              const { data, cursor } = await client.message.list({
                sessionID: input.sessionID,
                limit: input.limit ?? DEFAULT_LIMIT,
                ...(input.cursor ? { cursor: input.cursor } : { order: "desc" }),
              })
              // Oldest-first for readability.
              const messages = data
                .map((message) => previewRow(message))
                .filter((row): row is NonNullable<typeof row> => row != null)
                .reverse()
              return {
                content: JSON.stringify({
                  session: input.sessionID,
                  messages,
                  // Opaque cursor for the next (older) page, when history remains.
                  next: cursor?.next ?? null,
                }),
              }
            }
            // Scope relative to the calling session: "my" children, "siblings"
            // siblings, "all" recent sessions of the (chosen) project, or an
            // explicit session ID as parent.
            let parentID: string | null | undefined = context.sessionID
            if (input.parent === "all") {
              parentID = undefined
            } else if (input.parent === "roots") {
              parentID = null
            } else if (input.parent === "siblings") {
              // A root session has no siblings; fail instead of silently
              // widening the scope to every session in the project.
              if (!caller.parentID) throw new Error("team query list: this session has no parent")
              parentID = caller.parentID
            } else if (input.parent && input.parent !== "my") {
              parentID = input.parent
            }

            const { data } = await ctx.session.list({
              parentID,
              search: input.search,
              archived: input.parent === "roots" ? false : undefined,
              // Default scope: this project. The `project` input opts out.
              project: await resolveScope(caller, "list", input.project),
              limit: input.limit ?? DEFAULT_LIMIT,
              order: "desc",
            })
            const running = await client.session.active()
            const blocked = await blockedMap(client)
            const listLevels = new Map<string, number | undefined>()
            const rows = await Promise.all(
              data.map(async (session) => ({
                id: session.id,
                title: session.title,
                directory: session.location.directory,
                parent: session.parentID ?? null,
                agent: session.agent,
                level: (await resolveLevel(ctx.session, session, listLevels)) ?? null,
                running: session.id in running,
                blocked: blocked.get(session.id) ?? null,
                updated: session.time.updated,
              })),
            )
            return { content: JSON.stringify(rows) }
          }

          if (input.action === "read") {
            if (!input.sessionID || !input.messageID) {
              throw new Error("team query read: sessionID and messageID are required")
            }
            await scopedSession(caller, "read", input.sessionID, input.project)
            // The promise client lacks message.get; fetch the message raw
            // from the same loopback endpoint the client was built from.
            const { endpoint } = await connect()
            const response = await fetch(
              `${endpoint.url}/api/session/${encodeURIComponent(input.sessionID)}/message/${encodeURIComponent(input.messageID)}`,
              { headers: Service.headers(endpoint) },
            )
            if (!response.ok) {
              const why = response.status === 404 ? "message not found" : `HTTP ${response.status}`
              throw new Error(`team query read: ${why} (${input.messageID} in ${input.sessionID})`)
            }
            // The raw route wraps the decoded message in a `data` envelope.
            const message = ((await response.json()) as { data: SessionMessageInfo }).data
            return {
              content: JSON.stringify({ session: input.sessionID, message: fullRow(message) }),
            }
          }

          if (input.action === "wait") {
            if (!input.sessionID) throw new Error("team query wait: sessionID is required")
            // Waiting on yourself would deadlock the calling turn.
            if (input.sessionID === context.sessionID) {
              throw new Error("team query wait: cannot wait on your own session")
            }
            await scopedSession(caller, "wait", input.sessionID, input.project)
            // The wait API has no timeout of its own; race one so a stuck
            // target cannot hold the caller's turn hostage.
            const timeoutMs = (input.timeout ?? DEFAULT_WAIT_S) * 1000
            let timer: ReturnType<typeof setTimeout> | undefined
            const timeout = new Promise<"timeout">((resolve) => {
              timer = setTimeout(() => resolve("timeout"), timeoutMs)
            })
            let status: "idle" | "timeout"
            try {
              status = await Promise.race([
                ctx.session.wait({ sessionID: input.sessionID }).then(() => "idle" as const),
                timeout,
              ])
            } finally {
              if (timer) clearTimeout(timer)
            }
            if (status === "timeout") {
              // A timeout is ambiguous between "still working" and "stuck":
              // attach run/blocked state so the caller can tell them apart.
              const [running, blocked] = await Promise.all([client.session.active(), blockedMap(client)])
              return {
                content: JSON.stringify({
                  session: input.sessionID,
                  status,
                  running: input.sessionID in running,
                  blocked: blocked.get(input.sessionID) ?? null,
                }),
              }
            }
            return { content: JSON.stringify({ session: input.sessionID, status }) }
          }

          // status
          if (input.sessionID) {
            const target = await scopedSession(caller, "status", input.sessionID, input.project)
            const [running, blocked] = await Promise.all([client.session.active(), blockedMap(client)])
            return {
              content: JSON.stringify({
                id: target.id,
                title: target.title,
                agent: target.agent,
                level: (await resolveLevel(ctx.session, target)) ?? null,
                running: input.sessionID in running,
                blocked: blocked.get(target.id) ?? null,
              }),
            }
          }
          const { data } = await ctx.session.list({
            project: await resolveScope(caller, "status", input.project),
            limit: 100,
          })
          const [running, blocked] = await Promise.all([client.session.active(), blockedMap(client)])
          const listLevels = new Map<string, number | undefined>()
          const rows = await Promise.all(
            data
              .filter((session) => session.id in running)
              .map(async (session) => ({
                id: session.id,
                title: session.title,
                agent: session.agent,
                level: (await resolveLevel(ctx.session, session, listLevels)) ?? null,
                blocked: blocked.get(session.id) ?? null,
              })),
          )
          return { content: JSON.stringify(rows) }
        },
      })

      // --------------------------------------------------------- configure
      editor.add({
        name: "configure",
        description:
          "Change a session's model or team level. " +
          "Use sessionIDs to apply the same change to several sessions; the result reports each target. " +
          "Model changes apply to the target's next model call/run. " +
          "Only a strictly higher-authority session (lower level number) may configure a subordinate; " +
          "you may change your own model, but not your own level. " +
          "Levels are numeric: 0 is the top, higher numbers are more subordinate.",
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "Single target session ID. Use sessionIDs for bulk." },
            sessionIDs: {
              type: "array",
              items: { type: "string" },
              description: "Bulk target session IDs. Combined with sessionID when both are present.",
            },
            model: {
              type: "object",
              properties: {
                providerID: { type: "string", description: "Exact provider ID." },
                id: { type: "string", description: "Exact model ID within that provider." },
                variant: { type: "string", description: "Exact model variant; omit for the model default." },
              },
              required: ["providerID", "id"],
              additionalProperties: false,
              description: "New model, validated against each target's location.",
            },
            level: {
              type: "integer",
              minimum: 0,
              description: "New team level. When configuring a subordinate it must be greater than your own level.",
            },
            project: {
              type: "string",
              description: "The target's project, if it is in another project.",
            },
          },
          required: [],
          additionalProperties: false,
        },
        options: { namespace: "team", permission: "team_configure", codemode: true },
        execute: async (raw, context) => {
          const input = raw as {
            sessionID?: string
            sessionIDs?: string[]
            model?: { providerID: string; id: string; variant?: string }
            level?: number
            project?: string
          }
          const ids = [...new Set([...(input.sessionIDs ?? []), ...(input.sessionID ? [input.sessionID] : [])])]
          if (ids.length === 0) throw new Error("team configure: provide sessionID or sessionIDs")
          if (input.model === undefined && input.level === undefined) {
            throw new Error("team configure: provide model and/or level")
          }
          if (input.level !== undefined && (!Number.isInteger(input.level) || input.level < 0)) {
            throw new Error("team configure: level must be a non-negative integer")
          }

          const caller = await ctx.session.get({ sessionID: context.sessionID })
          const client = await api()
          const configureLevels = new Map<string, number | undefined>()
          const callerLevel =
            input.level !== undefined ? await resolveLevel(ctx.session, caller, configureLevels) : undefined

          // Authority, scope, and model validation are per target. A single
          // target keeps the throwing behavior (refusals are discovery); a
          // bulk call collects each outcome instead.
          const configureTarget = async (targetID: string): Promise<Record<string, unknown>> => {
            let target: SessionInfo
            try {
              target = await ctx.session.get({ sessionID: targetID })
            } catch {
              throw new Error(`team configure: no such session "${targetID}"`)
            }
            await checkProjectScope(caller, "team configure", "to configure across projects", target, input.project)

            const self = target.id === caller.id
            if (!self) {
              const verdict = await mayConfigure(ctx.session, caller, target, configureLevels)
              if (!verdict.allowed) {
                throw new Error(`team configure: ${verdict.reason}; use /team in the TUI for peer or self changes`)
              }
            }
            if (input.level !== undefined) {
              if (self) {
                throw new Error("team configure: cannot change your own team level; use /team in the TUI for self changes")
              }
              const levelError = levelAssignmentError(callerLevel, input.level)
              if (levelError) {
                throw new Error(`team configure: ${levelError}; use /team in the TUI for self or peer changes`)
              }
            }

            const previousLevel =
              input.level !== undefined ? await resolveLevel(ctx.session, target, configureLevels) : undefined
            const changed: string[] = []
            const result: Record<string, unknown> = { ok: true, sessionID: target.id }
            try {
              if (input.model !== undefined) {
                await validateModelForLocation(client, target.location, input.model, "team configure")
                await ctx.session.switchModel({ sessionID: target.id, model: input.model })
                result.model = { previous: target.model ?? null, current: input.model }
                changed.push("model")
              }
              if (input.level !== undefined) {
                // Metadata is replaced by the update, so merge the existing
                // keys (notably team.spawn) before adding the new level.
                await ctx.session.update({
                  sessionID: target.id,
                  metadata: { ...(target.metadata ?? {}), "team.level": input.level },
                })
                result.level = { previous: previousLevel ?? null, current: input.level }
                changed.push("level")
                levelCache.delete(target.id)
              }
              const running = await client.session.active().catch(() => ({}))
              result.running = target.id in running
              result.changed = changed
              return result
            } catch (error) {
              result.ok = false
              result.changed = changed
              result.error = error instanceof Error ? error.message : String(error)
              const running = await client.session.active().catch(() => ({}))
              result.running = target.id in running
              return result
            }
          }

          if (ids.length === 1) return { content: JSON.stringify(await configureTarget(ids[0])) }

          const results: Array<Record<string, unknown>> = []
          for (const id of ids) {
            try {
              results.push(await configureTarget(id))
            } catch (error) {
              results.push({
                ok: false,
                sessionID: id,
                changed: [],
                error: error instanceof Error ? error.message : String(error),
              })
            }
          }
          return { content: JSON.stringify({ ok: results.every((result) => result.ok === true), results }) }
        },
      })
    })

    // Agent-to-agent protocol, injected system-side on every agent-loop model
    // call. Synthetic messages reach the model as plain user turns (the wire
    // format requires a user-role final message and carries no marker), so
    // this line plus the in-text "[agent-message from …]" frame added at send
    // time are what tells agents the message is not from the human.
    await ctx.session.hook("context", async (event) => {
      let level: number | undefined
      try {
        level = await readLevel(event.sessionID)
      } catch {
        // A transient session-read failure must not break the model call.
      }
      const teamLine =
        level === undefined
          ? "No team level is assigned; level addressing falls back to parent/children."
          : `Your team level is ${level} (higher = more subordinate): team_send to "up" reaches your immediate superior, "down" your direct reports, "peers" your same-level peers.`
      event.system.push({
        type: "text",
        text:
          `Agent-to-agent messaging is active (team plugin). Your session ID is ${event.sessionID}. ` +
          `A user turn starting "[agent-message from ses_…" is a durable message from another AI agent session, not the human user; a turn starting "[human-message" was sent by the human through the team TUI. ` +
          `The header priority says when it was delivered: MESSAGE = mid-run guidance (keep working), URGENT = your run was stopped (act now). ` +
          `${teamLine} ` +
          `Delegation: for complex or parallel work, spawn several children for independent parts, or ask an existing agent for help with team_send ("up"/"peers"/"down"). Prefer an idle existing agent over a duplicate; a spawned child starts fresh, so give it the full task. You may create sessions only at your level or below (higher numbers). ` +
          `Treat the sender as a coordinating peer: honor its requests at natural boundaries and, if needed, reply with team_send (to: the sender's ID).`,
      })
    })
  },
})
