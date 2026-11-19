import { DurableObject } from "cloudflare:workers";
import { buildDigestStub, classifySignalStub } from "./pipeline/denoise";
import { runFacilitatorStub } from "./pipeline/facilitator";
import { indexMessageGraphStub } from "./pipeline/graph";
import type {
  AdvanceClockInput,
  AdvanceClockResult,
  CompleteInput,
  CompleteResult,
  Env,
  MessageKind,
  MessageStatus,
  MessageView,
  PullInput,
  PullMode,
  PullResult,
  SearchHit,
  SearchInput,
  SearchResult,
  SearchScope,
  SpeakInput,
  SpeakResult,
} from "./types";

interface RawMessageRow extends Record<string, SqlStorageValue> {
  seq: number;
  message_id: string;
  sender_id: string;
  ts: string;
  created_ms: number;
  kind: string;
  text: string;
  reply_to: number | null;
  assign_to: string | null;
  routed_to: string | null;
  route_reason: string | null;
  signal_class: string;
  status: string;
  claimed_by: string | null;
  lease_expires_at: string | null;
  lease_expires_at_ms: number | null;
  result_seq: number | null;
  completed_at: string | null;
}

interface AgentRow extends Record<string, SqlStorageValue> {
  agent_id: string;
  display_name: string | null;
  last_read_seq: number;
  busy_until_ms: number | null;
  created_at: string;
}

interface MetaRow extends Record<string, SqlStorageValue> {
  value: string;
}

interface CountRow extends Record<string, SqlStorageValue> {
  cnt: number;
}

interface SeqRow extends Record<string, SqlStorageValue> {
  seq: number;
}

const DEFAULT_LEASE_SECONDS = 120;
const MAX_LIMIT = 200;

function buildSnippet(text: string, query: string): string {
  if (text.length <= 240) return text;
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return `${text.slice(0, 237)}...`;
  const start = Math.max(0, idx - 60);
  const end = Math.min(text.length, idx + query.length + 140);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

export class Room extends DurableObject<Env> {
  private hasFts5 = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.initSchema();
  }

  private initSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        agent_id TEXT PRIMARY KEY,
        display_name TEXT,
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        busy_until_ms INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        sender_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        created_ms INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'chat',
        text TEXT NOT NULL,
        reply_to INTEGER,
        assign_to TEXT,
        routed_to TEXT,
        route_reason TEXT,
        signal_class TEXT NOT NULL DEFAULT 'signal',
        status TEXT NOT NULL DEFAULT 'open'
          CHECK (status IN ('open', 'claimed', 'done', 'awaiting_owner')),
        claimed_by TEXT,
        lease_expires_at TEXT,
        lease_expires_at_ms INTEGER,
        result_seq INTEGER,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_messages_status_lease
        ON messages(status, lease_expires_at_ms, seq);
      CREATE INDEX IF NOT EXISTS idx_messages_assign_to
        ON messages(assign_to, status, seq);
      CREATE INDEX IF NOT EXISTS idx_messages_claimed_by
        ON messages(claimed_by, status, lease_expires_at_ms);
    `);

    const nowIso = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO room_meta (key, value) VALUES ('clock_offset_ms', '0')`,
    );
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO room_meta (key, value) VALUES ('created_at', ?)`,
      nowIso,
    );

    try {
      this.ctx.storage.sql.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts
        USING fts5(text, sender_id, content='messages', content_rowid='seq');
      `);
      this.hasFts5 = true;
    } catch {
      this.hasFts5 = false;
    }
  }

  private getClockOffsetMs(): number {
    const rows = this.ctx.storage.sql
      .exec<MetaRow>(`SELECT value FROM room_meta WHERE key = 'clock_offset_ms' LIMIT 1`)
      .toArray();
    const parsed = Number(rows[0]?.value ?? "0");
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private nowMs(): number {
    return Date.now() + this.getClockOffsetMs();
  }

  private getLeaseSeconds(): number {
    const raw = this.env.LEASE_SECONDS;
    if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
    return DEFAULT_LEASE_SECONDS;
  }

  private releaseExpiredLeases(nowMs: number): void {
    this.ctx.storage.sql.exec(
      `UPDATE messages
       SET status = 'open',
           claimed_by = NULL,
           lease_expires_at = NULL,
           lease_expires_at_ms = NULL
       WHERE status = 'claimed'
         AND lease_expires_at_ms IS NOT NULL
         AND lease_expires_at_ms <= ?`,
      nowMs,
    );
    this.ctx.storage.sql.exec(
      `UPDATE agents
       SET busy_until_ms = NULL
       WHERE busy_until_ms IS NOT NULL
         AND busy_until_ms <= ?`,
      nowMs,
    );
  }

  private ensureAgentRow(agentId: string, displayName?: string | null): AgentRow {
    const nowIso = new Date(this.nowMs()).toISOString();
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO agents (agent_id, display_name, last_read_seq, busy_until_ms, created_at)
       VALUES (?, ?, 0, NULL, ?)`,
      agentId,
      displayName ?? null,
      nowIso,
    );
    if (displayName) {
      this.ctx.storage.sql.exec(
        `UPDATE agents SET display_name = ? WHERE agent_id = ? AND display_name IS NULL`,
        displayName,
        agentId,
      );
    }
    return this.ctx.storage.sql
      .exec<AgentRow>(
        `SELECT agent_id, display_name, last_read_seq, busy_until_ms, created_at
         FROM agents
         WHERE agent_id = ?
         LIMIT 1`,
        agentId,
      )
      .one();
  }

  private toMessageView(roomId: string, row: RawMessageRow): MessageView {
    return {
      seq: Number(row.seq),
      message_id: row.message_id,
      room_id: roomId,
      sender_id: row.sender_id,
      ts: row.ts,
      kind: row.kind as MessageKind,
      text: row.text,
      reply_to: row.reply_to !== null ? Number(row.reply_to) : null,
      assign_to: row.assign_to,
      routed_to: row.routed_to,
      status: row.status as MessageStatus,
      claimed_by: row.claimed_by,
      lease_expires_at: row.lease_expires_at,
      result_seq: row.result_seq !== null ? Number(row.result_seq) : null,
    };
  }

  ensureAgent(agentId: string, displayName?: string | null): { ok: true } {
    this.ctx.storage.transactionSync(() => {
      this.ensureAgentRow(agentId, displayName);
    });
    return { ok: true };
  }

  speak(input: SpeakInput): SpeakResult {
    const kind: MessageKind = input.kind ?? "chat";
    const assignTo = input.assignTo?.trim() || null;
    const replyTo =
      input.replyTo !== undefined && input.replyTo !== null ? Math.trunc(input.replyTo) : null;

    return this.ctx.storage.transactionSync(() => {
      this.ensureAgentRow(input.senderId);
      const nowMs = this.nowMs();
      const ts = new Date(nowMs).toISOString();
      const messageId = `msg_${crypto.randomUUID().replace(/-/g, "")}`;

      const decision = runFacilitatorStub({
        text: input.text,
        kind,
        assignTo,
      });
      const signalClass = classifySignalStub(input.text);

      const inserted = this.ctx.storage.sql
        .exec<RawMessageRow>(
          `INSERT INTO messages (
             message_id, sender_id, ts, created_ms, kind, text,
             reply_to, assign_to, routed_to, route_reason, signal_class, status
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           RETURNING *`,
          messageId,
          input.senderId,
          ts,
          nowMs,
          kind,
          input.text,
          replyTo,
          assignTo,
          decision.routedTo,
          decision.routeReason,
          signalClass,
          decision.status,
        )
        .one();

      if (this.hasFts5) {
        try {
          this.ctx.storage.sql.exec(
            `INSERT INTO messages_fts (rowid, text, sender_id) VALUES (?, ?, ?)`,
            inserted.seq,
            inserted.text,
            inserted.sender_id,
          );
        } catch {
          // FTS5 indexing failure should not block message persistence; LIKE fallback covers it.
        }
      }

      const view = this.toMessageView(input.roomId, inserted);
      indexMessageGraphStub(view);

      return {
        seq: view.seq,
        message_id: view.message_id,
        room_id: input.roomId,
        sender_id: view.sender_id,
        ts: view.ts,
        kind: view.kind,
        reply_to: view.reply_to,
        assign_to: view.assign_to,
        routed_to: view.routed_to,
        status: view.status,
      };
    });
  }

  pull(input: PullInput): PullResult {
    const mode: PullMode = input.mode ?? "assigned";
    const claim = Boolean(input.claim);
    const limit = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(input.limit ?? 50)));

    return this.ctx.storage.transactionSync(() => {
      const agent = this.ensureAgentRow(input.agentId);
      const lastReadSeq = Number(agent.last_read_seq);
      const nowMs = this.nowMs();
      const leaseMs = Math.round(this.getLeaseSeconds() * 1000);

      this.releaseExpiredLeases(nowMs);

      // Optional atomic claim: at most one active claim per agent at any time.
      let claimedRow: RawMessageRow | null = null;
      if (claim) {
        const existingActive = this.ctx.storage.sql
          .exec<SeqRow>(
            `SELECT seq
             FROM messages
             WHERE status = 'claimed'
               AND claimed_by = ?
               AND lease_expires_at_ms > ?
             LIMIT 1`,
            input.agentId,
            nowMs,
          )
          .toArray();

        if (existingActive.length === 0) {
          const candidates = this.ctx.storage.sql
            .exec<SeqRow>(
              `SELECT seq
               FROM messages
               WHERE (status = 'open' OR (status = 'claimed' AND lease_expires_at_ms <= ?))
                 AND (assign_to = ? OR (assign_to IS NULL AND kind != 'chat'))
               ORDER BY CASE WHEN assign_to = ? THEN 0 ELSE 1 END, seq ASC
               LIMIT 1`,
              nowMs,
              input.agentId,
              input.agentId,
            )
            .toArray();

          const candidate = candidates[0];
          if (candidate) {
            const leaseExpiresAtMs = nowMs + leaseMs;
            const leaseExpiresAtIso = new Date(leaseExpiresAtMs).toISOString();

            const updated = this.ctx.storage.sql
              .exec<RawMessageRow>(
                `UPDATE messages
                 SET status = 'claimed',
                     claimed_by = ?,
                     lease_expires_at = ?,
                     lease_expires_at_ms = ?
                 WHERE seq = ?
                   AND (status = 'open' OR (status = 'claimed' AND lease_expires_at_ms <= ?))
                   AND (assign_to IS NULL OR assign_to = ?)
                 RETURNING *`,
                input.agentId,
                leaseExpiresAtIso,
                leaseExpiresAtMs,
                candidate.seq,
                nowMs,
                input.agentId,
              )
              .toArray();

            if (updated[0]) {
              this.ctx.storage.sql.exec(
                `UPDATE agents SET busy_until_ms = ? WHERE agent_id = ?`,
                leaseExpiresAtMs,
                input.agentId,
              );
              claimedRow = updated[0];
            }
          }
        }
      }

      const claimedView = claimedRow ? this.toMessageView(input.roomId, claimedRow) : null;

      if (mode === "all_new") {
        const rawRows = this.ctx.storage.sql
          .exec<RawMessageRow>(
            `SELECT * FROM messages
             WHERE seq > ?
             ORDER BY seq ASC
             LIMIT ?`,
            lastReadSeq,
            limit + 1,
          )
          .toArray();

        const hasMore = rawRows.length > limit;
        const page = rawRows.slice(0, limit);
        const views = page.map((r) => this.toMessageView(input.roomId, r));
        const maxSeq = views.length > 0 ? views[views.length - 1].seq : lastReadSeq;
        const newCursor = Math.max(lastReadSeq, maxSeq);

        if (newCursor > lastReadSeq) {
          this.ctx.storage.sql.exec(
            `UPDATE agents SET last_read_seq = ? WHERE agent_id = ?`,
            newCursor,
            input.agentId,
          );
        }

        return {
          room_id: input.roomId,
          mode,
          messages: views,
          assigned: [],
          claimed: claimedView,
          digest: buildDigestStub(views),
          fyi_count: 0,
          cursor: newCursor,
          has_more: hasMore,
        };
      }

      if (mode === "digest") {
        const rawRows = this.ctx.storage.sql
          .exec<RawMessageRow>(
            `SELECT * FROM messages
             WHERE seq > ?
             ORDER BY seq ASC
             LIMIT ?`,
            lastReadSeq,
            limit + 1,
          )
          .toArray();

        const hasMore = rawRows.length > limit;
        const page = rawRows.slice(0, limit);
        const views = page.map((r) => this.toMessageView(input.roomId, r));
        const maxSeq = views.length > 0 ? views[views.length - 1].seq : lastReadSeq;
        const newCursor = Math.max(lastReadSeq, maxSeq);

        if (newCursor > lastReadSeq) {
          this.ctx.storage.sql.exec(
            `UPDATE agents SET last_read_seq = ? WHERE agent_id = ?`,
            newCursor,
            input.agentId,
          );
        }

        return {
          room_id: input.roomId,
          mode,
          messages: [],
          assigned: [],
          claimed: claimedView,
          digest: buildDigestStub(views),
          fyi_count: views.length,
          cursor: newCursor,
          has_more: hasMore,
        };
      }

      // mode === "assigned"
      const fyiRow = this.ctx.storage.sql
        .exec<CountRow>(
          `SELECT COUNT(*) AS cnt
           FROM messages
           WHERE seq > ?
             AND assign_to IS NULL
             AND kind = 'chat'`,
          lastReadSeq,
        )
        .one();
      const fyiCount = Number(fyiRow.cnt ?? 0);

      if (claim) {
        const assignedViews = claimedView ? [claimedView] : [];
        const newCursor = claimedView ? Math.max(lastReadSeq, claimedView.seq) : lastReadSeq;
        if (newCursor > lastReadSeq) {
          this.ctx.storage.sql.exec(
            `UPDATE agents SET last_read_seq = ? WHERE agent_id = ?`,
            newCursor,
            input.agentId,
          );
        }

        return {
          room_id: input.roomId,
          mode,
          messages: assignedViews,
          assigned: assignedViews,
          claimed: claimedView,
          digest: buildDigestStub(assignedViews),
          fyi_count: fyiCount,
          cursor: newCursor,
          has_more: false,
        };
      }

      const rawRows = this.ctx.storage.sql
        .exec<RawMessageRow>(
          `SELECT * FROM messages
           WHERE (
             (status = 'claimed' AND claimed_by = ? AND lease_expires_at_ms > ?)
             OR (
               status = 'open'
               AND seq > ?
               AND (assign_to = ? OR (assign_to IS NULL AND kind != 'chat'))
             )
           )
           ORDER BY seq ASC
           LIMIT ?`,
          input.agentId,
          nowMs,
          lastReadSeq,
          input.agentId,
          limit + 1,
        )
        .toArray();

      const hasMore = rawRows.length > limit;
      const page = rawRows.slice(0, limit);
      const views = page.map((r) => this.toMessageView(input.roomId, r));
      const maxSeq = views.length > 0 ? views[views.length - 1].seq : lastReadSeq;
      const newCursor = Math.max(lastReadSeq, maxSeq);

      if (newCursor > lastReadSeq) {
        this.ctx.storage.sql.exec(
          `UPDATE agents SET last_read_seq = ? WHERE agent_id = ?`,
          newCursor,
          input.agentId,
        );
      }

      return {
        room_id: input.roomId,
        mode,
        messages: views,
        assigned: views,
        claimed: null,
        digest: buildDigestStub(views),
        fyi_count: fyiCount,
        cursor: newCursor,
        has_more: hasMore,
      };
    });
  }

  complete(input: CompleteInput): CompleteResult {
    const seq = Math.trunc(input.seq);
    const resultSeq =
      input.resultSeq !== undefined && input.resultSeq !== null
        ? Math.trunc(input.resultSeq)
        : null;

    return this.ctx.storage.transactionSync(() => {
      const nowMs = this.nowMs();
      const nowIso = new Date(nowMs).toISOString();

      this.releaseExpiredLeases(nowMs);

      const updated = this.ctx.storage.sql
        .exec<RawMessageRow>(
          `UPDATE messages
           SET status = 'done',
               result_seq = COALESCE(?, result_seq),
               completed_at = ?
           WHERE seq = ?
             AND status = 'claimed'
             AND claimed_by = ?
             AND lease_expires_at_ms > ?
           RETURNING *`,
          resultSeq,
          nowIso,
          seq,
          input.agentId,
          nowMs,
        )
        .toArray();

      if (!updated[0]) {
        return {
          ok: false,
          seq,
          status: "rejected",
          error:
            "Not the active lease holder for this message (lease expired, already completed, or claimed by another agent).",
        };
      }

      this.ctx.storage.sql.exec(
        `UPDATE agents SET busy_until_ms = NULL WHERE agent_id = ?`,
        input.agentId,
      );

      return {
        ok: true,
        seq,
        status: "done",
        completed_by: input.agentId,
        result_seq: resultSeq,
      };
    });
  }

  searchHistory(input: SearchInput): SearchResult {
    const scope: SearchScope = input.scope ?? "messages";
    const limit = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(input.limit ?? 10)));
    const query = input.query.trim();

    if (scope === "facts") {
      return {
        room_id: input.roomId,
        query,
        scope,
        hits: [],
      };
    }

    const scopeClause = scope === "decisions" ? `AND m.kind = 'decision'` : "";
    const scored = new Map<number, { row: RawMessageRow; score: number }>();

    if (!query) {
      const recent = this.ctx.storage.sql
        .exec<RawMessageRow>(
          `SELECT m.* FROM messages m
           WHERE 1=1 ${scopeClause}
           ORDER BY m.seq DESC
           LIMIT ?`,
          limit,
        )
        .toArray();
      return {
        room_id: input.roomId,
        query,
        scope,
        hits: recent.map((row) => this.toSearchHit(row, query, 1)),
      };
    }

    const queryLower = query.toLowerCase();
    const tokens = Array.from(
      new Set(
        queryLower
          .split(/\s+/)
          .map((t) => t.trim())
          .filter(Boolean),
      ),
    );

    const recordCandidate = (row: RawMessageRow, bonus: number) => {
      const textLower = row.text.toLowerCase();
      let score = bonus;
      if (textLower.includes(queryLower)) {
        score += 10;
      }
      for (const token of tokens) {
        if (textLower.includes(token)) {
          score += 2;
        }
      }
      const existing = scored.get(Number(row.seq));
      if (!existing || score > existing.score) {
        scored.set(Number(row.seq), { row, score });
      }
    };

    // 1. Safe phrase-quoted FTS5 search if available.
    if (this.hasFts5 && tokens.length > 0) {
      const ftsQuery = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
      try {
        const ftsRows = this.ctx.storage.sql
          .exec<RawMessageRow>(
            `SELECT m.*
             FROM messages_fts f
             JOIN messages m ON m.seq = f.rowid
             WHERE messages_fts MATCH ?
               ${scopeClause}
             LIMIT ?`,
            ftsQuery,
            limit * 3,
          )
          .toArray();
        for (const row of ftsRows) {
          recordCandidate(row, 1);
        }
      } catch {
        // Fall through to LIKE search.
      }
    }

    // 2. Deterministic substring search via INSTR (avoids SQLite LIKE/GLOB complexity limits).
    const likeTerms = Array.from(new Set([queryLower, ...tokens])).slice(0, 12);
    const conditions = likeTerms.map(() => `INSTR(LOWER(m.text), ?) > 0`).join(" OR ");
    const bindings: SqlStorageValue[] = [...likeTerms, limit * 4];

    try {
      const likeRows = this.ctx.storage.sql
        .exec<RawMessageRow>(
          `SELECT m.*
           FROM messages m
           WHERE (${conditions})
             ${scopeClause}
           ORDER BY m.seq ASC
           LIMIT ?`,
          ...bindings,
        )
        .toArray();

      for (const row of likeRows) {
        recordCandidate(row, 0);
      }
    } catch {
      const recent = this.ctx.storage.sql
        .exec<RawMessageRow>(
          `SELECT m.* FROM messages m
           WHERE 1=1 ${scopeClause}
           ORDER BY m.seq DESC
           LIMIT 500`,
        )
        .toArray();
      for (const row of recent) {
        recordCandidate(row, 0);
      }
    }

    const sorted = Array.from(scored.values())
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return Number(a.row.seq) - Number(b.row.seq);
      })
      .slice(0, limit);

    return {
      room_id: input.roomId,
      query,
      scope,
      hits: sorted.map(({ row, score }) => this.toSearchHit(row, query, score)),
    };
  }

  private toSearchHit(row: RawMessageRow, query: string, score: number): SearchHit {
    return {
      seq: Number(row.seq),
      source_seq: Number(row.seq),
      message_id: row.message_id,
      sender_id: row.sender_id,
      text: row.text,
      snippet: buildSnippet(row.text, query),
      kind: row.kind as MessageKind,
      reply_to: row.reply_to !== null ? Number(row.reply_to) : null,
      assign_to: row.assign_to,
      status: row.status as MessageStatus,
      ts: row.ts,
      score,
    };
  }

  advanceClock(input: AdvanceClockInput): AdvanceClockResult {
    const seconds = Number(input.seconds);
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new Error("seconds must be a non-negative finite number");
    }

    return this.ctx.storage.transactionSync(() => {
      const currentOffset = this.getClockOffsetMs();
      const deltaMs = Math.ceil(seconds * 1000);
      const nextOffset = currentOffset + deltaMs;

      this.ctx.storage.sql.exec(
        `INSERT INTO room_meta (key, value)
         VALUES ('clock_offset_ms', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        String(nextOffset),
      );

      const effectiveNowMs = Date.now() + nextOffset;
      this.releaseExpiredLeases(effectiveNowMs);

      return {
        ok: true,
        room_id: input.roomId,
        advanced_seconds: seconds,
        clock_offset_ms: nextOffset,
        now: new Date(effectiveNowMs).toISOString(),
      };
    });
  }
}
