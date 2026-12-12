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
  sup: session("sup", "mgr", 1),
  sup2: session("sup2", "mgr", 1),
  worker: session("worker", "sup", 2),
  worker2: session("worker2", "sup", 2),
  deep: session("deep", "worker", 3),
  legacy: session("legacy", "mgr"),
  sideways: session("sideways", "mgr", 0),
  legacyRoot: session("legacyRoot"),
  legacyChild: session("legacyChild", "legacyRoot"),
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

test("sessionLevel accepts non-negative integers and ignores anything else", () => {
  assert.equal(sessionLevel(session("x", undefined, 0)), 0)
  assert.equal(sessionLevel(session("x", undefined, 3)), 3)
  assert.equal(sessionLevel(session("x")), undefined)
  assert.equal(sessionLevel({ metadata: { "team.level": "2" } }), undefined)
  assert.equal(sessionLevel({ metadata: { "team.level": -1 } }), undefined)
  assert.equal(sessionLevel({ metadata: { "team.level": 1.5 } }), undefined)
})

test("an unranked root is effectively level 0; an unranked child is unranked", () => {
  assert.equal(effectiveLevel(session("x")), 0)
  assert.equal(effectiveLevel(session("x", "parent")), undefined)
  assert.equal(effectiveLevel(session("x", undefined, 2)), 2)
  assert.equal(effectiveLevel(session("x", "parent", 2)), 2)
})

test("up is the nearest ancestor with a lower level", async () => {
  assert.equal((await nearestSuperior(reader, sessions.worker))?.id, "sup")
  assert.equal((await nearestSuperior(reader, sessions.sup))?.id, "mgr")
  assert.equal(await nearestSuperior(reader, sessions.mgr), undefined)
  // Unranked callers keep the legacy meaning: their parent.
  assert.equal((await nearestSuperior(reader, sessions.legacy))?.id, "mgr")
})

test("down is direct reports that are below the caller", async () => {
  const reports = await directReports(reader, sessions.sup)
  assert.deepEqual(reports.map((item) => item.id).sort(), ["worker", "worker2"])
  // A child at the same or a lower level is not a report; unranked children
  // still count as reports.
  const managerReports = await directReports(reader, sessions.mgr)
  assert.deepEqual(managerReports.map((item) => item.id).sort(), ["legacy", "sup", "sup2"])
})

test("peers are same-level siblings, or same-level roots for a root", async () => {
  assert.deepEqual((await peers(reader, sessions.worker)).map((item) => item.id), ["worker2"])
  assert.deepEqual((await peers(reader, sessions.mgr)).map((item) => item.id), ["mgr2", "legacyRoot"])
  assert.deepEqual((await peers(reader, sessions.sup)).map((item) => item.id), ["sup2"])
})

test("authority flows strictly downward", async () => {
  assert.equal((await mayConfigure(reader, sessions.worker, sessions.sup)).allowed, false)
  assert.equal((await mayConfigure(reader, sessions.worker, sessions.worker2)).allowed, false)
  assert.equal((await mayConfigure(reader, sessions.sup, sessions.worker)).allowed, true)
  assert.equal((await mayConfigure(reader, sessions.mgr, sessions.sup)).allowed, true)
  assert.equal((await mayConfigure(reader, sessions.mgr, sessions.mgr2)).allowed, false)
  assert.equal((await mayConfigure(reader, sessions.worker, sessions.worker)).allowed, true)
})

test("unranked sessions can be adopted by a ranked ancestor", async () => {
  assert.equal((await mayConfigure(reader, sessions.mgr, sessions.legacy)).allowed, true)
  assert.equal((await mayConfigure(reader, sessions.legacy, sessions.worker)).allowed, false)
  assert.equal((await mayConfigure(reader, sessions.sup, sessions.legacy)).allowed, false)
})

test("an unranked root is the top of its own team", async () => {
  assert.equal((await mayConfigure(reader, sessions.legacyRoot, sessions.worker)).allowed, true)
  assert.equal((await mayConfigure(reader, sessions.legacyRoot, sessions.legacyChild)).allowed, true)
  assert.equal((await mayConfigure(reader, sessions.legacyChild, sessions.worker)).allowed, false)
  assert.equal(levelAssignmentError(sessions.legacyRoot, 1), undefined)
  assert.match(levelAssignmentError(sessions.legacyRoot, 0)!, /greater than your own level/)
  assert.equal((await directReports(reader, sessions.legacyRoot)).map((item) => item.id).join(","), "legacyChild")
  assert.deepEqual((await peers(reader, sessions.legacyRoot)).map((item) => item.id).sort(), ["mgr", "mgr2"])
})

test("a new level must stay below the caller", () => {
  assert.match(levelAssignmentError(sessions.mgr, 0)!, /greater than your own level/)
  assert.equal(levelAssignmentError(sessions.mgr, 1), undefined)
  assert.match(levelAssignmentError(sessions.legacy, 1)!, /no team level/)
})
