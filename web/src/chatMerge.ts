/** Structural subset shared by the workbench and Node tests. */
export interface MergeableChatMessage {
  messageId: string;
  content: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  sequence?: number;
}

/** Union paged history and live updates without reordering equal-time persisted rows. */
export function mergeMessages<T extends MergeableChatMessage>(previous: T[], server: T[]): T[] {
  const byId = new Map(previous.map((message) => [message.messageId, message]));
  for (const incoming of server) {
    const local = byId.get(incoming.messageId);
    if (local && (local.updatedAt > incoming.updatedAt ||
      (local.status !== "streaming" && incoming.status === "streaming"))) continue;
    const content = local && incoming.status === "streaming" && local.content.length > incoming.content.length
      ? local.content
      : incoming.content;
    byId.set(incoming.messageId, { ...incoming, content });
  }

  return [...byId.values()].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt) ||
    (left.sequence ?? Number.MAX_SAFE_INTEGER) - (right.sequence ?? Number.MAX_SAFE_INTEGER),
  );
}
