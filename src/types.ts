import type { Directory } from "./directory";
import type { Room } from "./room";

export interface Env {
  ROOM: DurableObjectNamespace<Room>;
  DIRECTORY: DurableObjectNamespace<Directory>;
  ADMIN_TOKEN?: string;
  LEASE_SECONDS?: string;
  ENABLE_TEST_CLOCK?: string;
}

export type MessageKind = "chat" | "task" | "decision" | "question";
export type MessageStatus = "open" | "claimed" | "done" | "awaiting_owner";
export type PullMode = "assigned" | "all_new" | "digest";
export type SearchScope = "messages" | "facts" | "decisions" | "all";
export type SignalClass = "signal" | "ack" | "noise";

export interface AgentRecord {
  tokenHash: string;
  agentId: string;
  roomId: string;
  displayName: string | null;
  createdAt: string;
}

export interface MessageView {
  seq: number;
  message_id: string;
  room_id: string;
  sender_id: string;
  ts: string;
  kind: MessageKind;
  text: string;
  reply_to: number | null;
  assign_to: string | null;
  routed_to: string | null;
  status: MessageStatus;
  claimed_by: string | null;
  lease_expires_at: string | null;
  result_seq: number | null;
}

export interface SpeakInput {
  roomId: string;
  senderId: string;
  text: string;
  assignTo?: string | null;
  replyTo?: number | null;
  kind?: MessageKind;
}

export interface SpeakResult {
  seq: number;
  message_id: string;
  room_id: string;
  sender_id: string;
  ts: string;
  kind: MessageKind;
  reply_to: number | null;
  assign_to: string | null;
  routed_to: string | null;
  status: MessageStatus;
}

export interface PullInput {
  roomId: string;
  agentId: string;
  mode?: PullMode;
  claim?: boolean;
  limit?: number;
}

export interface PullResult {
  room_id: string;
  mode: PullMode;
  messages: MessageView[];
  assigned: MessageView[];
  claimed: MessageView | null;
  digest: string;
  fyi_count: number;
  cursor: number;
  has_more: boolean;
}

export interface CompleteInput {
  roomId: string;
  agentId: string;
  seq: number;
  resultSeq?: number | null;
}

export interface CompleteResult {
  ok: boolean;
  seq: number;
  status: "done" | "rejected";
  completed_by?: string;
  result_seq?: number | null;
  error?: string;
}

export interface SearchInput {
  roomId: string;
  query: string;
  scope?: SearchScope;
  limit?: number;
}

export interface SearchHit {
  seq: number;
  source_seq: number;
  message_id: string;
  sender_id: string;
  text: string;
  snippet: string;
  kind: MessageKind;
  reply_to: number | null;
  assign_to: string | null;
  status: MessageStatus;
  ts: string;
  score: number;
}

export interface SearchResult {
  room_id: string;
  query: string;
  scope: SearchScope;
  hits: SearchHit[];
}

export interface AdvanceClockInput {
  roomId: string;
  seconds: number;
}

export interface AdvanceClockResult {
  ok: boolean;
  room_id: string;
  advanced_seconds: number;
  clock_offset_ms: number;
  now: string;
}
