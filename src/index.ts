import { createMcpHandler } from "agents/mcp/server";
import { extractBearerToken, generateRawToken, sha256Hex, timingSafeEqual } from "./auth";
import { Directory } from "./directory";
import { createAgentMcpServer } from "./mcp";
import { Room } from "./room";
import type { Env } from "./types";

export { Directory, Room };

const CORS_OPTIONS = {
  origin: "*",
  methods: "GET, POST, DELETE, OPTIONS",
  headers:
    "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, Mcp-Method, Mcp-Name",
  exposeHeaders: "Mcp-Session-Id, MCP-Protocol-Version",
  maxAge: 86400,
};

function corsHeaders(): Headers {
  return new Headers({
    "Access-Control-Allow-Origin": CORS_OPTIONS.origin,
    "Access-Control-Allow-Methods": CORS_OPTIONS.methods,
    "Access-Control-Allow-Headers": CORS_OPTIONS.headers,
    "Access-Control-Expose-Headers": CORS_OPTIONS.exposeHeaders,
    "Access-Control-Max-Age": String(CORS_OPTIONS.maxAge),
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  const headers = corsHeaders();
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

function getDirectoryStub(env: Env) {
  return env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
}

async function handleAdminCreateToken(request: Request, env: Env): Promise<Response> {
  const configuredAdminToken = env.ADMIN_TOKEN?.trim();
  const providedToken = extractBearerToken(request);
  if (
    !configuredAdminToken ||
    !providedToken ||
    !timingSafeEqual(providedToken, configuredAdminToken)
  ) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (!body || typeof body !== "object") {
    return jsonResponse({ error: "Request body must be a JSON object" }, 400);
  }

  const record = body as Record<string, unknown>;
  const roomId = typeof record.room_id === "string" ? record.room_id.trim() : "";
  const agentId = typeof record.agent_id === "string" ? record.agent_id.trim() : "";
  const displayName =
    typeof record.display_name === "string" && record.display_name.trim()
      ? record.display_name.trim()
      : null;

  if (!roomId || !agentId) {
    return jsonResponse(
      { error: "Both room_id and agent_id are required non-empty strings" },
      400,
    );
  }

  const rawToken = generateRawToken();
  const tokenHash = await sha256Hex(rawToken);

  const directory = getDirectoryStub(env);
  const created = await directory.registerToken({
    tokenHash,
    agentId,
    roomId,
    displayName,
  });

  // Auto-initialize the room and agent row in the target Room DO.
  const room = env.ROOM.get(env.ROOM.idFromName(roomId));
  await room.ensureAgent(agentId, displayName);

  const origin = new URL(request.url).origin;
  return jsonResponse(
    {
      token: rawToken,
      room_id: created.roomId,
      agent_id: created.agentId,
      display_name: created.displayName,
      created_at: created.createdAt,
      mcp_url: `${origin}/mcp/${rawToken}`,
    },
    201,
  );
}

async function handleMcpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  rawToken: string | null,
): Promise<Response> {
  if (!rawToken) {
    return jsonResponse({ error: "Unauthorized: missing agent token" }, 401);
  }

  const tokenHash = await sha256Hex(rawToken);
  const directory = getDirectoryStub(env);
  const agent = await directory.lookupToken(tokenHash);

  if (!agent) {
    return jsonResponse({ error: "Unauthorized: invalid agent token" }, 401);
  }

  // Rewrite /mcp/<token> -> /mcp for createMcpHandler exact route matching.
  const rewrittenUrl = new URL(request.url);
  rewrittenUrl.pathname = "/mcp";
  const rewrittenRequest = new Request(rewrittenUrl.toString(), request);

  const handler = createMcpHandler(() => createAgentMcpServer(env, agent), {
    route: "/mcp",
    corsOptions: CORS_OPTIONS,
    allowedOriginHostnames: "*",
    authContext: {
      props: {
        agentId: agent.agentId,
        roomId: agent.roomId,
      },
    },
  });

  return handler(rewrittenRequest, env, ctx);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    if (pathname === "/health" && request.method === "GET") {
      return jsonResponse({ ok: true, service: "agent-room" });
    }

    if (pathname === "/admin/tokens") {
      if (request.method === "POST") {
        return handleAdminCreateToken(request, env);
      }
      return jsonResponse({ error: "Method Not Allowed" }, 405);
    }

    // Primary URL-token MCP endpoint: /mcp/<agent-token>
    if (pathname.startsWith("/mcp/")) {
      const rest = pathname.slice("/mcp/".length).replace(/\/+$/, "");
      if (!rest || rest.includes("/")) {
        return jsonResponse({ error: "Unauthorized: invalid MCP path" }, 401);
      }
      let token: string;
      try {
        token = decodeURIComponent(rest);
      } catch {
        return jsonResponse({ error: "Unauthorized: malformed token" }, 401);
      }
      return handleMcpRequest(request, env, ctx, token);
    }

    // Bare /mcp endpoint: optional Bearer fallback, otherwise 401.
    if (pathname === "/mcp") {
      const bearer = extractBearerToken(request);
      return handleMcpRequest(request, env, ctx, bearer);
    }

    return jsonResponse({ error: "Not Found" }, 404);
  },
} satisfies ExportedHandler<Env>;
