import type { MessageView } from "../types";

/**
 * Minimal v0 stub for the Knowledge Graph indexer (v0.2 GraphRAG design).
 * In v0, message retrieval uses SQLite full-text / substring search directly.
 */
export function indexMessageGraphStub(_message: MessageView): void {
  // Intentionally a no-op in v0 (no LLM / embedding calls).
}
