// Team levels are stored on the session itself (`metadata["team.level"]`) so
// every client and every later run sees the same hierarchy. Lower numbers are
// higher authority: 0 is the top, higher numbers are more subordinate.
import type { SessionInfo, SessionListInput, SessionsResponse } from "@opencode/client"

/** The numeric level, or undefined when the session predates levels. */
export function sessionLevel(session: Pick<SessionInfo, "metadata">): number | undefined {
  const value = session.metadata?.["team.level"]
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined
}

/**
 * A root without an explicit level is the top of its own team. Treating it as
 * level 0 bootstraps the human's main session without writing metadata; an
 * unranked child keeps the legacy parent/children fallback.
 */
export function effectiveLevel(session: Pick<SessionInfo, "metadata" | "parentID">): number | undefined {
  return sessionLevel(session) ?? (session.parentID ? undefined : 0)
}

/** The slice of the session API the hierarchy helpers need. */
export type SessionReader = {
  get(input: { sessionID: string }): Promise<SessionInfo>
  list(input: SessionListInput): Promise<SessionsResponse>
}

// Direct reports and peers are family-sized; one page is enough. The cap is
// deliberately visible rather than silently widening the query.
const FAMILY_LIMIT = 100

/**
 * The caller's immediate superior: the nearest ancestor with a lower level.
 * A caller without a level keeps the legacy meaning of "up" (its parent).
 */
export async function nearestSuperior(sessions: SessionReader, caller: SessionInfo): Promise<SessionInfo | undefined> {
  const callerLevel = effectiveLevel(caller)
  let current = caller
  const seen = new Set<string>([caller.id])
  while (current.parentID) {
    if (seen.has(current.parentID)) return undefined
    seen.add(current.parentID)
    const parent = await sessions.get({ sessionID: current.parentID })
    if (callerLevel === undefined) return parent
    const parentLevel = effectiveLevel(parent)
    if (parentLevel !== undefined && parentLevel < callerLevel) return parent
    current = parent
  }
  return undefined
}

/**
 * Direct children that are below the caller. Unranked children count as
 * below a ranked caller, so a half-migrated tree does not lose reports.
 */
export async function directReports(sessions: SessionReader, caller: SessionInfo): Promise<SessionInfo[]> {
  const { data } = await sessions.list({
    parentID: caller.id,
    project: caller.projectID,
    archived: false,
    limit: FAMILY_LIMIT,
  })
  const callerLevel = effectiveLevel(caller)
  return data.filter((session) => {
    if (session.id === caller.id) return false
    if (callerLevel === undefined) return true
    const level = effectiveLevel(session)
    return level === undefined || level > callerLevel
  })
}

/**
 * Siblings at the same level. A root has no siblings, so its peers are the
 * project's other roots at the same level (the same fallback the TUI uses).
 */
export async function peers(sessions: SessionReader, caller: SessionInfo): Promise<SessionInfo[]> {
  const { data } = await sessions.list({
    parentID: caller.parentID ?? null,
    project: caller.projectID,
    archived: false,
    limit: FAMILY_LIMIT,
  })
  const callerLevel = effectiveLevel(caller)
  return data.filter((session) => session.id !== caller.id && effectiveLevel(session) === callerLevel)
}

async function isDescendant(sessions: SessionReader, ancestorID: string, target: SessionInfo): Promise<boolean> {
  let current = target
  const seen = new Set<string>([target.id])
  while (current.parentID) {
    if (seen.has(current.parentID)) return false
    seen.add(current.parentID)
    if (current.parentID === ancestorID) return true
    current = await sessions.get({ sessionID: current.parentID })
  }
  return false
}

/**
 * Administrative authority: a ranked caller reaches strictly lower-ranked
 * targets. An unranked target is reachable only when it is a descendant, so
 * legacy sessions can still be given a level by their own chain.
 */
export async function mayConfigure(
  sessions: SessionReader,
  caller: SessionInfo,
  target: SessionInfo,
): Promise<{ allowed: boolean; reason?: string }> {
  if (target.id === caller.id) return { allowed: true }
  const callerLevel = effectiveLevel(caller)
  if (callerLevel === undefined) {
    return { allowed: false, reason: "you have no team level; only a ranked session can configure others" }
  }
  const targetLevel = effectiveLevel(target)
  if (targetLevel === undefined) {
    return (await isDescendant(sessions, caller.id, target))
      ? { allowed: true }
      : { allowed: false, reason: "the target has no team level and is not below you" }
  }
  if (targetLevel > callerLevel) return { allowed: true }
  return {
    allowed: false,
    reason: `the target is level ${targetLevel}, which is not below your level ${callerLevel}`,
  }
}

/** A new level for a subordinate must stay strictly below the caller. */
export function levelAssignmentError(caller: SessionInfo, level: number): string | undefined {
  const callerLevel = effectiveLevel(caller)
  if (callerLevel === undefined) return "you have no team level; only a ranked session can assign levels"
  if (level <= callerLevel) return `the new level must be greater than your own level (${callerLevel})`
  return undefined
}
