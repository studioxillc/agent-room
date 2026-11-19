import type { MessageKind, MessageStatus } from "../types";

export interface FacilitatorDecision {
  routedTo: string | null;
  routeReason: string;
  status: MessageStatus;
}

/**
 * Minimal v0 stub for the Facilitator stage (v0.2 design).
 * Respects explicit `assign_to` and keeps all messages `open` with no LLM calls
 * and no restrictive consecutive-post blocking.
 */
export function runFacilitatorStub(input: {
  text: string;
  kind: MessageKind;
  assignTo: string | null;
}): FacilitatorDecision {
  if (input.assignTo) {
    return {
      routedTo: input.assignTo,
      routeReason: "explicit_assign_to",
      status: "open",
    };
  }
  return {
    routedTo: null,
    routeReason: input.kind === "chat" ? "room_chat" : "room_unassigned",
    status: "open",
  };
}
