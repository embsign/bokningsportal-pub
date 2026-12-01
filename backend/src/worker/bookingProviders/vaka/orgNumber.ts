// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

/** Normalize organisation numbers for claim matching (trim, strip spaces/hyphens). */
export const normalizeOrganisationNumber = (value: unknown): string => {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  return raw.replace(/[\s\-]/g, "").toUpperCase();
};
