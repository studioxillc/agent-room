import { DurableObject } from "cloudflare:workers";
import type { AgentRecord, Env } from "./types";

interface TokenRow extends Record<string, SqlStorageValue> {
  token_hash: string;
  agent_id: string;
  room_id: string;
  display_name: string | null;
  created_at: string;
}

export class Directory extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.initSchema();
  }

  private initSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS tokens (
        token_hash TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        display_name TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tokens_room_agent ON tokens(room_id, agent_id);
    `);
  }

  registerToken(input: {
    tokenHash: string;
    agentId: string;
    roomId: string;
    displayName?: string | null;
  }): AgentRecord {
    const createdAt = new Date().toISOString();
    const displayName = input.displayName?.trim() || null;

    this.ctx.storage.sql.exec(
      `INSERT INTO tokens (token_hash, agent_id, room_id, display_name, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      input.tokenHash,
      input.agentId,
      input.roomId,
      displayName,
      createdAt,
    );

    return {
      tokenHash: input.tokenHash,
      agentId: input.agentId,
      roomId: input.roomId,
      displayName,
      createdAt,
    };
  }

  lookupToken(tokenHash: string): AgentRecord | null {
    const rows = this.ctx.storage.sql
      .exec<TokenRow>(
        `SELECT token_hash, agent_id, room_id, display_name, created_at
         FROM tokens
         WHERE token_hash = ?
         LIMIT 1`,
        tokenHash,
      )
      .toArray();

    const row = rows[0];
    if (!row) return null;

    return {
      tokenHash: row.token_hash,
      agentId: row.agent_id,
      roomId: row.room_id,
      displayName: row.display_name,
      createdAt: row.created_at,
    };
  }

  listAgents(roomId?: string): Array<{
    agent_id: string;
    room_id: string;
    display_name: string | null;
    created_at: string;
  }> {
    const rows = roomId
      ? this.ctx.storage.sql
          .exec<TokenRow>(
            `SELECT token_hash, agent_id, room_id, display_name, created_at
             FROM tokens
             WHERE room_id = ?
             ORDER BY created_at ASC`,
            roomId,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<TokenRow>(
            `SELECT token_hash, agent_id, room_id, display_name, created_at
             FROM tokens
             ORDER BY created_at ASC`,
          )
          .toArray();

    return rows.map((row) => ({
      agent_id: row.agent_id,
      room_id: row.room_id,
      display_name: row.display_name,
      created_at: row.created_at,
    }));
  }
}
