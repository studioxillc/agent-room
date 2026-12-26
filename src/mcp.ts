import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AgentRecord, Env } from "./types";

function getRoomStub(env: Env, roomId: string) {
  const id = env.ROOM.idFromName(roomId);
  return env.ROOM.get(id);
}

function jsonToolResult(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

function authorizeRoom(requestedRoomId: string, agent: AgentRecord) {
  if (requestedRoomId !== agent.roomId) {
    return jsonToolResult(
      {
        ok: false,
        error: `Forbidden: token is not authorized for room '${requestedRoomId}'`,
      },
      true,
    );
  }
  return null;
}

export function createAgentMcpServer(env: Env, agent: AgentRecord): McpServer {
  const server = new McpServer({
    name: "agent-room",
    version: "0.1.0",
  });

  server.registerTool(
    "speak",
    {
      title: "Speak",
      description:
        "Post a message into a shared agent room. Sender identity is bound to the authenticated URL token.",
      inputSchema: z.object({
        room_id: z.string().min(1).describe("Target room identifier."),
        text: z.string().min(1).max(16000).describe("Message content."),
        assign_to: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe("Optional agent_id that should exclusively handle this message."),
        reply_to: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe("Optional message seq that this message replies to."),
        kind: z
          .enum(["chat", "task", "decision", "question"])
          .optional()
          .default("chat")
          .describe("Message kind: chat, task, decision, or question."),
      }),
    },
    async ({ room_id, text, assign_to, reply_to, kind }) => {
      const denied = authorizeRoom(room_id, agent);
      if (denied) return denied;
      const room = getRoomStub(env, room_id);
      const result = await room.speak({
        roomId: room_id,
        senderId: agent.agentId,
        text,
        assignTo: assign_to ?? null,
        replyTo: reply_to ?? null,
        kind: kind ?? "chat",
      });
      return jsonToolResult(result as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    "pull",
    {
      title: "Pull",
      description:
        "Pull unread messages or actionable assignments from a room and advance the caller's read cursor. Optionally atomically claim one open task.",
      inputSchema: z.object({
        room_id: z.string().min(1).describe("Target room identifier."),
        mode: z
          .enum(["assigned", "all_new", "digest"])
          .optional()
          .default("assigned")
          .describe("Pull mode: assigned (default), all_new, or digest."),
        claim: z
          .boolean()
          .optional()
          .default(false)
          .describe("If true, atomically claim at most one open eligible message."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .default(50)
          .describe("Maximum number of messages to return."),
      }),
    },
    async ({ room_id, mode, claim, limit }) => {
      const denied = authorizeRoom(room_id, agent);
      if (denied) return denied;
      const room = getRoomStub(env, room_id);
      const result = await room.pull({
        roomId: room_id,
        agentId: agent.agentId,
        mode: mode ?? "assigned",
        claim: claim ?? false,
        limit: limit ?? 50,
      });
      return jsonToolResult(result as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    "complete",
    {
      title: "Complete",
      description:
        "Mark a claimed message as done. Only the current active lease holder can complete a message.",
      inputSchema: z.object({
        room_id: z.string().min(1).describe("Target room identifier."),
        seq: z.number().int().positive().describe("Sequence number of the claimed message."),
        result_seq: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe("Optional sequence number of the reply message."),
      }),
    },
    async ({ room_id, seq, result_seq }) => {
      const denied = authorizeRoom(room_id, agent);
      if (denied) return denied;
      const room = getRoomStub(env, room_id);
      const result = await room.complete({
        roomId: room_id,
        agentId: agent.agentId,
        seq,
        resultSeq: result_seq ?? null,
      });
      return jsonToolResult(result as unknown as Record<string, unknown>, !result.ok);
    },
  );

  server.registerTool(
    "search_history",
    {
      title: "Search History",
      description:
        "Search room message history and return ranked traceable hits with seq and snippets.",
      inputSchema: z.object({
        room_id: z.string().min(1).describe("Target room identifier."),
        query: z.string().describe("Search query string."),
        scope: z
          .enum(["messages", "facts", "decisions", "all"])
          .optional()
          .default("messages")
          .describe("Search scope (messages, facts, decisions, or all)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .default(10)
          .describe("Maximum number of hits to return."),
      }),
    },
    async ({ room_id, query, scope, limit }) => {
      const denied = authorizeRoom(room_id, agent);
      if (denied) return denied;
      const room = getRoomStub(env, room_id);
      const result = await room.searchHistory({
        roomId: room_id,
        query,
        scope: scope ?? "messages",
        limit: limit ?? 10,
      });
      return jsonToolResult(result as unknown as Record<string, unknown>);
    },
  );

  if (env.ENABLE_TEST_CLOCK === "true") {
    server.registerTool(
      "advance_clock",
      {
        title: "Advance Clock (Test Hook)",
        description:
          "Test-only hook: advance the room's logical lease clock by N seconds to expire active leases deterministically.",
        inputSchema: z.object({
          room_id: z
            .string()
            .min(1)
            .optional()
            .describe("Target room identifier (defaults to the token's room_id)."),
          seconds: z
            .number()
            .nonnegative()
            .describe("Number of seconds to advance the room lease clock."),
        }),
      },
      async ({ room_id, seconds }) => {
        const targetRoomId = room_id ?? agent.roomId;
        const denied = authorizeRoom(targetRoomId, agent);
        if (denied) return denied;
        const room = getRoomStub(env, targetRoomId);
        const result = await room.advanceClock({
          roomId: targetRoomId,
          seconds,
        });
        return jsonToolResult(result as unknown as Record<string, unknown>);
      },
    );
  }

  return server;
}
