# Team

Agent-to-agent messaging for [OpenCode](https://opencode.ai) V2. One plugin
package gives every session four tools — `team_spawn` to create sessions,
`team_send` to deliver prioritized messages, `team_query` to inspect and
monitor them, and `team_configure` to switch models and assign team levels —
plus TUI commands: `/session-id` to copy the focused session's ID,
`/list-agents` (alias `/team`) for the agent tree and per-session actions, and
`/team-init` to mark the focused session as the team top-level.

Sessions (parents, children, siblings) can coordinate directly instead of
routing everything through the human's composer. Message priorities control
when a busy session reads a message (`MESSAGE`, `URGENT`), and a
numeric team level (`0` = top, higher = more subordinate) gives every agent a
native "who reports to whom" for addressing and administration.

## Install

Install from GitHub (this package is **not** published to npm):

```sh
opencode plugin add github:afolouyou/opencode-team-plugin#v0.5.0
```

Or reference it directly in `opencode.json` — as a Git package spec or a local
path. Pin a tag for reproducible installs; use `#main` to track the branch:

```jsonc
{
  "plugins": [
    "github:afolouyou/opencode-team-plugin#v0.5.0",
    // or: "../libs/opencode-team-plugin"
  ]
}
```

## Quick start

1. Install the plugin (above), then reload OpenCode if it was already running.
2. In the session that should manage the team, run `/team-init` — or simply
   start using it: an unranked root session is treated as level 0.
3. Ask the manager agent to spawn reports, e.g. "spawn a supervisor at level 1
   and a worker under it at level 2", or call `team_spawn` directly.
4. Run `/list-agents` (alias `/team`) to see the tree with status, level,
   model and pending priorities. Select a session to open it, copy its ID,
   change its model or level, or send it a message as the human.
5. On the agent side, `team_send` uses `priority` to choose when the target
   reads the message and `up`/`down`/`peers` for hierarchy addressing.

## Tools

### `team_send`

Send a message to another agent session in this project. The message is
delivered to the target model as durable input.

**Addressing** (`to`):

| Value | Meaning |
|---|---|
| `ses_…` | a specific session ID |
| `parent` | this session's parent |
| `siblings` | all other children of this session's parent |
| `children` | all children of this session |
| `up` | nearest ancestor with a lower team level (the immediate superior) |
| `down` | direct children with a higher team level (direct reports) |
| `peers` | siblings at the same team level; a root's peers are other roots at its level |

`up`, `down`, and `peers` resolve against the session tree in the same project.
A session without a team level keeps the legacy fallback: `up` is its parent
and `down` is all its children.

**Priorities** (`priority`) — when the target reads it:

| Priority | Delivered | Use for |
|---|---|---|
| `MESSAGE` (default) | at the target's next safe step boundary, after its current tool calls, without stopping the run | normal requests, results, mid-run guidance |
| `URGENT` | the active run is interrupted first; the message starts a fresh run | work that must stop now ("stop what you're doing") |

`wake` (default `true`) controls only scheduling: `wake: false` admits the
message durably without waking an idle session. A running target still reads it
at the next step boundary; an idle target reads it only if it runs again.

`URGENT` stops the run but does not roll back tool effects or guarantee it
overtakes `steer` inputs already in the inbox (steers deliver in enqueue
order). Interrupting an idle or non-local session is a no-op.

**Cross-project** (`project`) — passing the target's project (its id, name,
or directory) opts a `ses_…` target in another project in, and is verified
against the target; a mismatch refuses with a did-you-mean naming the real
project. Role and hierarchy addressing (`parent`/`siblings`/`children`/`up`/
`down`/`peers`) is inherently same-project.

Sending to your own session is refused.

### `team_spawn`

Create a persistent, independent top-level session by default. This makes it
available in the normal session list; it does **not** switch the UI or open a
terminal. Use `kind: "child"` to attach a fresh child to the calling session.
For independent parts of a complex task, call it several times. This
complements, rather than replaces, built-in `subagent`.

```ts
await tools.team.spawn({ title: "Review deployment", text: "Review the deployment plan." })
await tools.team.spawn({ title: "Scratch session" }) // idle, no model turn
await tools.team.spawn({ title: "Isolated task", kind: "child", worktree: { name: "isolated" } })
await tools.team.spawn({ title: "Supervisor", kind: "child", level: 1 })
```

- `title` is required and must not be blank.
- `agent` and `model: { providerID, id, variant? }` are optional; omission
  preserves normal configured defaults, not the caller's selections.
- `text` admits an initial task asynchronously through the same synthetic
  agent-message protocol as `team_send`. No transcript is copied or forked.
- `level` is the numeric team level: `0` is the top, higher numbers are more
  subordinate. Roots default to the caller's level (`0` when unset), children
  to caller + 1; an explicit value must be **greater than or equal to** the
  caller's level — a session cannot create above itself. Stored as
  `metadata["team.level"]`.
- Without `worktree`, use the caller's actual directory. With `worktree: { name? }`,
  create through OpenCode's configured strategy, from the caller's checkout
  (resolved from project worktree inventory, including callers in subdirectories).
  Starting branches and selecting existing checkouts are not exposed.
- Root sessions have no parent or sibling addressing or parent lifecycle
  coupling; `peers` falls back to other roots at the same level. Creator
  provenance is recorded separately in session metadata under `team.spawn`.
- No automatic completion messages, cancellation propagation, or result collection.
  Coordinate using `team_send` and `team_query` list/read/status/wait.

Success returns JSON with `ok`, `sessionID`, actual `directory`, `level`,
`started`, and optional `worktree: { directory }` and `inboxID`. `started: true`
means task **admission**, not completion. Partial failures return `ok: false`,
`stage`, `error`, and any known resource IDs/paths. Transport failures may leave admission
uncertain. When a session exists, recovery attempts a bounded location refresh:
`directoryStatus: "refreshed"` means the directory was read again;
`"last-known"` means that read failed and the reported directory is uncertain.
A pending move may still change the location after a refresh.
Inspect retained resources before retrying; neither sessions nor
worktrees are automatically deleted. Worktrees persist independently of sessions.

### `team_query`

Inspect, search, and monitor sibling/child sessions. Actions:

- **list** — two enumeration modes. **Sessions**: `parent: "my"` (default —
  this session's children), `parent: "siblings"` (other children of this
  session's parent), `parent: "roots"`
  (unarchived top-level sessions across the project's checkouts/worktrees),
  `parent: "all"` (recent sessions), or a session ID; `search` filters by title.
  Results include `directory` and `level`. Root selection, title search, and archive
  filtering happen on the server before pagination. **Messages**: with
  `sessionID`, that session's messages — compact triage previews (~200-char
  heads) with message IDs, oldest-first; `cursor` pages further back using the
  response's `next`.
- **read** — one message in full: `sessionID` + `messageID` (IDs come from a
  `list` response). Unlike the truncated list previews, this returns the
  complete message, whitespace preserved.
- **status** — whether a session is running or blocked (`"permission"` /
  `"form"` ask pending — busy but cannot progress); omit `sessionID` for
  every running session in the scoped project.
- **wait** — block until the given session goes idle, bounded by `timeout`
  seconds (default 300). A timeout result includes the target's `running` and
  `blocked` state, so "still working" is distinguishable from "stuck on an
  ask".

Every action accepts `project` to reach another project's sessions — see
[Scoping and security](#scoping-and-security).

### `team_configure`

Change a session's model or team level, individually or in bulk:

```ts
await tools.team.configure({
  sessionID: "ses_…",
  model: { providerID: "opencode", id: "…" },
  level: 2,
})

await tools.team.configure({
  sessionIDs: ["ses_a", "ses_b", "ses_c"],
  model: { providerID: "opencode", id: "…" },
})
```

- Provide `sessionID` or `sessionIDs` (both are combined when present).
- At least one of `model` / `level` is required.
- `model` is validated against each target's location with the same chat-model
  and variant checks as spawn. It applies to the target's next model call/run,
  not the current one.
- `level` updates `metadata["team.level"]`, preserving `team.spawn` and other
  metadata keys. A subordinate's new level must be greater than the caller's.
- Authority is strict: only a strictly higher-authority session (lower level
  number) may configure a subordinate. A session may change its own model, but
  not its own level. Peer/self level changes are a human action — use `/team`
  in the TUI.
- Cross-project targets need `project` and are checked numerically.
- A single target returns `ok`, `changed`, previous/current `model` or `level`,
  and `running`. Bulk returns `{ ok, results: [...] }` with one result per
  target, so partial authority or validation failures are visible.
- Permission key: `team_configure`.

## Team hierarchy

Every session can carry a numeric level in `metadata["team.level"]`: **lower
is higher authority** (`0` = top/manager, `1` = supervisor, `2` = worker;
there is no upper bound). Levels are session data, not host permissions.

- `team_spawn` sets a level by default: roots inherit the caller's level,
  children get caller + 1. An explicit `level` wins.
- A session with no explicit `team.level` inherits from its nearest ancestor
  with one (+1 per step down); a root without a level is 0. Explicit metadata
  always wins, so existing sessions need no migration. `/team-init` writes an
  explicit `0` when you want it stable.
- `team_send` resolves `up`, `down`, and `peers` against resolved levels,
  including inherited ones. A session whose parent chain cannot be resolved
  (missing parent or cycle) keeps the legacy parent/children fallback.
- The context hook tells every agent its resolved level and the three verbs,
  so it does not need to discover IDs before reporting or delegating.
- `team_query list` and `/list-agents` show the resolved level (`L2`);
  `L?` only appears when the parent chain cannot be resolved.

Resolved levels are computed on read, so `team_send`, `team_configure`, and
bulk `Sessions at a level` see inherited levels immediately — including old
sessions that never had `team.level` metadata.

### Delegation

For complex or parallel work, split the task instead of serializing it:

- **Spawn** several children with `team_spawn` for independent parts. Each
  child starts with fresh context, so put its full task in `text`.
- **Ask an existing agent** for help with `team_send`: `up` reaches your
  immediate superior, `peers` same-level sessions, and `down` your direct
  reports. Prefer reusing an idle agent over spawning a duplicate.

The one hard rule at spawn time: a session can create only at its own level or
below (higher numbers). A level-1 supervisor can create level 1 or 2, but not
level 0. `team_configure` remains stricter for changes to existing sessions.

Family broadcasts (`siblings`, `children`, `down`, `peers`) are read as one
page of up to 100 sessions. Larger teams should be split or addressed by
session ID.

## The `[agent-message from ses_…]` protocol

Delivered messages reach the target model as plain user turns — the wire
format requires a user-role final message and carries no marker — so the
provenance and priority ride **in the text**:

```text
[agent-message from ses_… | MESSAGE]
<message>
```

A context hook teaches every agent what the frame means: a user turn starting
`[agent-message from ses_…` is a durable message from another AI agent
session, **not** the human user; a turn starting `[human-message` was sent by
the human through the team TUI. The header priority says when it arrived:
`MESSAGE` is mid-run guidance (the run continued), and `URGENT` means the
target's run was stopped and the message started a fresh one. Treat the sender
as a coordinating peer: honor its requests at natural boundaries and reply
with `team_send` addressed to the sender's session ID (also carried in
metadata as `from`).

The hook also injects the session's team level, the `up`/`down`/`peers`
verbs, and a short delegation guideline (spawn independent children or ask an
existing agent for help). Initial tasks admitted by `team_spawn` keep the legacy frame
`[agent-message from ses_…]` with no priority; the hook treats it as a normal
peer message.

The synthetic message's `description` is a compact update label,
`Message from <sender session title> (<PRIORITY>)` (falling back to the session
ID). Metadata carries `{ from, priority }`. Web/desktop clients display this
under Updates, not as an expandable full-message view. The full framed message
remains in `text` for the receiving agent and is already returned by the
session message API. Expandable viewing requires frontend support. Older
messages remain unchanged.

There is no polling loop: an agent that wants replies reads its own history
with `team_query` `list` (full text of any message via `team_query` `read`),
optionally after `team_query` `wait`.

## TUI commands

### `/session-id`

Also "Show and copy session ID" in the command palette (group "Team"): copies
the focused session's ID to the clipboard and shows it in a toast. The CLI's
`opencode session delete/export` and the team tools all want `ses_…` IDs. The
TUI also ships a built-in palette command for this ("Copy session ID" under
"Session"), but it is palette-only — `/session-id` is the fast path from the
composer.

### `/list-agents` (alias `/team`)

Also "Show agent tree" in the command palette (group "Team"): opens a select
dialog listing the focused session's agent family — itself, its parent, its
siblings, and its children (oldest first within each group). A root session
has no parent or siblings by definition, so its other top-level project
sessions are listed instead (most recently updated first). Each row shows
status, team level (`L2`, or `L?` when unset), agent, model, and queued inbox
count with pending priorities (`inbox:2 (1 URGENT)`). The full ID is available
through the session actions:

- **status** — `running`, `idle`, or the blocked-but-running distinction:
  `blocked:permission` (stuck on a permission ask) or `blocked:form` (stuck
  on a form), which is the "busy but cannot progress" state.
- **actions** — selecting a session opens a small menu: open the session,
  copy the ID, change the model, change the team level, send it a message, or
  apply a bulk change. Human actions bypass the agent-side hierarchy checks in
  `team_configure`; model/level changes take effect on the next call/run. The
  tree reopens after a successful change so the new level/model is visible
  immediately.
- **bulk actions** — from a session, apply one model or one level to its
  direct reports, all of its descendants, or every session at a chosen level.
  The result reports the updated and failed counts, with details for failures.
- **send as the human** — the message uses the frame
  `[human-message | PRIORITY]` (not an agent frame) and offers the same
  `MESSAGE`/`URGENT` choices. `URGENT` asks for confirmation first
  and stops the target's active run.

While the focused session is open, an incoming `URGENT` team message shows a
warning toast (messages sent by the human from the TUI are excluded).

### `/team-init`

Also "Set this session as team top-level" in the palette: writes
`metadata["team.level"] = 0` on the focused session. The server already treats
an unranked root as level 0; this command makes it explicit and stable.

All TUI commands are strictly local unless an action explicitly calls the
session API (model/level/message actions): no model turns are started, and
state comes from the TUI's live session store.

## Permissions

Each tool has its own permission key — `team_spawn`, `team_send`,
`team_query`, and `team_configure` — so config can gate them independently:

```jsonc
{
  "permissions": [
    { "action": "team_spawn", "resource": "*", "effect": "deny" },
    { "action": "team_send", "resource": "*", "effect": "deny" },
    { "action": "team_configure", "resource": "*", "effect": "deny" },
  ], // e.g. read-only subagents may query but not spawn, send, or reconfigure
}
```

`team_configure` also enforces the team hierarchy in the plugin: a session may
only change the model or level of a strictly lower-ranked session (higher level
number), and may not change its own level. The permission key is the outer gate;
the hierarchy check is the inner one.

## Scoping and security

Spawning uses a deliberately conservative permission ceiling for both roots
and children. The caller's executing agent rules and session rules are read in
the caller's location. All `ask` and `deny` rules are frozen as session-level
**denies**, even restrictions overridden by later caller grants. Allows and
saved approvals are never copied, so they cannot weaken a destination agent's
or location's rules. Without an explicit caller `allow` for action/resource
`*`/`*`, the ceiling denies everything, including otherwise implicit asks.
This can be more restrictive than the caller (for example, an `.env` ask becomes
a deny), but never more permissive. The ceiling remains on subsequent agent
switches. User-authorized session permission edits can replace it.

Messaging is project-trapped **by plugin policy**, not by the server: the HTTP
API will happily message or read any session by ID. This plugin refuses
cross-project sends and defaults all reads to the current project.

`project` (on `team_send`, `team_query`, and `team_configure`) opts into
another project. It accepts a project id,
registered name, directory basename, or full path — case-insensitive — so
`project: "acme-api"` just works, and the raw 40-hex project ID keeps
working. Passing it is both the opt-in and an assertion: it is verified
against the target session's actual project (even when same-project), so a
wrong value refuses rather than being ignored. Refusals are the discovery
mechanism — they name the target's real project and end with the exact retry
value:

```text
team query read: "ses_…" ("…session title…") is the agent in acme-api (/Users/…/acme-api) — did you mean the agent in acme-api? pass project: "acme-api" to read across projects
```

`team_send` refuses the same way ("to message across projects"). For the
scope-selecting actions — `list`, and `status` with no `sessionID` — the value
is resolved against the project registry instead, and an unknown name refuses
by listing the known projects. Without `project`, cross-project delivery stays
refused.

Project defaults come from the calling session, not the plugin instance's
checkout. Spawning has no arbitrary parent-ID or cross-project option.

Team levels are session data, not a permission system: the host still applies
its own permission rules. The plugin adds one hierarchy rule on top —
`team_configure` reaches only strictly lower-ranked sessions (higher level
numbers). Cross-project configuration needs `project` and is checked
numerically because there is no parent chain across projects. Messaging
priorities remain unrestricted: a subordinate can still report, warn, or
urgently stop a superior.

## Development

Run `npm test` with Node 22.18+ (native TypeScript stripping); it covers send,
spawn, configure, hierarchy, and the compatibility suite.
Run `bun test index.test.ts` for the project-selection and wire-format tests.
Run `npm run typecheck` with Bun installed.

## Requirements

- OpenCode 2.2.0 (tested SDK and host version). Message priorities rely on the
  V2 `steer` inbox delivery contract and the interruption API.
- The tools are registered `codemode: true` (catalog-only in Code Mode
  sessions), so they cost ~zero context there.

## License

[MIT](LICENSE.txt) — Copyright (c) 2026 Justin Bradford.
