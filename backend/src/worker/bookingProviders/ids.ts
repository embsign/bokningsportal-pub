// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import type { BookingProviderId } from "./types.js";

const EXT_PREFIX = "ext:";

export const encodeExternalId = (provider: BookingProviderId, externalId: string) =>
  `${EXT_PREFIX}${provider}:${externalId}`;

export const parseExternalId = (
  id: string
): { provider: BookingProviderId; externalId: string } | null => {
  const raw = String(id || "").trim();
  if (!raw.startsWith(EXT_PREFIX)) {
    return null;
  }
  const rest = raw.slice(EXT_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon <= 0) {
    return null;
  }
  const provider = rest.slice(0, colon) as BookingProviderId;
  const externalId = rest.slice(colon + 1).trim();
  if (!externalId || (provider !== "local" && provider !== "vaka")) {
    return null;
  }
  return { provider, externalId };
};

export const isExternalProviderId = (id: string, provider: BookingProviderId) => {
  const parsed = parseExternalId(id);
  return parsed?.provider === provider;
};
