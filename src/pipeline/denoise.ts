import type { MessageView, SignalClass } from "../types";

/**
 * Minimal v0 stub for the Denoise & Summarization stage (v0.2 design).
 * Classifies every message as `signal` so no messages are suppressed in v0,
 * and generates a deterministic concise digest without LLM calls.
 */
export function classifySignalStub(_text: string): SignalClass {
  return "signal";
}

export function buildDigestStub(messages: MessageView[]): string {
  if (messages.length === 0) {
    return "No new messages since your last cursor.";
  }
  const senders = Array.from(new Set(messages.map((m) => m.sender_id)));
  const preview = messages
    .slice(-5)
    .map((m) => {
      const compact = m.text.replace(/\s+/g, " ").trim();
      const clipped = compact.length > 100 ? `${compact.slice(0, 97)}...` : compact;
      return `#${m.seq} [${m.sender_id}/${m.kind}]: ${clipped}`;
    })
    .join(" | ");
  return `${messages.length} message(s) from ${senders.join(", ")}. Latest: ${preview}`;
}
