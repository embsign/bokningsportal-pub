// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import type { Env } from "../../types.js";
import { vakaCacheGetJson, vakaCachePutJson } from "./cache.js";

const TOKEN_URL =
  "https://login.microsoftonline.com/9968fc31-c55a-484e-975f-36ed01948291/oauth2/v2.0/token";
const TOKEN_SCOPE = "api://46298672-5d4a-4a7e-8402-c1f0cc3366e3/.default";
const API_BASE = "https://api.vakaonline.se";
/** Axema can stall; bound every call so bootstrap/calendar cannot hang the Worker. */
export const VAKA_FETCH_TIMEOUT_MS = 12_000;

type CachedToken = { accessToken: string; expiresAtMs: number };

let memoryToken: CachedToken | null = null;

export const getVakaAccessToken = async (env: Env): Promise<string> => {
  const clientId = String(env.VAKA_CLIENT_ID || "").trim();
  const clientSecret = String(env.VAKA_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) {
    throw new Error("vaka_credentials_missing");
  }
  const now = Date.now();
  if (memoryToken && memoryToken.expiresAtMs > now + 30_000) {
    return memoryToken.accessToken;
  }
  const cached = await vakaCacheGetJson<CachedToken>(env, "oauth:token");
  if (cached && cached.expiresAtMs > now + 30_000) {
    memoryToken = cached;
    return cached.accessToken;
  }

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
    scope: TOKEN_SCOPE,
  });
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(VAKA_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    const errText = (await response.text().catch(() => "")).slice(0, 400);
    let azureHint = errText;
    try {
      const parsed = JSON.parse(errText) as { error?: string; error_description?: string };
      azureHint = [parsed.error, parsed.error_description].filter(Boolean).join(": ");
    } catch {
      /* keep raw */
    }
    throw new Error(`vaka_token_failed:${response.status}:${azureHint || "no_body"}`);
  }
  const payload = (await response.json()) as { access_token?: string; expires_in?: number };
  const accessToken = String(payload.access_token || "").trim();
  if (!accessToken) {
    throw new Error("vaka_token_empty");
  }
  const expiresIn = Number(payload.expires_in || 3600);
  const record: CachedToken = {
    accessToken,
    expiresAtMs: now + Math.max(60, expiresIn - 60) * 1000,
  };
  memoryToken = record;
  await vakaCachePutJson(env, "oauth:token", record, Math.max(60, expiresIn - 60));
  return accessToken;
};

export type VakaRequestOptions = {
  method?: string;
  apiKey: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  timeoutMs?: number;
};

export const vakaFetch = async <T = unknown>(
  env: Env,
  path: string,
  options: VakaRequestOptions
): Promise<{ ok: true; status: number; data: T } | { ok: false; status: number; data: unknown }> => {
  const token = await getVakaAccessToken(env);
  const url = new URL(path.startsWith("http") ? path : `${API_BASE}${path}`);
  if (options.query) {
    for (const [key, value] of Object.entries(options.query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "x-api-key": options.apiKey,
    Accept: "application/json",
  };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const timeoutMs = Math.max(1_000, Number(options.timeoutMs || VAKA_FETCH_TIMEOUT_MS));
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: options.method || "GET",
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || /aborted|timeout/i.test(message));
    return {
      ok: false,
      status: timedOut ? 504 : 502,
      data: { error: timedOut ? "vaka_timeout" : "vaka_fetch_failed", detail: message.slice(0, 200) },
    };
  }
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!response.ok) {
    return { ok: false, status: response.status, data };
  }
  return { ok: true, status: response.status, data: data as T };
};

export const generateVakaApiKey = async (env: Env, approvalId: string): Promise<string> => {
  // Generate may only need Bearer; some docs also mention x-api-key — try Bearer-only first.
  const token = await getVakaAccessToken(env);
  const response = await fetch(`${API_BASE}/v1/apikey/generate/${encodeURIComponent(approvalId)}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(VAKA_FETCH_TIMEOUT_MS),
  });
  const rawText = (await response.text().catch(() => "")).slice(0, 400);
  let payload: { apiKey?: string; api_key?: string } = {};
  try {
    payload = rawText ? (JSON.parse(rawText) as { apiKey?: string; api_key?: string }) : {};
  } catch {
    payload = {};
  }
  const apiKey = String(payload.apiKey || payload.api_key || "").trim();
  if (!response.ok || !apiKey) {
    throw new Error(
      `vaka_apikey_generate_failed:${response.status}:${rawText || "empty_body"}`
    );
  }
  return apiKey;
};

export const setVakaSubscriptionState = async (
  env: Env,
  approvalId: string,
  apiKey: string,
  state: "Approved" | "Rejected",
  additionalInformation?: string
) => {
  const result = await vakaFetch(env, `/v1/subscriptions/${encodeURIComponent(approvalId)}/state`, {
    method: "POST",
    apiKey,
    body: {
      state,
      ...(additionalInformation ? { additionalInformation } : {}),
    },
  });
  if (!result.ok) {
    throw new Error(`vaka_subscription_state_failed:${result.status}`);
  }
};
