// Team levels are stored on the session itself (`metadata["team.level"]`) so
// every client and every later run sees the same hierarchy. Lower numbers are
// higher authority: 0 is the top, higher numbers are more subordinate.
//
// Sessions without explicit metadata inherit from the nearest ancestor with
// an explicit level (+1 per step down); a root without a level is 0. This
// keeps old/unmanaged sessions ranked without a migration.
import type { SessionInfo, SessionListInput, SessionsResponse } from "@opencode/client"

/** The explicit numeric level, or undefined when the session has none. */
export function sessionLevel(session: Pick<SessionInfo, "metadata">): number | undefined {
  const value = session.metadata?.["team.level"]
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined
}

type LevelNode = Pick<SessionInfo, "id" | "metadata" | "parentID">
type LevelLookup = (sessionID: string) => LevelNode | undefined

/**
 * Synchronous level resolution with an optional ancestor lookup (the TUI
 * store). Explicit metadata wins; otherwise an explicit ancestor plus one per
 * step down, or depth from an unranked root (root = 0). Without a lookup, a
 * child stays unresolved; missing ancestors and cycles also resolve to
 * undefined so callers can keep the legacy fallback or display `L?`.
 */
export function effectiveLevel(session: LevelNode, lookup?: LevelLookup): number | undefined {
  const own = sessionLevel(session)
  if (own !== undefined) return own
  if (!session.parentID) return 0
  if (!lookup) return undefined
  const seen = new Set<string>([session.id])
  let current = session
  let depth = 0
  while (current.parentID) {
    if (seen.has(current.parentID)) return undefined
    seen.add(current.parentID)
    const parent = lookup(current.parentID)
    if (!parent) return undefined
    depth++
    const parentLevel = sessionLevel(parent)
    if (parentLevel !== undefined) return parentLevel + depth
    current = parent
  }
  return depth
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
 * Async level resolution with an optional shared cache (`Map<id, level |
 * undefined>`). Explicit metadata wins; otherwise the nearest ancestor with an
 * explicit level plus one per step, or depth from the root (root = 0). Missing
 * parents and cycles return undefined.
 */
export async function resolveLevel(
  sessions: SessionReader,
  session: SessionInfo,
  cache?: Map<string, number | undefined>,
): Promise<number | undefined> {
  if (cache?.has(session.id)) return cache.get(session.id)
  const own = sessionLevel(session)
  if (own !== undefined) {
    cache?.set(session.id, own)
    return own
  }

  const chain: SessionInfo[] = [session]
  const seen = new Set<string>([session.id])
  let current = session
  while (current.parentID) {
    const parentID = current.parentID
    if (seen.has(parentID)) {
      cache?.set(session.id, undefined)
      return undefined
    }
    seen.add(parentID)

    // An ancestor already resolved by a previous call lets us stop without
    // another fetch.
    if (cache?.has(parentID)) {
      const base = cache.get(parentID)
      if (base === undefined) {
        cache?.set(session.id, undefined)
        return undefined
      }
      let resolved = base
      for (let i = chain.length - 1; i >= 0; i--) {
        resolved += 1
        cache?.set(chain[i].id, resolved)
      }
      return cache ? cache.get(session.id) : resolved
    }

    let parent: SessionInfo
    try {
      parent = await sessions.get({ sessionID: parentID })
    } catch {
      cache?.set(session.id, undefined)
      return undefined
    }
    chain.push(parent)
    const parentOwn = sessionLevel(parent)
    if (parentOwn !== undefined) {
      let resolved = parentOwn
      cache?.set(parent.id, resolved)
      for (let i = chain.length - 2; i >= 0; i--) {
        resolved += 1
        cache?.set(chain[i].id, resolved)
      }
      return cache ? cache.get(session.id) : resolved
    }
    current = parent
  }

  // current is a root without an explicit level: 0, plus one per step down.
  let resolved = 0
  cache?.set(current.id, 0)
  for (let i = chain.length - 2; i >= 0; i--) {
    resolved += 1
    cache?.set(chain[i].id, resolved)
  }
  return cache ? cache.get(session.id) : resolved
}

/**
 * The caller's immediate superior: the nearest ancestor with a lower level.
 * Unresolved callers (missing parent/cycle) keep the legacy meaning of "up"
 * (their parent).
 */
export async function nearestSuperior(
  sessions: SessionReader,
  caller: SessionInfo,
  cache?: Map<string, number | undefined>,
): Promise<SessionInfo | undefined> {
  const callerLevel = await resolveLevel(sessions, caller, cache)
  let current = caller
  const seen = new Set<string>([caller.id])
  while (current.parentID) {
    if (seen.has(current.parentID)) return undefined
    seen.add(current.parentID)
    let parent: SessionInfo
    try {
      parent = await sessions.get({ sessionID: current.parentID })
    } catch {
      return undefined
    }
    if (callerLevel === undefined) return parent
    const parentLevel = await resolveLevel(sessions, parent, cache)
    if (parentLevel !== undefined && parentLevel < callerLevel) return parent
    current = parent
  }
  return undefined
}

/**
 * Direct children that are below the caller. A child without metadata inherits
 * the caller's level + 1, so it is always a report of a ranked caller.
 */
export async function directReports(
  sessions: SessionReader,
  caller: SessionInfo,
  cache?: Map<string, number | undefined>,
): Promise<SessionInfo[]> {
  const { data } = await sessions.list({
    parentID: caller.id,
    project: caller.projectID,
    archived: false,
    limit: FAMILY_LIMIT,
  })
  const callerLevel = await resolveLevel(sessions, caller, cache)
  return data.filter((session) => {
    if (session.id === caller.id) return false
    if (callerLevel === undefined) return true
    const level = sessionLevel(session) ?? callerLevel + 1
    return level > callerLevel
  })
}

/**
 * Siblings at the same resolved level. A root has no siblings, so its peers
 * are the project's other roots at the same level (the same fallback the TUI
 * uses). Siblings share a parent, so its resolved level is fetched once.
 */
export async function peers(
  sessions: SessionReader,
  caller: SessionInfo,
  cache?: Map<string, number | undefined>,
): Promise<SessionInfo[]> {
  const { data } = await sessions.list({
    parentID: caller.parentID ?? null,
    project: caller.projectID,
    archived: false,
    limit: FAMILY_LIMIT,
  })
  const callerLevel = await resolveLevel(sessions, caller, cache)

  let parentLevel: number | undefined
  if (caller.parentID) {
    try {
      const parent = await sessions.get({ sessionID: caller.parentID })
      parentLevel = await resolveLevel(sessions, parent, cache)
    } catch {
      parentLevel = undefined
    }
  }

  return data.filter((session) => {
    if (session.id === caller.id) return false
    const level =
      sessionLevel(session) ??
      (caller.parentID ? (parentLevel === undefined ? undefined : parentLevel + 1) : 0)
    return level === callerLevel
  })
}

async function isDescendant(sessions: SessionReader, ancestorID: string, target: SessionInfo): Promise<boolean> {
  let current = target
  const seen = new Set<string>([target.id])
  while (current.parentID) {
    if (seen.has(current.parentID)) return false
    seen.add(current.parentID)
    if (current.parentID === ancestorID) return true
    try {
      current = await sessions.get({ sessionID: current.parentID })
    } catch {
      return false
    }
  }
  return false
}

/**
 * Administrative authority: a ranked caller reaches strictly lower-ranked
 * targets. An unresolved target is reachable only when it is a descendant, so
 * broken/orphaned sessions can still be adopted by their own chain.
 */
export async function mayConfigure(
  sessions: SessionReader,
  caller: SessionInfo,
  target: SessionInfo,
  cache?: Map<string, number | undefined>,
): Promise<{ allowed: boolean; reason?: string }> {
  if (target.id === caller.id) return { allowed: true }
  const callerLevel = await resolveLevel(sessions, caller, cache)
  if (callerLevel === undefined) {
    return { allowed: false, reason: "you have no resolved team level; only a ranked session can configure others" }
  }
  const targetLevel = await resolveLevel(sessions, target, cache)
  if (targetLevel === undefined) {
    return (await isDescendant(sessions, caller.id, target))
      ? { allowed: true }
      : { allowed: false, reason: "the target has no resolved team level and is not below you" }
  }
  if (targetLevel > callerLevel) return { allowed: true }
  return {
    allowed: false,
    reason: `the target is level ${targetLevel}, which is not below your level ${callerLevel}`,
  }
}

/** A new level for a subordinate must stay strictly below the caller. */
export function levelAssignmentError(callerLevel: number | undefined, level: number): string | undefined {
  if (callerLevel === undefined) return "you have no resolved team level; only a ranked session can assign levels"
  if (level <= callerLevel) return `the new level must be greater than your own level (${callerLevel})`
  return undefined
}
