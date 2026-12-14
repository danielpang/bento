import { and, eq } from "drizzle-orm";
import { swarmMessages, swarmTasks, swarms, type Db } from "@bento/db";

type Writer = Pick<Db, "insert" | "update">;

/**
 * Records a person's answer for the console, terminal and Slack alike.
 * Clearing the wait is part of recording it.
 */
export async function recordSwarmAnswer(
  db: Writer,
  input: { swarmId: string; taskId?: string | null; text: string; userId: string },
) {
  const [message] = await db
    .insert(swarmMessages)
    .values({
      swarmId: input.swarmId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      text: input.text,
      userId: input.userId,
      source: "person",
    })
    .returning();
  if (!message) throw new Error("the swarm answer inserted no row");
  await db
    .update(swarms)
    .set({ pausedReason: null, updatedAt: new Date() })
    .where(and(eq(swarms.id, input.swarmId), eq(swarms.pausedReason, "attention")));
  if (input.taskId) {
    await db
      .update(swarmTasks)
      .set({ attention: null, updatedAt: new Date() })
      .where(and(eq(swarmTasks.id, input.taskId), eq(swarmTasks.swarmId, input.swarmId)));
  }
  return message;
}
