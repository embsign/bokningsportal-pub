// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import type { Env } from "../../types.js";
import { bumpTenantLastChanged } from "../../tenantEtag.js";
import { rememberApiWebhookReceipt } from "./apiWebhooks.js";
import { getWriteStatusRecord, putWriteStatus } from "./cache.js";
import { generateVakaApiKey, setVakaSubscriptionState } from "./client.js";
import {
  disableVakaIntegrationByApproval,
  upsertPendingSubscription,
} from "./db.js";
import { normalizeOrganisationNumber } from "./orgNumber.js";

type AppWebhookEnvelope = {
  id?: string;
  correlationId?: string;
  dataType?: string;
  data?: Record<string, unknown>;
  timestamp?: string;
};

type ApiWebhookReservationResult = {
  succeded?: boolean;
  succeeded?: boolean;
  errorCode?: number | null;
  errorDescription?: string | null;
  data?: { reservationId?: string };
  correlationId?: string;
};

export const handleVakaAppWebhook = async (request: Request, env: Env): Promise<Response> => {
  const payload = (await request.json().catch(() => null)) as AppWebhookEnvelope | null;
  if (!payload || typeof payload !== "object") {
    return new Response(JSON.stringify({ error: "invalid_payload" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const dataType = String(payload.dataType || "").trim();
  const data = (payload.data || {}) as Record<string, unknown>;

  if (dataType === "AppSubscriptionRequest") {
    const approvalId = String(data.approvalId || "").trim();
    const orgRaw = String(data.customerOrganisationNumber || "").trim();
    const org = normalizeOrganisationNumber(orgRaw);
    const customerName = String(data.customerName || "").trim() || undefined;
    if (!approvalId) {
      return new Response(JSON.stringify({ error: "missing_approval_id" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    try {
      if (!org) {
        // Need an API key to reject — generate then reject.
        const apiKey = await generateVakaApiKey(env, approvalId);
        await setVakaSubscriptionState(
          env,
          approvalId,
          apiKey,
          "Rejected",
          "Organisation number is required to connect Bokningsportal"
        );
        return new Response(JSON.stringify({ ok: true, rejected: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const apiKey = await generateVakaApiKey(env, approvalId);
      await setVakaSubscriptionState(env, approvalId, apiKey, "Approved");
      await upsertPendingSubscription(env.DB, {
        organisationNumber: org,
        approvalId,
        subscriptionReference: String(data.reference || "").trim() || undefined,
        apiKey,
        customerName,
        initiatedBy: String(data.initiatedBy || "").trim() || undefined,
      });
      return new Response(JSON.stringify({ ok: true, approved: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error("VAKA AppSubscriptionRequest failed", detail);
      return new Response(JSON.stringify({ error: "subscription_handling_failed", detail }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  if (dataType === "AppSubscriptionCancellation") {
    const approvalId = String(data.approvalId || "").trim();
    if (approvalId) {
      await disableVakaIntegrationByApproval(env.DB, approvalId);
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Entity events: optional cache hints — acknowledge.
  return new Response(JSON.stringify({ ok: true, ignored: dataType || "unknown" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};

/** API webhook for reservationResult (create/cancel completion). */
export const handleVakaApiWebhook = async (request: Request, env: Env): Promise<Response> => {
  const payload = (await request.json().catch(() => null)) as
    | (ApiWebhookReservationResult & { correlationId?: string; dataType?: string })
    | null;
  if (!payload || typeof payload !== "object") {
    return new Response(JSON.stringify({ error: "invalid_payload" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Support VAKA API webhook envelope (correlationId + eventData), app-style dataType/data, and flat bodies.
  const correlationId = String(
    payload.correlationId || (payload as any).id || ""
  ).trim();
  const raw = payload as any;
  const resultBody = (raw.eventData && typeof raw.eventData === "object"
    ? raw.eventData
    : raw.dataType
      ? raw.data
      : payload) as ApiWebhookReservationResult;
  const succeeded = Boolean(resultBody?.succeded ?? resultBody?.succeeded);
  const reservationId = String(resultBody?.data?.reservationId || "").trim();
  const errorDescription = String(resultBody?.errorDescription || "").trim();

  if (!correlationId) {
    return new Response(JSON.stringify({ ok: true, ignored: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Fast path for GUI poll: store terminal status keyed by correlationId (write_id).
  const existing = await getWriteStatusRecord(env, correlationId);
  if (existing) {
    // Do not regress a terminal status if VAKA retries the webhook.
    if (existing.status === "pending") {
      await putWriteStatus(env, correlationId, {
        ...existing,
        status: succeeded ? "succeeded" : "failed",
        reservationId: reservationId || existing.reservationId,
        error: succeeded ? undefined : errorDescription || "vaka_operation_failed",
      });
      // Succeeded or failed: Axema may have diverged; invalidate client ETag either way.
      if (existing.tenantId) {
        await bumpTenantLastChanged(env.DB, existing.tenantId);
      }
    }
    if (existing.tenantId) {
      await rememberApiWebhookReceipt(env, existing.tenantId, {
        at: new Date().toISOString(),
        correlationId,
        succeeded,
        reservationId: reservationId || undefined,
        error: succeeded ? undefined : errorDescription || undefined,
      });
    }
  } else {
    await putWriteStatus(env, correlationId, {
      tenantId: "",
      kind: "create",
      status: succeeded ? "succeeded" : "failed",
      reservationId: reservationId || undefined,
      error: succeeded ? undefined : errorDescription || "vaka_operation_failed",
      createdAt: Date.now(),
    });
  }

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};
