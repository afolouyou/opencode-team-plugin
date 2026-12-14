import { test, mock } from "node:test"
import assert from "node:assert/strict"
import plugin from "./index.ts"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"

const registry = [
  { id: "project", canonical: "/project" },
  { id: "other", canonical: "/other", name: "other" },
]
const models = [{ providerID: "provider", id: "model", variants: [{ id: "variant" }] }]
const active: Record<string, unknown> = { ses_worker: {} }

const client = {
  project: { list: async () => registry },
  model: { list: async () => ({ data: models }) },
  session: {
    active: async () => active,
    list: async () => {
      throw new Error("Use ctx.session.list")
    },
  },
  permission: { request: { list: async () => ({ data: [] }) } },
  form: { list: async () => ({ data: [] }) },
}

mock.method(Service, "discover", async () => ({ url: "http://localhost:1" }) as any)
mock.method(Service, "headers", () => ({}))
mock.getter(OpenCode, "make", () => () => client as any)

const at = { created: 0, updated: 0 }
const projectSession = (id: string, parentID: string | undefined, level: number, extra: Record<string, unknown> = {}) => {
  const { metadata, ...rest } = extra
  return {
    id,
    parentID,
    title: id,
    projectID: "project",
    location: { directory: "/project" },
    time: at,
    ...rest,
    metadata: { "team.level": level, ...(metadata as Record<string, unknown> | undefined) },
  }
}

function sessions() {
  return {
    ses_mgr: projectSession("ses_mgr", undefined, 0),
    ses_sup: projectSession("ses_sup", "ses_mgr", 1),
    ses_worker: projectSession("ses_worker", "ses_sup", 2, {
      metadata: { "team.spawn": { creatorSessionID: "ses_sup", kind: "child" } },
    }),
    ses_worker2: projectSession("ses_worker2", "ses_sup", 2),
    ses_remote: {
      id: "ses_remote",
      title: "remote",
      projectID: "other",
      location: { directory: "/other" },
      time: at,
      metadata: { "team.level": 2 },
    },
  }
}

async function fixture(all: Record<string, any>) {
  const calls = { switchModel: [] as any[], update: [] as any[] }
  const tools: any[] = []
  const hooks: Array<(event: any) => Promise<void> | void> = []
  await plugin.setup({
    location: { project: { id: "plugin-project" } },
    tool: { transform: async (register: any) => register({ namespace() {}, add(tool: any) { tools.push(tool) } }) },
    session: {
      hook: async (_name: string, callback: (event: any) => Promise<void> | void) => {
        hooks.push(callback)
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        const found = all[sessionID]
        if (!found) throw new Error(`no such session: ${sessionID}`)
        return found
      },
      list: async ({ parentID }: { parentID?: string | null }) => ({
        data: Object.values(all).filter((item: any) => (item.parentID ?? null) === (parentID ?? null)),
      }),
      switchModel: async (input: any) => {
        calls.switchModel.push(input)
      },
      update: async (input: any) => {
        calls.update.push(input)
      },
    },
  } as any)
  return { configure: tools.find((tool) => tool.name === "configure"), calls, hooks }
}

test("a superior can switch a subordinate's model and level", async () => {
  const all = sessions()
  const { configure, calls } = await fixture(all)
  const model = { providerID: "provider", id: "model", variant: "variant" }
  const out = JSON.parse(
    (await configure.execute({ sessionID: "ses_worker", model, level: 3 }, { sessionID: "ses_sup" })).content,
  )
  assert.equal(out.ok, true)
  assert.deepEqual(calls.switchModel, [{ sessionID: "ses_worker", model }])
  assert.deepEqual(calls.update, [
    { sessionID: "ses_worker", metadata: { "team.spawn": { creatorSessionID: "ses_sup", kind: "child" }, "team.level": 3 } },
  ])
  assert.deepEqual(out.changed, ["model", "level"])
  assert.equal(out.model.previous, null)
  assert.deepEqual(out.model.current, model)
  assert.deepEqual(out.level, { previous: 2, current: 3 })
  assert.equal(out.running, true)
})

test("a worker cannot configure its supervisor", async () => {
  const all = sessions()
  const { configure, calls } = await fixture(all)
  await assert.rejects(
    configure.execute(
      { sessionID: "ses_sup", model: { providerID: "provider", id: "model" } },
      { sessionID: "ses_worker" },
    ),
    /not below your level/,
  )
  assert.deepEqual(calls.switchModel, [])
  assert.deepEqual(calls.update, [])
})

test("self model is allowed, self level is denied", async () => {
  const all = sessions()
  const { configure, calls } = await fixture(all)
  const out = JSON.parse(
    (await configure.execute(
      { sessionID: "ses_worker", model: { providerID: "provider", id: "model" } },
      { sessionID: "ses_worker" },
    )).content,
  )
  assert.equal(out.ok, true)
  assert.deepEqual(calls.switchModel, [{ sessionID: "ses_worker", model: { providerID: "provider", id: "model" } }])
  await assert.rejects(
    configure.execute({ sessionID: "ses_worker", level: 1 }, { sessionID: "ses_worker" }),
    /your own team level/,
  )
})

test("invalid models fail without changing anything", async () => {
  const all = sessions()
  const { configure, calls } = await fixture(all)
  const out = JSON.parse(
    (await configure.execute(
      { sessionID: "ses_worker", model: { providerID: "provider", id: "nope" } },
      { sessionID: "ses_sup" },
    )).content,
  )
  assert.equal(out.ok, false)
  assert.match(out.error, /unknown model/)
  assert.deepEqual(out.changed, [])
  assert.deepEqual(calls.switchModel, [])
})

test("cross-project configuration requires the project opt-in and a lower-level target", async () => {
  const all = sessions()
  const { configure, calls } = await fixture(all)
  await assert.rejects(
    configure.execute(
      { sessionID: "ses_remote", model: { providerID: "provider", id: "model" } },
      { sessionID: "ses_mgr" },
    ),
    /pass project: "other"/,
  )
  const out = JSON.parse(
    (await configure.execute(
      { sessionID: "ses_remote", project: "other", model: { providerID: "provider", id: "model" } },
      { sessionID: "ses_mgr" },
    )).content,
  )
  assert.equal(out.ok, true)
  assert.deepEqual(calls.switchModel, [{ sessionID: "ses_remote", model: { providerID: "provider", id: "model" } }])
})

test("bulk sessionIDs applies the same change to every target", async () => {
  const all = sessions()
  const { configure, calls } = await fixture(all)
  const model = { providerID: "provider", id: "model" }
  const out = JSON.parse(
    (await configure.execute(
      { sessionIDs: ["ses_worker", "ses_worker2"], model, level: 3 },
      { sessionID: "ses_sup" },
    )).content,
  )
  assert.equal(out.ok, true)
  assert.equal(out.results.length, 2)
  assert.deepEqual(out.results.map((result: any) => result.sessionID).sort(), ["ses_worker", "ses_worker2"])
  assert.equal(calls.switchModel.length, 2)
  assert.equal(calls.update.length, 2)
})

test("bulk sessionIDs reports partial authority failures", async () => {
  const all = sessions()
  const { configure, calls } = await fixture(all)
  const out = JSON.parse(
    (await configure.execute(
      { sessionIDs: ["ses_worker", "ses_mgr"], model: { providerID: "provider", id: "model" } },
      { sessionID: "ses_sup" },
    )).content,
  )
  assert.equal(out.ok, false)
  const worker = out.results.find((result: any) => result.sessionID === "ses_worker")
  const manager = out.results.find((result: any) => result.sessionID === "ses_mgr")
  assert.equal(worker.ok, true)
  assert.equal(manager.ok, false)
  assert.match(manager.error, /not below your level/)
  assert.equal(calls.switchModel.length, 1)
})

test("configure registration exposes its own permission and level schema", async () => {
  const { configure } = await fixture(sessions())
  assert.deepEqual(configure.options, { namespace: "team", permission: "team_configure", codemode: true })
  assert.equal(configure.input.properties.level.minimum, 0)
  assert.deepEqual(configure.input.properties.model.required, ["providerID", "id"])
  assert.deepEqual(configure.input.required, [])
  assert.equal(configure.input.properties.sessionIDs.type, "array")
})

test("the context hook injects the priority contract and the caller's level", async () => {
  const { hooks } = await fixture(sessions())
  const event: { sessionID: string; system: Array<{ text: string }> } = { sessionID: "ses_worker", system: [] }
  await hooks[0](event)
  const text = event.system[0]!.text
  assert.match(text, /MESSAGE = mid-run guidance/)
  assert.match(text, /URGENT = your run was stopped/)
  assert.match(text, /\[human-message/)
  assert.match(text, /Your team level is 2/)
  assert.match(text, /team_send to "up"/)
  assert.match(text, /Delegation:/)
  assert.match(text, /spawn several children/)
  assert.match(text, /only at your level or below/)
})
