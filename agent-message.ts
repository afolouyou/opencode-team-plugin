import type { SessionInfo } from "@opencode/client"

/** Message priorities, from "read when you finish" to "stop and read now". */
export const PRIORITIES = ["MESSAGE", "WARNING", "URGENT"] as const
export type Priority = (typeof PRIORITIES)[number]
export const DEFAULT_PRIORITY: Priority = "MESSAGE"

/**
 * How a priority reaches the target. `queue` waits for the idle boundary;
 * `steer` is promoted at the next safe step boundary. `URGENT` additionally
 * interrupts the active run first, then starts a fresh one. `wake` is
 * scheduling, not durability: false admits without starting a run.
 */
export function deliveryFor(priority: Priority, wake: boolean) {
  return {
    delivery: priority === "MESSAGE" ? ("queue" as const) : ("steer" as const),
    resume: wake,
    interrupt: priority === "URGENT",
  }
}

/**
 * Shared synthetic payload; callers choose the target and delivery behavior.
 * The priority rides in the text because synthetic messages reach the model
 * as ordinary user turns; metadata and description only serve clients.
 * A missing priority keeps the legacy frame used by spawn's initial task.
 */
export function agentMessage(
  sender: Pick<SessionInfo, "id" | "title">,
  text: string,
  priority?: Priority,
) {
  const name = sender.title?.trim() || sender.id
  const frame =
    priority === undefined
      ? `[agent-message from ${sender.id}]`
      : `[agent-message from ${sender.id} | ${priority}]`
  const metadata: Record<string, string> = { from: sender.id }
  if (priority !== undefined) metadata.priority = priority
  return {
    text: `${frame}\n${text}`,
    description: priority === undefined ? `Message from ${name}` : `Message from ${name} (${priority})`,
    metadata,
  }
}
