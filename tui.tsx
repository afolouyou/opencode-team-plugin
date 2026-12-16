// team (TUI half) — little one-off TUI bits for the team plugin package.
// Nothing here submits prompts or runs model turns; state comes from the
// TUI's own client-side session store, which the host keeps live-synced.
//
// Each bit is one KeymapCommand factory below; add new ones to COMMANDS.
// Slash/palette only: keep `bind: false` and leave the layer's `bindings`
// unset unless a bit genuinely deserves a keyboard shortcut.
//
// The file is named .tsx for the TUI loader convention (see README) even
// though nothing here renders JSX (yet).

import { spawnSync } from "node:child_process"
import process from "node:process"
import { Plugin } from "@opencode/plugin/tui"
import type { Context, KeymapCommand } from "@opencode/plugin/tui/context"
import type { SessionInboxInfo, SessionInfo } from "@opencode/client"
import { deliveryFor, type Priority } from "./agent-message.ts"
import { effectiveLevel } from "./hierarchy.ts"

// How long the session-ID toast stays up: long enough to read and
// mouse-select, short enough not to linger.
const TOAST_MS = 10_000

type ModelChoice = { providerID: string; id: string; variant?: string }
type BulkScope = "down" | "subtree" | "level"

// Copy via the platform clipboard utility; the TUI has no host-clipboard
// API and the terminal's OSC 52 support varies. Returns false when no
// utility succeeded — callers still show the text so it can be
// mouse-selected.
function copyToClipboard(text: string): boolean {
  const tryCopy = (command: string, args: string[] = []) => {
    try {
      return spawnSync(command, args, { input: text }).status === 0
    } catch {
      return false
    }
  }
  if (process.platform === "darwin") return tryCopy("pbcopy")
  if (process.platform === "win32") return tryCopy("clip")
  return tryCopy("wl-copy") || tryCopy("xclip", ["-selection", "clipboard"])
}

// Copy via OSC 52 through the TUI renderer — the same terminal-escape
// backend the built-in "Copy session ID" command uses. The builtin combines
// it with the OS pasteboard through an internal native host-clipboard
// service (its "all-available" policy); that service is not exposed to
// plugins, so the platform utility above stands in for the host side. Both
// destinations are attempted: terminals gate OSC 52 behind settings and SSH
// forwards often disable it, while utilities are absent on headless boxes —
// each covers the other's gaps. Returns false when the escape was not
// written.
function copyViaOsc52(context: Context, text: string): boolean {
  // The renderer is opentui's CliRenderer (an optional peer, so it types as
  // any through the plugin context); declare just the slice used here.
  const renderer = context.renderer as unknown as {
    isOsc52Supported(): boolean
    copyToClipboardOSC52(text: string): boolean
  }
  try {
    return renderer.isOsc52Supported() && renderer.copyToClipboardOSC52(text)
  } catch {
    return false
  }
}

// Copy a session ID to every clipboard destination and toast the result.
// Both destinations are attempted even when one succeeds: OSC 52 success
// only means the escape was written (terminals may gate or ignore it), and
// platform utilities may be absent on headless boxes — each covers the
// other's gaps.
function copySessionId(context: Context, sessionID: string): void {
  const copiedOsc52 = copyViaOsc52(context, sessionID)
  const copiedLocal = copyToClipboard(sessionID)
  const copied = copiedOsc52 || copiedLocal
  context.ui.toast.show({
    title: copied ? "Session ID copied" : "Session ID (clipboard unavailable)",
    message: sessionID,
    variant: copied ? "success" : "warning",
    duration: copied ? 2_000 : TOAST_MS,
  })
}

function levelLabel(level: number | undefined): string {
  return level === undefined ? "L?" : `L${level}`
}

// The TUI store has every known session, so inheritance resolves
// synchronously by walking parents in memory.
function levelOf(context: Context, session: SessionInfo): number | undefined {
  return effectiveLevel(session, (sessionID) => context.data.session.get(sessionID))
}

function modelLabel(session: SessionInfo): string | undefined {
  const model = session.model
  if (!model) return undefined
  return `${model.id}${model.variant ? `#${model.variant}` : ""}`
}

// Pending-message priorities ride in the synthetic metadata. Surface a
// compact count so "inbox:2" does not hide an urgent item.
function pendingPriorities(pending: SessionInboxInfo[]): string[] {
  const counts = new Map<string, number>()
  for (const item of pending) {
    if (item.type !== "user" && item.type !== "synthetic") continue
    const priority = item.payload.metadata?.priority
    if (typeof priority !== "string") continue
    counts.set(priority, (counts.get(priority) ?? 0) + 1)
  }
  return [...counts].map(([priority, count]) => (count > 1 ? `${priority}×${count}` : priority))
}

// The TUI dialogs pick up the current session store; these helpers keep the
// bulk scopes honest without needing another server round trip.
function familySessions(context: Context, session: SessionInfo): SessionInfo[] {
  return context.data.session
    .list()
    .filter((candidate) => candidate.projectID === session.projectID && candidate.time.archived == null)
}

function directReportSessions(context: Context, session: SessionInfo): SessionInfo[] {
  const level = levelOf(context, session)
  return familySessions(context, session).filter((candidate) => {
    if (candidate.id === session.id || candidate.parentID !== session.id) return false
    if (level === undefined) return true
    const candidateLevel = levelOf(context, candidate)
    return candidateLevel === undefined || candidateLevel > level
  })
}

function descendantSessions(context: Context, session: SessionInfo): SessionInfo[] {
  const byParent = new Map<string, SessionInfo[]>()
  for (const candidate of familySessions(context, session)) {
    if (!candidate.parentID) continue
    const group = byParent.get(candidate.parentID) ?? []
    group.push(candidate)
    byParent.set(candidate.parentID, group)
  }
  const seen = new Set<string>([session.id])
  const queue = [...(byParent.get(session.id) ?? [])]
  const out: SessionInfo[] = []
  while (queue.length > 0) {
    const candidate = queue.shift()!
    if (seen.has(candidate.id)) continue
    seen.add(candidate.id)
    out.push(candidate)
    queue.push(...(byParent.get(candidate.id) ?? []))
  }
  return out
}

function levelSessions(context: Context, session: SessionInfo, level: number): SessionInfo[] {
  return familySessions(context, session).filter(
    (candidate) => candidate.id !== session.id && levelOf(context, candidate) === level,
  )
}

async function chooseModel(context: Context, session: SessionInfo): Promise<ModelChoice | undefined> {
  const output = await context.client.model
    .list({ location: { directory: session.location.directory }, types: ["chat"] })
    .catch((error: unknown) => {
      context.ui.toast.show({ title: "Could not list models", message: String(error), variant: "warning" })
      return undefined
    })
  if (!output) return

  const options: Array<{ title: string; value: ModelChoice }> = output.data
    .filter((model) => model.enabled)
    .flatMap((model) => {
      const base: ModelChoice = { providerID: model.providerID, id: model.id }
      return [
        { title: `${model.providerID}/${model.id}`, value: base },
        ...(model.variants ?? []).map((variant) => ({
          title: `${model.providerID}/${model.id} · ${variant.id}`,
          value: { ...base, variant: variant.id },
        })),
      ]
    })
  if (options.length === 0) {
    context.ui.toast.show({ message: "No chat models available", variant: "warning" })
    return
  }
  try {
    context.ui.dialog.set({ size: "xlarge" })
  } catch {}
  return context.ui.dialog.select<ModelChoice>({
    title: `Model for ${session.title || session.id}`,
    options,
  })
}

async function chooseLevel(context: Context, current: number | undefined): Promise<number | undefined> {
  const input = await context.ui.dialog.prompt({
    title: "Team level",
    description: "0 is the top; higher numbers are more subordinate.",
    placeholder: "0",
    value: current === undefined ? "" : String(current),
  })
  if (input === undefined) return
  const raw = input.trim()
  if (raw === "") return
  const level = Number(raw)
  if (!Number.isInteger(level) || level < 0) {
    context.ui.toast.show({ message: "Level must be a non-negative integer", variant: "warning" })
    return
  }
  return level
}

// Change the model of an existing session from the TUI. The client picks up
// the switch on the next call/run; no model turn is started here.
async function changeModel(context: Context, session: SessionInfo): Promise<boolean> {
  const model = await chooseModel(context, session)
  if (!model) return false
  const confirmed = await context.ui.dialog.confirm({
    title: "Switch model?",
    message: `${session.title || session.id} → ${model.providerID}/${model.id}${model.variant ? ` · ${model.variant}` : ""}`,
    label: { confirm: "Switch", cancel: "Cancel" },
  })
  if (!confirmed) return false
  try {
    await context.client.session.switchModel({ sessionID: session.id, model })
    await context.data.session.sync(session.id).catch(() => {})
    context.ui.toast.show({
      title: "Model switched",
      message: `${session.title || session.id} uses ${model.id}${model.variant ? ` · ${model.variant}` : ""} from the next call`,
      variant: "success",
    })
    return true
  } catch (error) {
    context.ui.toast.show({ title: "Model switch failed", message: String(error), variant: "warning" })
    return false
  }
}

// The human is the root of authority, so this bypasses the agent-side
// hierarchy checks in team_configure. The written level still drives the
// agents' own addressing and authority.
async function changeLevel(context: Context, session: SessionInfo): Promise<boolean> {
  const current = levelOf(context, session)
  const level = await chooseLevel(context, current)
  if (level === undefined) return false
  try {
    await context.client.session.update({
      sessionID: session.id,
      metadata: { ...(session.metadata ?? {}), "team.level": level },
    })
    await context.data.session.sync(session.id).catch(() => {})
    context.ui.toast.show({
      title: "Team level updated",
      message: `${session.title || session.id}: ${levelLabel(current)} → L${level}`,
      variant: "success",
    })
    return true
  } catch (error) {
    context.ui.toast.show({ title: "Level update failed", message: String(error), variant: "warning" })
    return false
  }
}

// Send as the human, not as an agent: the frame is [human-message | …], so
// the receiving model can tell the difference. Priorities use the same
// queue/steer/interrupt contract as team_send.
async function sendMessage(context: Context, session: SessionInfo): Promise<boolean> {
  const text = await context.ui.dialog.prompt({
    title: `Message to ${session.title || session.id}`,
    description: "Sent as the human, not as an agent message.",
  })
  if (text === undefined || text.trim() === "") return false

  const priority = await context.ui.dialog.select<Priority>({
    title: "Message priority",
    current: "MESSAGE",
    options: [
      { title: "MESSAGE", value: "MESSAGE", description: "Delivered at the next step boundary; the run continues." },
      { title: "URGENT", value: "URGENT", description: "Stops the target's run first, then starts a fresh one." },
    ],
  })
  if (!priority) return false

  const plan = deliveryFor(priority, true)
  if (plan.interrupt) {
    const confirmed = await context.ui.dialog.confirm({
      title: "Interrupt the target?",
      message: "URGENT stops the target's active run before delivering this message.",
      label: { confirm: "Stop and send", cancel: "Cancel" },
    })
    if (!confirmed) return false
  }

  try {
    if (plan.interrupt) await context.client.session.interrupt({ sessionID: session.id, resume: false })
    await context.client.session.synthetic({
      sessionID: session.id,
      text: `[human-message | ${priority}]\n${text}`,
      description: `Message from the human (${priority})`,
      metadata: { from: "human", priority },
      delivery: plan.delivery,
      resume: plan.resume,
    })
    await context.data.session.sync(session.id).catch(() => {})
    context.ui.toast.show({
      title: "Message sent",
      message: `${priority} to ${session.title || session.id}`,
      variant: "success",
    })
    return true
  } catch (error) {
    context.ui.toast.show({ title: "Send failed", message: String(error), variant: "warning" })
    return false
  }
}

// Bulk changes are human-initiated and relative to the selected session:
// its direct reports, its whole subtree, or every session at a chosen level.
async function bulkChange(context: Context, session: SessionInfo, kind: "model" | "level"): Promise<boolean> {
  try {
    context.ui.dialog.set({ size: "xlarge" })
  } catch {}
  const scope = await context.ui.dialog.select<BulkScope>({
    title: `Bulk ${kind} scope`,
    options: [
      { title: "Direct reports", value: "down", description: "Direct children below this session." },
      { title: "All descendants", value: "subtree", description: "Every session below this one." },
      { title: "Sessions at a level…", value: "level", description: "All sessions in this project at a chosen level." },
    ],
  })
  if (!scope) return false

  let levelFilter: number | undefined
  if (scope === "level") {
    levelFilter = await chooseLevel(context, levelOf(context, session))
    if (levelFilter === undefined) return false
  }
  const targets =
    scope === "down"
      ? directReportSessions(context, session)
      : scope === "subtree"
        ? descendantSessions(context, session)
        : levelSessions(context, session, levelFilter!)
  if (targets.length === 0) {
    context.ui.toast.show({ message: "No sessions in that scope", variant: "warning" })
    return false
  }
  const scopeLabel =
    scope === "down" ? "direct reports" : scope === "subtree" ? "descendants" : `sessions at L${levelFilter}`

  if (kind === "model") {
    const model = await chooseModel(context, session)
    if (!model) return false
    const confirmed = await context.ui.dialog.confirm({
      title: "Apply model to multiple sessions?",
      message: `${targets.length} ${scopeLabel} → ${model.providerID}/${model.id}${model.variant ? ` · ${model.variant}` : ""}`,
      label: { confirm: "Apply", cancel: "Cancel" },
    })
    if (!confirmed) return false
    let ok = 0
    const failures: string[] = []
    for (const target of targets) {
      try {
        await context.client.session.switchModel({ sessionID: target.id, model })
        await context.data.session.sync(target.id).catch(() => {})
        ok++
      } catch (error) {
        failures.push(`${target.title || target.id}: ${String(error)}`)
      }
    }
    if (failures.length > 0) {
      await context.ui.dialog.alert({ title: "Some sessions failed", message: failures.join("\n") })
    }
    context.ui.toast.show({
      title: "Bulk model change",
      message: `${ok} updated${failures.length > 0 ? `, ${failures.length} failed` : ""}`,
      variant: failures.length > 0 ? "warning" : "success",
    })
    return ok > 0
  }

  const nextLevel = await chooseLevel(context, levelOf(context, session))
  if (nextLevel === undefined) return false
  const confirmed = await context.ui.dialog.confirm({
    title: "Apply level to multiple sessions?",
    message: `${targets.length} ${scopeLabel} → L${nextLevel}`,
    label: { confirm: "Apply", cancel: "Cancel" },
  })
  if (!confirmed) return false
  let ok = 0
  const failures: string[] = []
  for (const target of targets) {
    try {
      await context.client.session.update({
        sessionID: target.id,
        metadata: { ...(target.metadata ?? {}), "team.level": nextLevel },
      })
      await context.data.session.sync(target.id).catch(() => {})
      ok++
    } catch (error) {
      failures.push(`${target.title || target.id}: ${String(error)}`)
    }
  }
  if (failures.length > 0) {
    await context.ui.dialog.alert({ title: "Some sessions failed", message: failures.join("\n") })
  }
  context.ui.toast.show({
    title: "Bulk level change",
    message: `${ok} updated${failures.length > 0 ? `, ${failures.length} failed` : ""}`,
    variant: failures.length > 0 ? "warning" : "success",
  })
  return ok > 0
}

async function pickAction(context: Context, session: SessionInfo): Promise<boolean> {
  try {
    context.ui.dialog.set({ size: "xlarge" })
  } catch {}
  const action = await context.ui.dialog.select<string>({
    title: `${session.title || session.id} · ${levelLabel(levelOf(context, session))}`,
    placeholder: "Choose an action",
    options: [
      { title: "Open session", value: "open", category: "this session", description: "Switch the TUI to this session." },
      { title: "Copy session ID", value: "copy", category: "this session", description: "Copy the ses_… ID." },
      { title: "Change model", value: "model", category: "this session", description: "Choose a chat model for this session." },
      { title: "Change team level", value: "level", category: "this session", description: "Human override; 0 is the top." },
      { title: "Send message", value: "send", category: "this session", description: "Send as the human with a message priority." },
      { title: "Bulk change model…", value: "bulk-model", category: "bulk", description: "Apply one model to reports, descendants, or a level." },
      { title: "Bulk change level…", value: "bulk-level", category: "bulk", description: "Apply one level to reports, descendants, or a level." },
    ],
  })
  if (!action) return false
  if (action === "open") {
    context.ui.router.navigate({ type: "session", sessionID: session.id })
    return false
  }
  if (action === "copy") {
    copySessionId(context, session.id)
    return false
  }
  if (action === "model") return changeModel(context, session)
  if (action === "level") return changeLevel(context, session)
  if (action === "send") return sendMessage(context, session)
  if (action === "bulk-model") return bulkChange(context, session, "model")
  if (action === "bulk-level") return bulkChange(context, session, "level")
  return false
}

// /session-id — copy the focused session's ID to the clipboard and show it.
// The CLI's `opencode session delete/export` and the team tools all want
// ses_… IDs. The TUI ships a built-in palette command for this
// (session.copy.id, "Copy session ID" under "Session"), but it is
// palette-only — this bit's value is the /session-id slash command from the
// composer.
function sessionIdCommand(context: Context): KeymapCommand {
  return {
    id: "team.session-id",
    title: "Show and copy session ID",
    description: "Copy the focused session's ID to the clipboard",
    group: "Team",
    bind: false,
    palette: true,
    slash: { name: "session-id" },
    run: () => {
      // Slash commands are typed in a session composer, so the focused route
      // is the session they belong to — except from the palette on home.
      const route = context.ui.router.current()
      if (route.type !== "session") {
        context.ui.toast.show({ message: "No session is open", variant: "warning" })
        return
      }
      copySessionId(context, route.sessionID)
    },
  }
}

// /team-init — make the focused session the explicit top of its team. The
// server treats an unranked root as level 0 already; this writes the level
// when the user wants it visible and stable.
function initCommand(context: Context): KeymapCommand {
  return {
    id: "team.init",
    title: "Set this session as team top-level",
    description: "Write team.level 0 on the focused session",
    group: "Team",
    bind: false,
    palette: true,
    slash: { name: "team-init" },
    run: async () => {
      const route = context.ui.router.current()
      if (route.type !== "session") {
        context.ui.toast.show({ message: "No session is open", variant: "warning" })
        return
      }
      const session = context.data.session.get(route.sessionID)
      if (!session) {
        context.ui.toast.show({ message: "Session not found", variant: "warning" })
        return
      }
      if (session.metadata?.["team.level"] === 0) {
        context.ui.toast.show({ message: "This session is already L0", variant: "success" })
        return
      }
      try {
        await context.client.session.update({
          sessionID: session.id,
          metadata: { ...(session.metadata ?? {}), "team.level": 0 },
        })
        await context.data.session.sync(session.id).catch(() => {})
        context.ui.toast.show({
          title: "Team level set",
          message: `${session.title || session.id} is L0`,
          variant: "success",
        })
      } catch (error) {
        context.ui.toast.show({ title: "Could not set level", message: String(error), variant: "warning" })
      }
    },
  }
}

// Per-session status for the tree. Beyond idle/running, surfaces the
// blocked-but-running distinction: a session stuck on a permission ask or a
// form is busy yet cannot progress until it is answered.
function sessionStatus(context: Context, sessionID: string): string {
  const data = context.data.session
  if ((data.permission.list(sessionID)?.length ?? 0) > 0) return "blocked:permission"
  if ((data.form.list(sessionID)?.length ?? 0) > 0) return "blocked:form"
  return data.status(sessionID)
}

// /list-agents — the focused session's agent family: itself, its parent, its
// siblings, and its children, each with status, agent, level, model, queued
// inbox count/priorities, and the session ID in the action menu. A root
// session (no parent) has no siblings by definition, so its other top-level
// project sessions are listed instead. Selecting a row opens a small action
// menu; successful changes return to the tree so the result is visible
// immediately.
function treeCommand(context: Context): KeymapCommand {
  return {
    id: "team.tree",
    title: "Show agent tree",
    description: "Parent, siblings, and children of the focused session with status, level, and actions",
    group: "Team",
    bind: false,
    palette: true,
    slash: { name: "list-agents", aliases: ["team"] },
    run: async () => {
      // Slash commands are typed in a session composer, so the focused route
      // is the session they belong to — except from the palette on home.
      const route = context.ui.router.current()
      if (route.type !== "session") {
        context.ui.toast.show({ message: "No session is open", variant: "warning" })
        return
      }
      const sessionID = route.sessionID
      const sessions = context.data.session

      const showTree = async (): Promise<SessionInfo | undefined> => {
        const self = sessions.get(sessionID)
        if (!self) {
          context.ui.toast.show({ message: "Session not found", variant: "warning" })
          return
        }
        // Tree order: self, parent, siblings, children. Deterministic order
        // within a group: oldest first.
        const byCreated = (a: SessionInfo, b: SessionInfo) => a.time.created - b.time.created
        // The store lists every project's sessions; scope the tree to the
        // focused session's project. Family rows are in it by construction;
        // the "other sessions" fallback must be filtered explicitly.
        const all = sessions.list().filter((s) => s.projectID === self.projectID)
        const siblings = self.parentID
          ? all.filter((s) => s.parentID === self.parentID && s.id !== self.id).sort(byCreated)
          : []
        const children = all.filter((s) => s.parentID === sessionID).sort(byCreated)
        const parent = self.parentID ? sessions.get(self.parentID) : undefined
        // A root session has no parent or siblings by definition; show the
        // project's other top-level sessions instead so the tree is not empty.
        // Most recently updated first — these are "what else is around", not a
        // family ordering.
        const others = self.parentID
          ? []
          : all
              .filter((s) => !s.parentID && s.id !== sessionID && s.time.archived == null)
              .sort((a, b) => b.time.updated - a.time.updated)

        const rows = [
          ...(self ? [{ session: self, category: "you" }] : []),
          ...(parent ? [{ session: parent, category: parent.parentID ? "up" : "top" }] : []),
          ...siblings.map((session) => ({ session, category: "peers" })),
          ...children.map((session) => ({ session, category: "down" })),
          ...others.map((session) => ({ session, category: "others" })),
        ]
        // Blocked-state data is event-synced, but refresh it for the handful of
        // sessions about to be shown; a stale "running" would hide a stuck ask.
        // Both sources sessionStatus() consults are refreshed.
        await Promise.all(
          rows.flatMap(({ session }) => [
            sessions.permission.sync(session.id).catch(() => {}),
            sessions.form.sync(session.id).catch(() => {}),
          ]),
        )

        if (rows.length === 0) {
          context.ui.toast.show({ message: "No sessions found", variant: "warning" })
          return
        }
        const pending = context.ui.dialog.select<string>({
          title: "Team tree — L0 top",
          placeholder: "L0 = top · higher = more subordinate",
          options: rows.map(({ session, category }) => {
            const pending = sessions.pending.list(session.id)
            const priorities = pendingPriorities(pending)
            const facts = [
              sessionStatus(context, session.id),
              levelLabel(levelOf(context, session)),
              session.agent,
              modelLabel(session),
              pending.length > 0 ? `inbox:${pending.length}${priorities.length ? ` (${priorities.join(", ")})` : ""}` : null,
            ].filter((fact) => fact != null)
            return {
              title: session.title || session.id,
              value: session.id,
              category,
              // Two lines per entry: the leading break drops the metadata
              // under the title instead of cramming everything on one line.
              description: `\n${facts.join(" · ")}`,
            }
          }),
        })
        // `set` targets the active dialog; applying it after the select starts
        // enlarges the tree when the host supports presentation overrides.
        try {
          context.ui.dialog.set({ size: "xlarge" })
        } catch {}
        const pick = await pending
        if (!pick) return
        const picked = sessions.get(pick)
        if (!picked) {
          context.ui.toast.show({ message: "Session not found", variant: "warning" })
          return
        }
        return picked
      }

      // Re-open the tree after mutations so level/model/inbox changes are
      // visible instead of looking like no-op actions.
      for (;;) {
        const picked = await showTree()
        if (!picked) return
        const changed = await pickAction(context, picked)
        if (!changed) return
      }
    },
  }
}

// Every team command, in registration order.
const COMMANDS: Array<(context: Context) => KeymapCommand> = [sessionIdCommand, initCommand, treeCommand]

export default Plugin.define({
  id: "team.cli",
  setup(context) {
    // Open a tab for persistent sessions spawned by the server-side team
    // plugin. Tabs are client-side UI state, so the spawn API cannot do
    // this; the TUI half observes the same `session.created` event and
    // recognizes this plugin's spawn provenance in session metadata.
    // Only roots get tabs (children belong to their parent's tab), and a
    // disabled tab strip simply ignores the request.
    const onSessionCreated = context.data.on("session.created", (event) => {
      if (event.data.parentID) return
      const spawned = event.data.metadata?.["team.spawn"] as
        | { creatorSessionID?: string }
        | undefined
      if (!spawned?.creatorSessionID) return
      context.ui.tabs.open(event.data.sessionID)
    })

    // Surface URGENT team messages in the focused session. Enqueued is the
    // durable admission, so this fires even if the target is busy and has
    // not read the message yet. Messages sent from this TUI carry from:
    // "human" and are skipped to avoid self-notification.
    const onUrgent = context.data.on("session.inbox.enqueued", (event) => {
      const item = event.data.item
      if (item.type !== "user" && item.type !== "synthetic") return
      const metadata = item.payload.metadata as Record<string, unknown> | undefined
      if (metadata?.priority !== "URGENT" || metadata.from === "human") return
      const route = context.ui.router.current()
      if (route.type !== "session" || route.sessionID !== event.data.sessionID) return
      const session = context.data.session.get(event.data.sessionID)
      const description = item.type === "synthetic" ? item.payload.description : undefined
      context.ui.toast.show({
        title: "URGENT team message",
        message: description || (session?.title ? `Message for ${session.title}` : "An agent sent an urgent message"),
        variant: "warning",
        duration: TOAST_MS,
      })
    })

    // Keymap layers are owned by a rendering component: registering one
    // directly in setup() throws "Keymap.Provider is missing". The `app` slot
    // mounts once at the app root and contributes nothing visible — it exists
    // only to give the layer a component owner (and dispose it on unload).
    const slot = context.ui.slot({
      append: "app",
      render: () => {
        context.keymap.layer(() => ({
          mode: "global",
          commands: COMMANDS.map((command) => command(context)),
        }))
        return null
      },
    })

    return () => {
      onSessionCreated()
      onUrgent()
      slot?.()
    }
  },
})
