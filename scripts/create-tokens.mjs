#!/usr/bin/env node
/**
 * Local helper: creates tokens for grok:rnd, chatgpt:olivia, and human:poster
 * via POST /admin/tokens and writes shell exports to gitignored `.tokens`.
 *
 * Reads ADMIN_TOKEN from the environment or `.dev.vars`.
 */
import fs from "node:fs";
import path from "node:path";

const baseUrl = (process.env.BASE_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const roomId = process.env.ROOM_ID || "poc-v0";
const tokensFile = path.resolve(process.cwd(), ".tokens");

function loadAdminToken() {
  if (process.env.ADMIN_TOKEN) {
    return process.env.ADMIN_TOKEN.trim();
  }
  const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (key === "ADMIN_TOKEN" && val) {
        return val;
      }
    }
  }
  throw new Error("ADMIN_TOKEN not found in environment or .dev.vars");
}

async function createToken(adminToken, agentId, displayName) {
  const res = await fetch(`${baseUrl}/admin/tokens`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      room_id: roomId,
      agent_id: agentId,
      display_name: displayName,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Failed to create token for ${agentId} (HTTP ${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

async function main() {
  const adminToken = loadAdminToken();
  const a = await createToken(adminToken, "grok:rnd", "Grok Bot");
  const b = await createToken(adminToken, "chatgpt:olivia", "ChatGPT");
  const poster = await createToken(adminToken, "human:poster", "Poster");

  const lines = [
    `export ROOM_URL="${baseUrl}/mcp"`,
    `export ROOM_ID="${roomId}"`,
    `export AGENT_A_ID="grok:rnd"`,
    `export AGENT_B_ID="chatgpt:olivia"`,
    `export ROOM_TOKEN_A="${a.token}"`,
    `export ROOM_TOKEN_B="${b.token}"`,
    `export ROOM_TOKEN_POSTER="${poster.token}"`,
    "",
  ];

  fs.writeFileSync(tokensFile, lines.join("\n"), { mode: 0o600 });
  console.log(`Wrote tokens for room '${roomId}' to ${tokensFile} (gitignored).`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
