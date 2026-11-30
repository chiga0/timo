/** Structural subset of a chat message, so the same pure module runs under Node tests too. */
export interface MergeableChatMessage {
  messageId: string;
  content: string;
  status: string;
}

/**
 * Reconciles a server chat page into the locally rendered timeline.
 *
 * Union semantics by `messageId`: the server copy wins for ids it returned, but
 * local rows outside that window (older pages already paged in, long histories
 * beyond `limit`) must survive. Replacing the list with the server page is what
 * previously made loaded history vanish on every background refresh. In-flight
 * streamed text is preserved, and `optimistic-*` rows are kept until the server
 * echoes the persisted message. No row is ever dropped: the result size is
 * `server.length + (local rows not echoed by the server)`.
 */
export function mergeMessages<T extends MergeableChatMessage>(previous: T[], server: T[]): T[] {
  const serverIds = new Set(server.map((m) => m.messageId));
  const merged: T[] = server.map((msg) => {
    const local = previous.find((m) => m.messageId === msg.messageId);
    if (local && msg.status === "streaming" && local.content.length > msg.content.length) {
      return { ...msg, content: local.content };
    }
    return msg;
  });
  for (const local of previous) {
    if (serverIds.has(local.messageId)) continue;
    merged.push(local);
  }
  return merged;
}
