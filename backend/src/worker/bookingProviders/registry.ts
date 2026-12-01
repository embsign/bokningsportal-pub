// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import type { Env } from "../types.js";
import { parseExternalId } from "./ids.js";
import type { BookingProvider, BookingProviderId, ProviderAuthContext, ProviderService } from "./types.js";
import { vakaBookingProvider } from "./vaka/provider.js";

const providers: BookingProvider[] = [vakaBookingProvider];

export const getProviderById = (id: BookingProviderId): BookingProvider | null =>
  providers.find((p) => p.id === id) || null;

export const getProviderForObjectId = (objectId: string): BookingProvider | null => {
  const parsed = parseExternalId(objectId);
  if (!parsed) return null;
  return getProviderById(parsed.provider);
};

export const listExternalServicesForAuth = async (
  env: Env,
  auth: ProviderAuthContext
): Promise<ProviderService[]> => {
  const active = [];
  for (const provider of providers) {
    if (await provider.isActiveForTenant(env, String(auth.tenant.id))) {
      active.push(provider);
    }
  }
  const lists = await Promise.all(
    active.map(async (p) => {
      try {
        return await p.listServices(env, auth);
      } catch (err) {
        console.error(`listServices failed for provider ${p.id}`, err);
        return [];
      }
    })
  );
  return lists.flat();
};

export const listExternalCurrentBookings = async (
  env: Env,
  auth: ProviderAuthContext,
  nowIso: string
) => {
  const out = [];
  for (const provider of providers) {
    if (!(await provider.isActiveForTenant(env, String(auth.tenant.id)))) continue;
    try {
      out.push(...(await provider.listCurrentBookings(env, auth, nowIso)));
    } catch (err) {
      console.error(`listCurrentBookings failed for provider ${provider.id}`, err);
    }
  }
  return out;
};

export { vakaBookingProvider };
