// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import type { Env, KVNamespace } from "../../types.js";

const DEFAULT_TTL_SECONDS = 60;
/** Client/server should treat writes older than this as timed out. */
export const WRITE_PENDING_MAX_MS = 90_000;
/** Keep terminal write-status rows long enough for late polls, then delete. */
export const WRITE_STATUS_TERMINAL_RETENTION_MS = 2 * 60 * 60 * 1000;
/** Drop abandoned pending rows that never reached a terminal status. */
export const WRITE_STATUS_STALE_PENDING_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Throttle opportunistic D1 cleanup per isolate. */
const WRITE_STATUS_PURGE_INTERVAL_MS = 5 * 60 * 1000;

const kv = (env: Env): KVNamespace | null => env.VAKA_CACHE_KV || null;

export const vakaCacheGet = async (env: Env, key: string): Promise<string | null> => {
  const store = kv(env);
  if (!store) return null;
  return store.get(`v1:vaka:${key}`);
};

export const vakaCacheGetJson = async <T>(env: Env, key: string): Promise<T | null> => {
  const raw = await vakaCacheGet(env, key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

export const vakaCachePut = async (
  env: Env,
  key: string,
  value: string,
  ttlSeconds = DEFAULT_TTL_SECONDS
): Promise<void> => {
  const store = kv(env);
  if (!store) return;
  try {
    await store.put(`v1:vaka:${key}`, value, { expirationTtl: Math.max(5, ttlSeconds) });
  } catch (err) {
    // Free/preview KV daily write caps must not break bookings — memory/short TTLs still help.
    console.warn("VAKA cache put skipped", key, err instanceof Error ? err.message : err);
  }
};

export const vakaCachePutJson = async (
  env: Env,
  key: string,
  value: unknown,
  ttlSeconds = DEFAULT_TTL_SECONDS
): Promise<void> => {
  await vakaCachePut(env, key, JSON.stringify(value), ttlSeconds);
};

export const vakaCacheDelete = async (env: Env, key: string): Promise<void> => {
  const store = kv(env);
  if (!store) return;
  try {
    await store.delete(`v1:vaka:${key}`);
  } catch (err) {
    console.warn("VAKA cache delete skipped", key, err instanceof Error ? err.message : err);
  }
};

export type VakaWriteRecord = {
  tenantId: string;
  kind: "create" | "cancel";
  status: "pending" | "succeeded" | "failed";
  reservationId?: string;
  error?: string;
  resourceId?: string;
  startTime?: string;
  endTime?: string;
  vakaUserId?: string;
  createdAt?: number;
};

/** Same-isolate overlay so webhook→poll is immediate even before D1/KV visibility. */
const writeStatusMemory = new Map<string, VakaWriteRecord>();

const mapWriteRow = (row: any): VakaWriteRecord => ({
  tenantId: String(row.tenant_id || ""),
  kind: row.kind === "cancel" ? "cancel" : "create",
  status: row.status === "succeeded" || row.status === "failed" ? row.status : "pending",
  reservationId: row.reservation_id || undefined,
  error: row.error || undefined,
  resourceId: row.resource_id || undefined,
  startTime: row.start_time || undefined,
  endTime: row.end_time || undefined,
  vakaUserId: row.vaka_user_id || undefined,
  createdAt: Number(row.created_at_ms || 0) || undefined,
});

const isTerminalWriteStatus = (status: string | undefined | null) =>
  status === "succeeded" || status === "failed";

export const putWriteStatus = async (env: Env, correlationId: string, record: VakaWriteRecord) => {
  const id = String(correlationId || "").trim();
  if (!id) return;

  // Never regress terminal → pending in-memory (webhook can beat create's pending put).
  const existingMem = writeStatusMemory.get(id);
  if (existingMem && isTerminalWriteStatus(existingMem.status) && record.status === "pending") {
    writeStatusMemory.set(id, {
      ...record,
      ...existingMem,
      status: existingMem.status,
      reservationId: existingMem.reservationId || record.reservationId,
      error: existingMem.error || record.error,
      tenantId: existingMem.tenantId || record.tenantId,
      createdAt: existingMem.createdAt || record.createdAt,
    });
  } else {
    writeStatusMemory.set(id, record);
  }

  try {
    await env.DB.prepare(
      `INSERT INTO vaka_write_status
         (correlation_id, tenant_id, kind, status, reservation_id, error, resource_id,
          start_time, end_time, vaka_user_id, created_at_ms, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(correlation_id) DO UPDATE SET
         tenant_id = CASE
           WHEN excluded.tenant_id != '' THEN excluded.tenant_id
           ELSE vaka_write_status.tenant_id
         END,
         kind = excluded.kind,
         status = CASE
           WHEN vaka_write_status.status IN ('succeeded', 'failed') AND excluded.status = 'pending'
             THEN vaka_write_status.status
           ELSE excluded.status
         END,
         reservation_id = CASE
           WHEN vaka_write_status.status IN ('succeeded', 'failed') AND excluded.status = 'pending'
             THEN vaka_write_status.reservation_id
           ELSE COALESCE(excluded.reservation_id, vaka_write_status.reservation_id)
         END,
         error = CASE
           WHEN vaka_write_status.status IN ('succeeded', 'failed') AND excluded.status = 'pending'
             THEN vaka_write_status.error
           ELSE excluded.error
         END,
         resource_id = COALESCE(excluded.resource_id, vaka_write_status.resource_id),
         start_time = COALESCE(excluded.start_time, vaka_write_status.start_time),
         end_time = COALESCE(excluded.end_time, vaka_write_status.end_time),
         vaka_user_id = COALESCE(excluded.vaka_user_id, vaka_write_status.vaka_user_id),
         created_at_ms = CASE
           WHEN vaka_write_status.created_at_ms IS NOT NULL AND vaka_write_status.created_at_ms > 0
             THEN vaka_write_status.created_at_ms
           ELSE excluded.created_at_ms
         END,
         updated_at = datetime('now')`
    )
      .bind(
        id,
        record.tenantId || "",
        record.kind,
        record.status,
        record.reservationId || null,
        record.error || null,
        record.resourceId || null,
        record.startTime || null,
        record.endTime || null,
        record.vakaUserId || null,
        Number(record.createdAt || Date.now())
      )
      .run();
  } catch (err) {
    console.error("VAKA write-status D1 put failed", err);
  }

  // Re-read winner from D1 so isolate memory matches (webhook vs create race).
  try {
    const row = await env.DB.prepare(`SELECT * FROM vaka_write_status WHERE correlation_id = ? LIMIT 1`)
      .bind(id)
      .first();
    if (row) {
      writeStatusMemory.set(id, mapWriteRow(row));
    }
  } catch (err) {
    console.error("VAKA write-status D1 re-read failed", err);
  }
  // Best-effort retention: terminal rows are short-lived; don't grow the table forever.
  await maybePurgeWriteStatus(env);
};

let lastWriteStatusPurgeAtMs = 0;

const pruneWriteStatusMemory = (nowMs: number) => {
  for (const [key, value] of writeStatusMemory.entries()) {
    const createdAt = Number(value.createdAt || 0);
    if (!createdAt) continue;
    const maxAge = isTerminalWriteStatus(value.status)
      ? WRITE_STATUS_TERMINAL_RETENTION_MS
      : WRITE_STATUS_STALE_PENDING_RETENTION_MS;
    if (nowMs - createdAt > maxAge) {
      writeStatusMemory.delete(key);
    }
  }
};

/** Delete finished/stale write-status rows. Safe to call often; internally throttled. */
export const maybePurgeWriteStatus = async (env: Env): Promise<void> => {
  const nowMs = Date.now();
  if (nowMs - lastWriteStatusPurgeAtMs < WRITE_STATUS_PURGE_INTERVAL_MS) {
    return;
  }
  lastWriteStatusPurgeAtMs = nowMs;
  pruneWriteStatusMemory(nowMs);

  const terminalCutoffSql = new Date(nowMs - WRITE_STATUS_TERMINAL_RETENTION_MS)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d{3}Z$/, "");
  const pendingCutoffMs = nowMs - WRITE_STATUS_STALE_PENDING_RETENTION_MS;

  try {
    await env.DB.prepare(
      `DELETE FROM vaka_write_status
       WHERE status IN ('succeeded', 'failed')
         AND updated_at < ?`
    )
      .bind(terminalCutoffSql)
      .run();
    await env.DB.prepare(
      `DELETE FROM vaka_write_status
       WHERE status = 'pending'
         AND created_at_ms > 0
         AND created_at_ms < ?`
    )
      .bind(pendingCutoffMs)
      .run();
  } catch (err) {
    console.warn("VAKA write-status purge skipped", err instanceof Error ? err.message : err);
  }
};

export const getWriteStatusRecord = async (
  env: Env,
  correlationId: string
): Promise<VakaWriteRecord | null> => {
  const id = String(correlationId || "").trim();
  if (!id) return null;
  const mem = writeStatusMemory.get(id);
  // Terminal memory is authoritative for this isolate.
  if (mem && isTerminalWriteStatus(mem.status)) {
    return mem;
  }

  // While pending (or missing memory), always check D1 so webhook updates from
  // other isolates are visible and cannot be masked by sticky pending memory.
  try {
    const row = await env.DB.prepare(`SELECT * FROM vaka_write_status WHERE correlation_id = ? LIMIT 1`)
      .bind(id)
      .first();
    if (row) {
      const mapped = mapWriteRow(row);
      writeStatusMemory.set(id, mapped);
      return mapped;
    }
  } catch (err) {
    console.error("VAKA write-status D1 get failed", err);
  }

  return mem || null;
};
