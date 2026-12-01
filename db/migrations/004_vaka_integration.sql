-- Copyright (C) 2026 embsign AB
-- SPDX-License-Identifier: AGPL-3.0-only

-- VAKA Online: tenant connection, pending subscriptions, write-status (+ retention indexes).

CREATE TABLE IF NOT EXISTS tenant_vaka_integrations (
  tenant_id TEXT PRIMARY KEY,
  api_key TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  subscription_reference TEXT,
  organisation_number TEXT NOT NULL,
  device_id TEXT,
  customer_name TEXT,
  initiated_by TEXT,
  status TEXT NOT NULL DEFAULT 'connected',
  connected_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_error TEXT,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tenant_vaka_org
  ON tenant_vaka_integrations(organisation_number)
  WHERE status = 'connected';

CREATE UNIQUE INDEX IF NOT EXISTS idx_tenant_vaka_approval
  ON tenant_vaka_integrations(approval_id)
  WHERE status = 'connected';

CREATE TABLE IF NOT EXISTS vaka_subscription_pending (
  approval_id TEXT PRIMARY KEY,
  organisation_number TEXT NOT NULL,
  subscription_reference TEXT,
  api_key TEXT NOT NULL,
  customer_name TEXT,
  initiated_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vaka_pending_org
  ON vaka_subscription_pending(organisation_number);

CREATE TABLE IF NOT EXISTS vaka_write_status (
  correlation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  reservation_id TEXT,
  error TEXT,
  resource_id TEXT,
  start_time TEXT,
  end_time TEXT,
  vaka_user_id TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_vaka_write_status_tenant_status
  ON vaka_write_status (tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_vaka_write_status_status_updated
  ON vaka_write_status (status, updated_at);

CREATE INDEX IF NOT EXISTS idx_vaka_write_status_status_created
  ON vaka_write_status (status, created_at_ms);
