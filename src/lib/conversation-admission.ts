type Operation = "chat" | "upload" | "delete";

// shortcut: admission is process-local; use shared locking before running multiple app processes.
const activeConversations = new Map<string, Record<Operation, number>>();

export function tryAcquireConversation(userId: string, conversationId: string, operation: Operation = "chat"): (() => void) | null {
  const key = JSON.stringify([userId, conversationId]);
  const active = activeConversations.get(key) ?? { chat: 0, upload: 0, delete: 0 };

  // Uploads can overlap a chat or each other. Deletion requires exclusive access.
  if (active.delete || (operation === "delete" && (active.chat || active.upload)) ||
    (operation === "chat" && active.chat)) return null;

  active[operation]++;
  activeConversations.set(key, active);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active[operation]--;
    if (!active.chat && !active.upload && !active.delete) activeConversations.delete(key);
  };
}
