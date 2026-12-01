// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import type { Env } from "../../types.js";
import { vakaCacheGetJson, vakaCachePutJson } from "./cache.js";
import { vakaFetch } from "./client.js";

const RESERVATION_RESULT = "reservationResult";

type VakaWebhook = {
  id?: string;
  name?: string | null;
  url?: string | null;
  eventTypes?: string[] | null;
  enabled?: boolean | null;
};

type WebhooksResponse = { webhooks?: VakaWebhook[] };

export const buildVakaApiWebhookUrl = (baseOrigin: string): string => {
  const origin = String(baseOrigin || "").replace(/\/$/, "");
  return `${origin}/api/integrations/vaka/api-webhook`;
};

export const listVakaApiWebhooks = async (env: Env, apiKey: string): Promise<VakaWebhook[]> => {
  const result = await vakaFetch<WebhooksResponse>(env, `/v1/webhooks`, { apiKey });
  if (!result.ok) {
    throw new Error(`vaka_webhooks_list_failed:${result.status}`);
  }
  return Array.isArray(result.data?.webhooks) ? result.data.webhooks : [];
};

/**
 * Ensure an API webhook exists for reservationResult → our /api-webhook URL.
 * App-webhook (portal) is NOT enough for create/cancel confirmation.
 */
export const ensureReservationResultWebhook = async (
  env: Env,
  apiKey: string,
  callbackUrl: string
): Promise<{ ok: true; webhookId?: string; created: boolean; updated: boolean } | { ok: false; error: string }> => {
  const url = String(callbackUrl || "").trim();
  if (!url.startsWith("https://")) {
    return { ok: false, error: "api_webhook_url_must_be_https" };
  }

  let existing: VakaWebhook[];
  try {
    existing = await listVakaApiWebhooks(env, apiKey);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, error: detail };
  }

  const match = existing.find((hook) =>
    (hook.eventTypes || []).map(String).includes(RESERVATION_RESULT)
  );

  const body = {
    name: "Bokningsportal reservationResult",
    url,
    eventTypes: [RESERVATION_RESULT],
    enabled: true,
  };

  if (match?.id) {
    const sameUrl = String(match.url || "").trim() === url && match.enabled !== false;
    if (sameUrl) {
      return { ok: true, webhookId: match.id, created: false, updated: false };
    }
    const updated = await vakaFetch(env, `/v1/webhooks/${encodeURIComponent(match.id)}`, {
      method: "PUT",
      apiKey,
      body,
    });
    if (!updated.ok) {
      return { ok: false, error: `vaka_webhook_update_failed:${updated.status}` };
    }
    return { ok: true, webhookId: match.id, created: false, updated: true };
  }

  const created = await vakaFetch<VakaWebhook>(env, `/v1/webhooks`, {
    method: "POST",
    apiKey,
    body,
  });
  if (!created.ok) {
    return { ok: false, error: `vaka_webhook_create_failed:${created.status}` };
  }
  return {
    ok: true,
    webhookId: String((created.data as VakaWebhook)?.id || "").trim() || undefined,
    created: true,
    updated: false,
  };
};

export type VakaApiWebhookReceipt = {
  at: string;
  correlationId: string;
  succeeded: boolean;
  reservationId?: string;
  error?: string;
};

export const rememberApiWebhookReceipt = async (env: Env, tenantId: string, receipt: VakaApiWebhookReceipt) => {
  if (!tenantId) return;
  await vakaCachePutJson(env, `webhook-last:${tenantId}`, receipt, 60 * 60 * 24 * 7);
};

export const getApiWebhookReceipt = async (env: Env, tenantId: string) =>
  vakaCacheGetJson<VakaApiWebhookReceipt>(env, `webhook-last:${tenantId}`);

/** Per-isolate memo so create/cancel does not hit GET/POST webhooks on every request. */
const ensuredByTenant = new Map<string, { url: string; atMs: number }>();
const ENSURE_MEMO_MS = 10 * 60_000;

export const ensureReservationResultWebhookMemoized = async (
  env: Env,
  tenantId: string,
  apiKey: string,
  callbackUrl: string
) => {
  const now = Date.now();
  const prev = ensuredByTenant.get(tenantId);
  if (prev && prev.url === callbackUrl && now - prev.atMs < ENSURE_MEMO_MS) {
    return { ok: true as const, webhookId: undefined, created: false, updated: false, skipped: true };
  }
  const result = await ensureReservationResultWebhook(env, apiKey, callbackUrl);
  if (result.ok) {
    ensuredByTenant.set(tenantId, { url: callbackUrl, atMs: now });
  }
  return result.ok ? { ...result, skipped: false } : result;
};

export const resolvePublicOrigin = (request: Request, env: Env): string => {
  const configured = String(env.FRONTEND_BASE_URL || "").trim();
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      /* fall through */
    }
  }
  return new URL(request.url).origin;
};
