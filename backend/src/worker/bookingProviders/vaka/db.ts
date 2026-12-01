// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import type { D1Database, Env } from "../../types.js";
import { normalizeOrganisationNumber } from "./orgNumber.js";

export type TenantVakaIntegration = {
  tenant_id: string;
  api_key: string;
  approval_id: string;
  subscription_reference: string | null;
  organisation_number: string;
  device_id: string | null;
  customer_name: string | null;
  initiated_by: string | null;
  status: string;
  connected_at: string;
  last_error: string | null;
};

export const getConnectedVakaIntegration = async (
  db: D1Database,
  tenantId: string
): Promise<TenantVakaIntegration | null> => {
  const row = (await db
    .prepare(
      `SELECT * FROM tenant_vaka_integrations
       WHERE tenant_id = ? AND status = 'connected'
       LIMIT 1`
    )
    .bind(tenantId)
    .first()) as TenantVakaIntegration | null;
  return row || null;
};

export const getVakaIntegrationStatus = async (db: D1Database, tenantId: string) => {
  const row = (await db
    .prepare(`SELECT * FROM tenant_vaka_integrations WHERE tenant_id = ? LIMIT 1`)
    .bind(tenantId)
    .first()) as TenantVakaIntegration | null;
  return row;
};

export const upsertPendingSubscription = async (
  db: D1Database,
  input: {
    organisationNumber: string;
    approvalId: string;
    subscriptionReference?: string;
    apiKey: string;
    customerName?: string;
    initiatedBy?: string;
  }
) => {
  const org = normalizeOrganisationNumber(input.organisationNumber);
  const approvalId = String(input.approvalId || "").trim();
  if (!org) {
    throw new Error("organisation_number_required");
  }
  if (!approvalId) {
    throw new Error("approval_id_required");
  }
  await db
    .prepare(
      `INSERT INTO vaka_subscription_pending
         (approval_id, organisation_number, subscription_reference, api_key, customer_name, initiated_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(approval_id) DO UPDATE SET
         organisation_number = excluded.organisation_number,
         subscription_reference = excluded.subscription_reference,
         api_key = excluded.api_key,
         customer_name = excluded.customer_name,
         initiated_by = excluded.initiated_by,
         created_at = datetime('now')`
    )
    .bind(
      approvalId,
      org,
      input.subscriptionReference || null,
      input.apiKey,
      input.customerName || null,
      input.initiatedBy || null
    )
    .run();
};

export const deletePendingByApproval = async (db: D1Database, approvalId: string) => {
  const id = String(approvalId || "").trim();
  if (!id) return;
  await db.prepare(`DELETE FROM vaka_subscription_pending WHERE approval_id = ?`).bind(id).run();
};

export const claimPendingByApprovalId = async (
  env: Env,
  tenantId: string,
  approvalIdRaw: string
): Promise<{ ok: true; integration: TenantVakaIntegration } | { ok: false; error: string }> => {
  const approvalId = String(approvalIdRaw || "").trim();
  if (!approvalId) {
    return { ok: false, error: "approval_id_required" };
  }
  const pending = (await env.DB
    .prepare(`SELECT * FROM vaka_subscription_pending WHERE approval_id = ? LIMIT 1`)
    .bind(approvalId)
    .first()) as any;
  if (!pending) {
    return { ok: false, error: "pending_not_found" };
  }
  const org = normalizeOrganisationNumber(String(pending.organisation_number || ""));
  if (!org) {
    return { ok: false, error: "pending_missing_organisation" };
  }

  const existingOtherOrg = (await env.DB
    .prepare(
      `SELECT tenant_id FROM tenant_vaka_integrations
       WHERE organisation_number = ? AND status = 'connected' AND tenant_id != ?
       LIMIT 1`
    )
    .bind(org, tenantId)
    .first()) as any;
  if (existingOtherOrg) {
    return { ok: false, error: "organisation_already_connected" };
  }

  const existingOtherApproval = (await env.DB
    .prepare(
      `SELECT tenant_id FROM tenant_vaka_integrations
       WHERE approval_id = ? AND status = 'connected' AND tenant_id != ?
       LIMIT 1`
    )
    .bind(approvalId, tenantId)
    .first()) as any;
  if (existingOtherApproval) {
    return { ok: false, error: "approval_already_connected" };
  }

  await env.DB
    .prepare(
      `INSERT INTO tenant_vaka_integrations
         (tenant_id, api_key, approval_id, subscription_reference, organisation_number,
          device_id, customer_name, initiated_by, status, connected_at, last_error)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'connected', datetime('now'), NULL)
       ON CONFLICT(tenant_id) DO UPDATE SET
         api_key = excluded.api_key,
         approval_id = excluded.approval_id,
         subscription_reference = excluded.subscription_reference,
         organisation_number = excluded.organisation_number,
         customer_name = excluded.customer_name,
         initiated_by = excluded.initiated_by,
         status = 'connected',
         connected_at = datetime('now'),
         last_error = NULL`
    )
    .bind(
      tenantId,
      pending.api_key,
      pending.approval_id,
      pending.subscription_reference || null,
      org,
      pending.customer_name || null,
      pending.initiated_by || null
    )
    .run();

  await deletePendingByApproval(env.DB, approvalId);
  const integration = await getConnectedVakaIntegration(env.DB, tenantId);
  if (!integration) {
    return { ok: false, error: "claim_failed" };
  }
  return { ok: true, integration };
};

export const disableVakaIntegration = async (db: D1Database, tenantId: string) => {
  await db
    .prepare(
      `UPDATE tenant_vaka_integrations
       SET status = 'disabled', last_error = NULL
       WHERE tenant_id = ?`
    )
    .bind(tenantId)
    .run();
};

export const disableVakaIntegrationByApproval = async (db: D1Database, approvalId: string) => {
  await db
    .prepare(
      `UPDATE tenant_vaka_integrations
       SET status = 'disabled'
       WHERE approval_id = ?`
    )
    .bind(approvalId)
    .run();
  await deletePendingByApproval(db, approvalId);
};

export const setVakaDeviceId = async (db: D1Database, tenantId: string, deviceId: string) => {
  await db
    .prepare(`UPDATE tenant_vaka_integrations SET device_id = ? WHERE tenant_id = ?`)
    .bind(deviceId, tenantId)
    .run();
};
