import { test } from "node:test"
import assert from "node:assert/strict"
import type { SessionInfo } from "@opencode/client"
import {
  directReports,
  effectiveLevel,
  levelAssignmentError,
  mayConfigure,
  nearestSuperior,
  peers,
  resolveLevel,
  sessionLevel,
} from "./hierarchy.ts"

const session = (id: string, parentID?: string, level?: number) =>
  ({
    id,
    parentID,
    projectID: "project",
    title: id,
    location: { directory: "/project" },
    time: { created: 0, updated: 0 },
    metadata: level === undefined ? undefined : { "team.level": level },
  }) as unknown as SessionInfo

const sessions: Record<string, SessionInfo> = {
  mgr: session("mgr", undefined, 0),
  mgr2: session("mgr2", undefined, 0),
  rootExplicit2: session("rootExplicit2", undefined, 2),
  sup: session("sup", "mgr", 1),
  sup2: session("sup2", "mgr", 1),
  sideways: session("sideways", "mgr", 0),
  overrideChild: session("overrideChild", "mgr", 5),
  worker: session("worker", "sup", 2),
  worker2: session("worker2", "sup", 2),
  inheritedFromExplicit: session("inheritedFromExplicit", "sup"),
  deep: session("deep", "worker", 3),
  legacyRoot: session("legacyRoot"),
  legacyChild: session("legacyChild", "legacyRoot"),
  legacySibling: session("legacySibling", "legacyRoot"),
  legacyGrandchild: session("legacyGrandchild", "legacyChild"),
  orphan: session("orphan", "missing"),
  cycleA: session("cycleA", "cycleB"),
  cycleB: session("cycleB", "cycleA"),
  selfCycle: session("selfCycle", "selfCycle"),
}

const reader = {
  get: async ({ sessionID }: { sessionID: string }) => {
    const found = sessions[sessionID]
    if (!found) throw new Error(`no such session: ${sessionID}`)
    return found
  },
  list: async ({ parentID }: { parentID?: string | null }) => ({
    data: Object.values(sessions).filter((item) => (item.parentID ?? null) === (parentID ?? null)),
    cursor: {},
  }),
}

const lookup = (id: string) => sessions[id]

test("sessionLevel accepts non-negative integers and ignores anything else", () => {
  assert.equal(sessionLevel(session("x", undefined, 0)), 0)
  assert.equal(sessionLevel(session("x", undefined, 3)), 3)
  assert.equal(sessionLevel(session("x")), undefined)
  assert.equal(sessionLevel({ metadata: { "team.level": "2" } }), undefined)
  assert.equal(sessionLevel({ metadata: { "team.level": -1 } }), undefined)
  assert.equal(sessionLevel({ metadata: { "team.level": 1.5 } }), undefined)
})

test("effectiveLevel resolves inherited levels synchronously with a lookup", () => {
  assert.equal(effectiveLevel(session("x")), 0)
  assert.equal(effectiveLevel(session("x", "parent")), undefined)
  assert.equal(effectiveLevel(session("x", undefined, 2)), 2)
  assert.equal(effectiveLevel(session("x", "parent", 2)), 2)
  assert.equal(effectiveLevel(sessions.legacyRoot, lookup), 0)
  assert.equal(effectiveLevel(sessions.legacyChild, lookup), 1)
  assert.equal(effectiveLevel(sessions.legacyGrandchild, lookup), 2)
  assert.equal(effectiveLevel(sessions.inheritedFromExplicit, lookup), 2)
  assert.equal(effectiveLevel(sessions.overrideChild, lookup), 5)
  assert.equal(effectiveLevel(sessions.orphan, lookup), undefined)
  assert.equal(effectiveLevel(sessions.cycleA, lookup), undefined)
  assert.equal(effectiveLevel(sessions.selfCycle, lookup), undefined)
})

test("resolveLevel inherits from the nearest explicit ancestor or root depth", async () => {
  assert.equal(await resolveLevel(reader, sessions.worker), 2)
  assert.equal(await resolveLevel(reader, sessions.legacyRoot), 0)
  assert.equal(await resolveLevel(reader, sessions.legacyChild), 1)
  assert.equal(await resolveLevel(reader, sessions.legacyGrandchild), 2)
  assert.equal(await resolveLevel(reader, sessions.inheritedFromExplicit), 2)
  assert.equal(await resolveLevel(reader, sessions.overrideChild), 5)
  assert.equal(await resolveLevel(reader, sessions.orphan), undefined)
  assert.equal(await resolveLevel(reader, sessions.cycleA), undefined)
  assert.equal(await resolveLevel(reader, sessions.selfCycle), undefined)
})

test("resolveLevel reuses cached parent levels across siblings", async () => {
  let gets = 0
  const counted = {
    get: async (input: { sessionID: string }) => {
      gets++
      return reader.get(input)
    },
    list: reader.list,
  }
  const cache = new Map<string, number | undefined>()
  assert.equal(await resolveLevel(counted, sessions.legacyChild, cache), 1)
  const afterFirst = gets
  assert.equal(await resolveLevel(counted, sessions.legacySibling, cache), 1)
  assert.equal(gets, afterFirst)
})

test("up is the nearest ancestor with a lower level", async () => {
  assert.equal((await nearestSuperior(reader, sessions.worker))?.id, "sup")
  assert.equal((await nearestSuperior(reader, sessions.sup))?.id, "mgr")
  assert.equal((await nearestSuperior(reader, sessions.inheritedFromExplicit))?.id, "sup")
  assert.equal((await nearestSuperior(reader, sessions.overrideChild))?.id, "mgr")
  assert.equal((await nearestSuperior(reader, sessions.legacyChild))?.id, "legacyRoot")
  assert.equal(await nearestSuperior(reader, sessions.mgr), undefined)
  assert.equal(await nearestSuperior(reader, sessions.orphan), undefined)
})

test("down is direct reports, including inherited children", async () => {
  const reports = await directReports(reader, sessions.sup)
  assert.deepEqual(reports.map((item) => item.id).sort(), ["inheritedFromExplicit", "worker", "worker2"])
  const managerReports = await directReports(reader, sessions.mgr)
  assert.deepEqual(managerReports.map((item) => item.id).sort(), ["overrideChild", "sup", "sup2"])
  assert.deepEqual((await directReports(reader, sessions.legacyRoot)).map((item) => item.id).sort(), [
    "legacyChild",
    "legacySibling",
  ])
  assert.deepEqual((await directReports(reader, sessions.legacyChild)).map((item) => item.id), ["legacyGrandchild"])
})

test("peers are same-level siblings, or same-level roots for a root", async () => {
  assert.deepEqual((await peers(reader, sessions.worker)).map((item) => item.id).sort(), [
    "inheritedFromExplicit",
    "worker2",
  ])
  assert.deepEqual((await peers(reader, sessions.mgr)).map((item) => item.id).sort(), ["legacyRoot", "mgr2"])
  assert.deepEqual((await peers(reader, sessions.sup)).map((item) => item.id), ["sup2"])
  assert.deepEqual((await peers(reader, sessions.legacyChild)).map((item) => item.id), ["legacySibling"])
})

test("authority flows strictly downward using resolved levels", async () => {
  assert.equal((await mayConfigure(reader, sessions.worker, sessions.sup)).allowed, false)
  assert.equal((await mayConfigure(reader, sessions.worker, sessions.worker2)).allowed, false)
  assert.equal((await mayConfigure(reader, sessions.sup, sessions.worker)).allowed, true)
  assert.equal((await mayConfigure(reader, sessions.mgr, sessions.sup)).allowed, true)
  assert.equal((await mayConfigure(reader, sessions.mgr, sessions.mgr2)).allowed, false)
  assert.equal((await mayConfigure(reader, sessions.mgr, sessions.sideways)).allowed, false)
  assert.equal((await mayConfigure(reader, sessions.worker, sessions.worker)).allowed, true)
})

test("inherited levels carry authority", async () => {
  assert.equal((await mayConfigure(reader, sessions.inheritedFromExplicit, sessions.deep)).allowed, true)
  assert.equal((await mayConfigure(reader, sessions.inheritedFromExplicit, sessions.worker)).allowed, false)
  assert.equal((await mayConfigure(reader, sessions.legacyChild, sessions.worker)).allowed, true)
  assert.equal((await mayConfigure(reader, sessions.legacyRoot, sessions.worker)).allowed, true)
  assert.equal((await mayConfigure(reader, sessions.legacyRoot, sessions.legacyChild)).allowed, true)
})

test("unresolved sessions cannot administer and are not adopted across a broken chain", async () => {
  assert.equal((await mayConfigure(reader, sessions.orphan, sessions.worker)).allowed, false)
  assert.equal((await mayConfigure(reader, sessions.mgr, sessions.orphan)).allowed, false)
})

test("a new level must stay below the caller", () => {
  assert.match(levelAssignmentError(0, 0)!, /greater than your own level/)
  assert.equal(levelAssignmentError(0, 1), undefined)
  assert.match(levelAssignmentError(1, 1)!, /greater than your own level/)
  assert.equal(levelAssignmentError(1, 2), undefined)
  assert.match(levelAssignmentError(undefined, 1)!, /no resolved team level/)
})
