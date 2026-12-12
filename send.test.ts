import { test } from "node:test"
import assert from "node:assert/strict"
import type { SessionSyntheticInput } from "@opencode/client"
import plugin from "./index.ts"
import { agentMessage } from "./agent-message.ts"

const session = (id: string, title: string, parentID?: string, level?: number) => ({
  id,
  title,
  parentID,
  projectID: "project",
  metadata: level === undefined ? undefined : { "team.level": level },
  location: { directory: "/project" },
  time: { created: 0, updated: 0 },
})

const SESSIONS: Record<string, ReturnType<typeof session>> = {
  ses_caller: session("ses_caller", "Caller", "ses_sup", 2),
  ses_sup: session("ses_sup", "Supervisor", "ses_mgr", 1),
  ses_mgr: session("ses_mgr", "Manager", undefined, 0),
  ses_peer: session("ses_peer", "Peer", "ses_sup", 2),
  ses_worker: session("ses_worker", "Worker", "ses_caller", 3),
  ses_target: session("ses_target", "Target", undefined, 2),
}

async function fixture() {
  const tools: any[] = []
  const messages: SessionSyntheticInput[] = []
  const interrupts: unknown[] = []
  const events: string[] = []
  await plugin.setup({
    location: { project: { id: "project" } },
    tool: { transform: async (register: any) => register({ namespace() {}, add(tool: any) { tools.push(tool) } }) },
    session: {
      hook: async () => {},
      get: async ({ sessionID }: { sessionID: string }) => {
        const found = SESSIONS[sessionID]
        if (!found) throw new Error(`no such session: ${sessionID}`)
        return found
      },
      list: async ({ parentID }: { parentID?: string | null }) =>
        ({ data: Object.values(SESSIONS).filter((item) => (item.parentID ?? null) === (parentID ?? null)) }),
      synthetic: async (input: SessionSyntheticInput) => {
        messages.push(input)
        events.push(`synthetic:${input.delivery}:${input.resume}`)
      },
      interrupt: async (input: unknown) => {
        interrupts.push(input)
        events.push("interrupt")
      },
    },
  } as any)
  const send = tools.find((tool) => tool.name === "send")
  const self = { sessionID: "ses_caller" }
  return { send, self, messages, interrupts, events }
}

test("shared agent payload preserves the legacy frame and adds priorities", () => {
  assert.deepEqual(agentMessage({ id: "ses_sender", title: "  Human readable title  " }, "First line\n\nLast line"), {
    text: "[agent-message from ses_sender]\nFirst line\n\nLast line",
    description: "Message from Human readable title",
    metadata: { from: "ses_sender" },
  })
  assert.deepEqual(agentMessage({ id: "ses_sender", title: "Human readable title" }, "Body", "WARNING"), {
    text: "[agent-message from ses_sender | WARNING]\nBody",
    description: "Message from Human readable title (WARNING)",
    metadata: { from: "ses_sender", priority: "WARNING" },
  })
  for (const title of [undefined, "", "  "]) {
    assert.equal(agentMessage({ id: "ses_sender", title }, "", "URGENT").description, "Message from ses_sender (URGENT)")
  }
})

test("priorities map to queue/steer, wake, and interrupt order", async () => {
  const { send, self, messages, interrupts, events } = await fixture()

  await send.execute({ to: "ses_target", text: "queued" }, self)
  assert.deepEqual(messages.at(-1), {
    sessionID: "ses_target",
    text: "[agent-message from ses_caller | MESSAGE]\nqueued",
    description: "Message from Caller (MESSAGE)",
    delivery: "queue",
    resume: true,
    metadata: { from: "ses_caller", priority: "MESSAGE" },
  })
  assert.deepEqual(events, ["synthetic:queue:true"])

  events.length = 0
  await send.execute({ to: "ses_target", text: "steer", priority: "WARNING" }, self)
  assert.deepEqual(events, ["synthetic:steer:true"])
  assert.deepEqual(interrupts, [])

  events.length = 0
  await send.execute({ to: "ses_target", text: "stop", priority: "URGENT" }, self)
  assert.deepEqual(events, ["interrupt", "synthetic:steer:true"])
  assert.deepEqual(interrupts, [{ sessionID: "ses_target", resume: false }])
})

test("wake false parks the message without scheduling a run", async () => {
  const { send, self, messages } = await fixture()
  const out = await send.execute({ to: "ses_target", text: "later", wake: false }, self)
  assert.equal(messages.at(-1)!.delivery, "queue")
  assert.equal(messages.at(-1)!.resume, false)
  assert.equal(out.content, "parked (MESSAGE) to: Target")
})

test("hierarchy verbs resolve up, down, and peers", async () => {
  const { send, self, messages } = await fixture()
  await send.execute({ to: "up", text: "report" }, self)
  assert.equal(messages.at(-1)!.sessionID, "ses_sup")
  await send.execute({ to: "down", text: "delegate" }, self)
  assert.equal(messages.at(-1)!.sessionID, "ses_worker")
  await send.execute({ to: "peers", text: "coordinate" }, self)
  assert.equal(messages.at(-1)!.sessionID, "ses_peer")
})

test("up refuses at the top of the hierarchy", async () => {
  const { send } = await fixture()
  await assert.rejects(
    send.execute({ to: "up", text: "report" }, { sessionID: "ses_mgr" }),
    /no superior/,
  )
})

test("unknown non-session targets refuse with the verb list", async () => {
  const { send, self } = await fixture()
  await assert.rejects(
    send.execute({ to: "manager", text: "hello" }, self),
    /unknown target "manager".*use "up", "down", "peers"/,
  )
})

test("a failed target preserves its original error", async () => {
  const { send, self } = await fixture()
  await assert.rejects(
    send.execute({ to: "ses_missing", text: "nowhere" }, self),
    /no such session: ses_missing/,
  )
})
