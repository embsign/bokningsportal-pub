// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import type { Env } from "../../types.js";
import { encodeExternalId, parseExternalId } from "../ids.js";
import type {
  BookingProvider,
  CreateBookingInput,
  CreateBookingResult,
  CurrentBooking,
  MonthAvailabilityDay,
  ProviderAuthContext,
  ProviderService,
  WeekAvailabilityDay,
  WriteStatus,
} from "../types.js";
import {
  getWriteStatusRecord,
  putWriteStatus,
  vakaCacheDelete,
  vakaCacheGetJson,
  vakaCachePutJson,
  WRITE_PENDING_MAX_MS,
  type VakaWriteRecord,
} from "./cache.js";
import { bumpTenantLastChanged } from "../../tenantEtag.js";
import { vakaFetch } from "./client.js";
import { getConnectedVakaIntegration, setVakaDeviceId } from "./db.js";
import {
  formatSlotLabel,
  formatVakaDurationLabel,
  formatVakaNextAvailableLabel,
  formatVakaTimeLabel,
  formatVakaWallClock,
  formatVakaWallDate,
  fullDayTimesFromSlot,
  VAKA_BILLING_LABEL,
  isSingleSlotPerDaySchedule,
  jsUtcDayToVakaWeekday,
  parseVakaWeekSchedule,
  slotRangeIsoForDate,
  toVakaApiDateTime,
  zonedWallTimeToUtc,
  type VakaWeekSchedule,
} from "./schedule.js";

type VakaUserAccount = {
  deviceId?: string;
  userId: string;
  name?: string;
  email?: string;
  userGroupId?: string;
  reservationResources?: string[];
};

type VakaResource = {
  id: string;
  name?: string;
  description?: string;
  deviceId?: string;
  timeScheduleId?: string;
  enabled?: boolean;
};

type VakaReservation = {
  id: string;
  userId?: string | null;
  ownerId?: string | null;
  ownerType?: string;
  status?: string;
  resourceId: string;
  startTime: string;
  endTime: string;
  deviceId?: string;
};

type VakaTimeSchedule = {
  id: string;
  deviceId?: string;
  scheduleType?: string;
  schedule?: unknown;
};

const LOCAL_CAPABILITIES = {
  canBlock: false,
  canUnblock: false,
  awaitWriteConfirmation: true,
} as const;

/** Prefer `{ detail }` so the shared frontend api client surfaces the real reason. */
const jsonError = (status: number, detail: string) =>
  new Response(JSON.stringify({ detail }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const extractVakaErrorDetail = (data: unknown, fallback: string): string => {
  if (typeof data === "string" && data.trim()) {
    return data.trim().slice(0, 300);
  }
  if (!data || typeof data !== "object") {
    return fallback;
  }
  const obj = data as Record<string, unknown>;
  for (const key of ["errorDescription", "error_description", "message", "detail", "title", "error"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim().slice(0, 300);
    }
  }
  return fallback;
};

const invalidateReservationCaches = async (
  env: Env,
  options: {
    tenantId?: string | null;
    deviceId?: string | null;
    userId?: string | null;
  }
) => {
  const deviceId = String(options.deviceId || "").trim();
  const userId = String(options.userId || "").trim();
  const tenantId = String(options.tenantId || "").trim();
  if (deviceId) {
    await vakaCacheDelete(env, `reservations-all:${deviceId}`);
  }
  if (userId) {
    await vakaCacheDelete(env, `reservations-user:${userId}`);
  }
  // Cross-isolate bust: month/week availability must not reuse reservation lists briefly after writes.
  if (tenantId) {
    await vakaCachePutJson(env, `reservations-bust:${tenantId}`, { at: Date.now() }, 60);
  }
};

const reservationsCacheBusted = async (env: Env, tenantId?: string | null): Promise<boolean> => {
  const id = String(tenantId || "").trim();
  if (!id) return false;
  const bust = await vakaCacheGetJson<{ at?: number }>(env, `reservations-bust:${id}`);
  return Boolean(bust);
};

const requireIntegration = async (env: Env, tenantId: string) => {
  const integration = await getConnectedVakaIntegration(env.DB, tenantId);
  if (!integration) return null;
  return integration;
};

const getUsersByApartment = async (
  env: Env,
  apiKey: string,
  apartmentId: string
): Promise<VakaUserAccount[]> => {
  const cacheKey = `users-apt:${apartmentId}`;
  const cached = await vakaCacheGetJson<VakaUserAccount[]>(env, cacheKey);
  if (cached) return cached;
  const result = await vakaFetch<{ userAccounts?: VakaUserAccount[] }>(
    env,
    `/v1/reservations/users/apartment/${encodeURIComponent(apartmentId)}`,
    { apiKey, query: { includeReservationResources: true } }
  );
  if (!result.ok) return [];
  const users = Array.isArray(result.data?.userAccounts) ? result.data.userAccounts : [];
  // Never cache empty — a transient Axema miss would hide all apartment resources for TTL.
  if (users.length) {
    await vakaCachePutJson(env, cacheKey, users);
  }
  return users;
};

const getResourceById = async (env: Env, apiKey: string, resourceId: string): Promise<VakaResource | null> => {
  const cacheKey = `resource:${resourceId}`;
  const cached = await vakaCacheGetJson<VakaResource>(env, cacheKey);
  if (cached) return cached;
  const result = await vakaFetch<VakaResource>(env, `/v1/reservations/resource/${encodeURIComponent(resourceId)}`, {
    apiKey,
  });
  if (!result.ok) return null;
  await vakaCachePutJson(env, cacheKey, result.data);
  return result.data;
};

const VAKA_LIST_MAX_PAGES = 20;

const getAllResources = async (env: Env, apiKey: string, deviceId: string): Promise<VakaResource[]> => {
  const cacheKey = `resources-all:${deviceId}`;
  const cached = await vakaCacheGetJson<VakaResource[]>(env, cacheKey);
  if (cached) return cached;
  const resources: VakaResource[] = [];
  let continuationToken: string | undefined;
  let pages = 0;
  do {
    const result = await vakaFetch<{ resources?: VakaResource[]; continuationToken?: string }>(
      env,
      `/v1/reservations/resources/${encodeURIComponent(deviceId)}/all`,
      { apiKey, query: { pageSize: 100, continuationToken } }
    );
    if (!result.ok) break;
    const page = Array.isArray(result.data?.resources) ? result.data.resources : [];
    resources.push(...page);
    const nextToken = result.data?.continuationToken ? String(result.data.continuationToken) : "";
    continuationToken = nextToken && nextToken !== continuationToken ? nextToken : undefined;
    pages += 1;
  } while (continuationToken && pages < VAKA_LIST_MAX_PAGES);
  await vakaCachePutJson(env, cacheKey, resources);
  return resources;
};

const getTimeSchedules = async (
  env: Env,
  apiKey: string,
  deviceId: string
): Promise<Map<string, VakaWeekSchedule>> => {
  const cacheKey = `schedules:${deviceId}`;
  const cached = await vakaCacheGetJson<Record<string, VakaWeekSchedule>>(env, cacheKey);
  if (cached) {
    return new Map(Object.entries(cached));
  }
  const map = new Map<string, VakaWeekSchedule>();
  let continuationToken: string | undefined;
  let pages = 0;
  do {
    const result = await vakaFetch<{ timeSchedules?: VakaTimeSchedule[]; continuationToken?: string }>(
      env,
      `/v1/reservations/timeschedules/${encodeURIComponent(deviceId)}/all`,
      { apiKey, query: { pageSize: 100, continuationToken } }
    );
    if (!result.ok) break;
    const page = Array.isArray(result.data?.timeSchedules) ? result.data.timeSchedules : [];
    for (const schedule of page) {
      if (!schedule?.id) continue;
      const week = parseVakaWeekSchedule(schedule.schedule);
      if (week) map.set(String(schedule.id), week);
    }
    const nextToken = result.data?.continuationToken ? String(result.data.continuationToken) : "";
    continuationToken = nextToken && nextToken !== continuationToken ? nextToken : undefined;
    pages += 1;
  } while (continuationToken && pages < VAKA_LIST_MAX_PAGES);
  await vakaCachePutJson(env, cacheKey, Object.fromEntries(map.entries()));
  return map;
};

const getReservationsForDevice = async (
  env: Env,
  apiKey: string,
  deviceId: string,
  options?: { skipCache?: boolean; tenantId?: string | null }
): Promise<VakaReservation[]> => {
  const cacheKey = `reservations-all:${deviceId}`;
  const busted = options?.skipCache || (await reservationsCacheBusted(env, options?.tenantId));
  if (!busted) {
    const cached = await vakaCacheGetJson<VakaReservation[]>(env, cacheKey);
    if (cached) return cached;
  }
  const reservations: VakaReservation[] = [];
  let continuationToken: string | undefined;
  let pages = 0;
  let fetchFailed = false;
  do {
    const result = await vakaFetch<{ reservations?: VakaReservation[]; continuationToken?: string }>(
      env,
      `/v1/reservations/${encodeURIComponent(deviceId)}/all`,
      { apiKey, query: { pageSize: 100, continuationToken } }
    );
    if (!result.ok) {
      fetchFailed = true;
      break;
    }
    const page = Array.isArray(result.data?.reservations) ? result.data.reservations : [];
    reservations.push(...page);
    const nextToken = result.data?.continuationToken ? String(result.data.continuationToken) : "";
    continuationToken = nextToken && nextToken !== continuationToken ? nextToken : undefined;
    pages += 1;
  } while (continuationToken && pages < VAKA_LIST_MAX_PAGES);
  // Axema blip must not wipe "Mina bokningar" — prefer last good KV payload.
  if (fetchFailed && reservations.length === 0) {
    const stale = await vakaCacheGetJson<VakaReservation[]>(env, cacheKey);
    if (Array.isArray(stale) && stale.length) {
      console.warn("VAKA reservations-all stale-if-error", deviceId);
      return stale;
    }
  }
  if (!busted && reservations.length > 0) {
    await vakaCachePutJson(env, cacheKey, reservations, 30);
  }
  return reservations;
};

const getReservationsByUser = async (
  env: Env,
  apiKey: string,
  userId: string,
  options?: { skipCache?: boolean }
): Promise<VakaReservation[]> => {
  const cacheKey = `reservations-user:${userId}`;
  if (!options?.skipCache) {
    const cached = await vakaCacheGetJson<VakaReservation[]>(env, cacheKey);
    if (cached) return cached;
  }
  const result = await vakaFetch<VakaReservation[] | { reservations?: VakaReservation[] }>(
    env,
    `/v1/reservations/users/${encodeURIComponent(userId)}/reservations`,
    { apiKey }
  );
  if (!result.ok) {
    const stale = await vakaCacheGetJson<VakaReservation[]>(env, cacheKey);
    if (Array.isArray(stale) && stale.length) {
      console.warn("VAKA reservations-user stale-if-error", userId);
      return stale;
    }
    return [];
  }
  const list = Array.isArray(result.data)
    ? result.data
    : Array.isArray((result.data as { reservations?: VakaReservation[] })?.reservations)
      ? ((result.data as { reservations?: VakaReservation[] }).reservations as VakaReservation[])
      : [];
  // Never cache an empty list — a transient Axema miss would hide the user's bookings for TTL.
  if (!options?.skipCache && list.length > 0) {
    await vakaCachePutJson(env, cacheKey, list, 30);
  }
  return list;
};

const resourceIdsForUser = async (
  env: Env,
  auth: ProviderAuthContext,
  apiKey: string
): Promise<{ resourceIds: string[]; firstUserId: string | null; deviceId: string | null }> => {
  const apartmentId = String(auth.user.apartment_id || "").trim();
  if (!apartmentId || auth.user.is_admin === 1 || auth.user.is_account_owner === 1) {
    return { resourceIds: [], firstUserId: null, deviceId: null };
  }
  const users = await getUsersByApartment(env, apiKey, apartmentId);
  if (!users.length) {
    return { resourceIds: [], firstUserId: null, deviceId: null };
  }
  const firstUserId = String(users[0].userId || "").trim() || null;
  const deviceId = String(users[0].deviceId || "").trim() || null;
  const idSet = new Set<string>();
  for (const user of users) {
    for (const rid of user.reservationResources || []) {
      const id = String(rid || "").trim();
      if (id) idSet.add(id);
    }
  }
  return { resourceIds: Array.from(idSet), firstUserId, deviceId };
};

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Find next bookable start within ~windowMaxDays, skipping overlapping reservations. */
const findNextAvailableStart = (
  week: VakaWeekSchedule | null,
  reservations: VakaReservation[],
  resourceId: string,
  nowUtc: Date,
  windowMaxDays = 365
): Date | null => {
  if (!week) return null;
  const resourceReservations = reservations.filter((r) => String(r.resourceId) === resourceId);
  const single = isSingleSlotPerDaySchedule(week);
  for (let dayOffset = 0; dayOffset <= windowMaxDays; dayOffset += 1) {
    const day = new Date(
      Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate() + dayOffset, 0, 0, 0)
    );
    const ymd = day.toISOString().slice(0, 10);
    const vakaDow = jsUtcDayToVakaWeekday(day.getUTCDay());
    const daySlots = week[vakaDow] || [];
    if (!daySlots.length) continue;
    const slotsToCheck = single ? daySlots.slice(0, 1) : daySlots;
    for (const slotDef of slotsToCheck) {
      const { startIso, endIso } = slotRangeIsoForDate(ymd, slotDef.startMinutes, slotDef.lengthMinutes);
      const start = new Date(startIso);
      if (start.getTime() <= nowUtc.getTime()) continue;
      const hit = findOverlappingReservation(resourceReservations, startIso, endIso, {
        calendarYmd: ymd,
      });
      if (hit) continue;
      return start;
    }
  }
  return null;
};

/** Common pass length from VAKA week schedule, or null when lengths differ / missing. */
const inferSlotDurationMinutes = (week: VakaWeekSchedule | null): number | null => {
  if (!week) return null;
  let common: number | null = null;
  for (const day of week) {
    for (const slot of day) {
      const len = Number(slot.lengthMinutes);
      if (!Number.isFinite(len) || len <= 0) continue;
      if (common === null) common = len;
      else if (common !== len) return null;
    }
  }
  return common;
};

const mapResourceToService = (
  resource: VakaResource,
  week: VakaWeekSchedule | null,
  reservations: VakaReservation[] = [],
  nowUtc: Date = new Date()
): ProviderService => {
  const single = week ? isSingleSlotPerDaySchedule(week) : false;
  const bookingType = single ? "full-day" : "time-slot";
  let fullDayStart: string | null = null;
  let fullDayEnd: string | null = null;
  if (single && week) {
    const slot = week.find((d) => d.length === 1)?.[0];
    if (slot) {
      const times = fullDayTimesFromSlot(slot);
      fullDayStart = times.fullDayStartTime;
      fullDayEnd = times.fullDayEndTime;
    }
  }
  const nextStart = findNextAvailableStart(week, reservations, String(resource.id), nowUtc);
  const description = String(resource.description || "").trim();
  return {
    id: encodeExternalId("vaka", resource.id),
    source: "vaka",
    name: String(resource.name || "VAKA-resurs").trim() || "VAKA-resurs",
    description,
    booking_type: bookingType,
    slot_duration_minutes: single ? null : inferSlotDurationMinutes(week),
    full_day_start_time: fullDayStart,
    full_day_end_time: fullDayEnd,
    time_slot_start_time: null,
    time_slot_end_time: null,
    window_min_days: 0,
    window_max_days: 365,
    next_available: nextStart ? formatVakaNextAvailableLabel(nextStart, bookingType) : "",
    next_available_start: nextStart ? nextStart.toISOString() : "",
    booking_confirmation_message: description,
    group_id: null,
    max_bookings_limit: null,
    max_bookings_scope: null,
    max_bookings_reached: false,
    capabilities: { ...LOCAL_CAPABILITIES },
  };
};

const overlaps = (aStart: string, aEnd: string, bStart: string, bEnd: string) => {
  const as = new Date(aStart).getTime();
  const ae = new Date(aEnd).getTime();
  const bs = new Date(bStart).getTime();
  const be = new Date(bEnd).getTime();
  return !(ae <= bs || as >= be);
};

const isServiceReservation = (r: { ownerType?: string | null }) =>
  String(r.ownerType || "")
    .trim()
    .toLowerCase() === "service";

/** Stockholm calendar-day bounds [00:00, next 00:00) for Axema date-range service blocks. */
const stockholmDayBoundsIso = (ymd: string): { startIso: string; endIso: string } | null => {
  const [y, m, d] = ymd.split("-").map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  const start = zonedWallTimeToUtc(y, m - 1, d, 0, 0);
  const nextUtc = new Date(Date.UTC(y, m - 1, d));
  nextUtc.setUTCDate(nextUtc.getUTCDate() + 1);
  const end = zonedWallTimeToUtc(nextUtc.getUTCFullYear(), nextUtc.getUTCMonth(), nextUtc.getUTCDate(), 0, 0);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
};

/**
 * Prefer Service hits. For Service blocks also match Stockholm calendar-day coverage —
 * Axema date-range blocks can miss overnight slot overlap on the last calendar day.
 */
const findOverlappingReservation = (
  reservations: VakaReservation[],
  startIso: string,
  endIso: string,
  options?: { calendarYmd?: string }
): VakaReservation | undefined => {
  const slotHits = reservations.filter((r) => overlaps(startIso, endIso, r.startTime, r.endTime));
  const serviceSlot = slotHits.find(isServiceReservation);
  if (serviceSlot) return serviceSlot;
  if (slotHits[0]) return slotHits[0];
  const ymd = options?.calendarYmd;
  if (!ymd) return undefined;
  const bounds = stockholmDayBoundsIso(ymd);
  if (!bounds) return undefined;
  return reservations.find(
    (r) => isServiceReservation(r) && overlaps(bounds.startIso, bounds.endIso, r.startTime, r.endTime)
  );
};

const resolveVakaUserIdForBooking = async (
  env: Env,
  auth: ProviderAuthContext,
  apiKey: string,
  bookingForUserId?: string
): Promise<{ userId: string; apartmentId: string } | { error: Response }> => {
  let apartmentId = String(auth.user.apartment_id || "").trim();
  if (bookingForUserId) {
    if (auth.user.is_admin !== 1 && auth.user.is_account_owner !== 1) {
      return { error: jsonError(403, "forbidden") };
    }
    const target = (await env.DB
      .prepare(`SELECT apartment_id FROM users WHERE id = ? AND tenant_id = ? AND is_active = 1`)
      .bind(bookingForUserId, auth.tenant.id)
      .first()) as any;
    if (!target?.apartment_id) {
      return { error: jsonError(404, "target_user_not_found") };
    }
    apartmentId = String(target.apartment_id);
  }
  if (!apartmentId) {
    return { error: jsonError(400, "apartment_required") };
  }
  const users = await getUsersByApartment(env, apiKey, apartmentId);
  const userId = String(users[0]?.userId || "").trim();
  if (!userId) {
    return { error: jsonError(404, "vaka_user_not_found") };
  }
  return { userId, apartmentId };
};

const isUsableApartmentId = (value: string) => {
  const apt = String(value || "").trim();
  return Boolean(apt) && apt.toLowerCase() !== "admin";
};

/**
 * Map VAKA userId → local apartment label for admin "Bokad av".
 * One D1 DISTINCT apartments query, then cached Get Users by Apartment (no D1 in the loop).
 */
const buildUserIdToApartment = async (
  env: Env,
  apiKey: string,
  reservations: VakaReservation[],
  options?: { apartmentHint?: string; tenantId?: string }
): Promise<Map<string, string>> => {
  const map = new Map<string, string>();
  const needed = new Set(
    reservations
      .filter((r) => !isServiceReservation(r))
      .map((r) => String(r.userId || "").trim())
      .filter(Boolean)
  );
  if (!needed.size) return map;

  const addApartmentUsers = async (apartmentId: string) => {
    if (!isUsableApartmentId(apartmentId)) return;
    const users = await getUsersByApartment(env, apiKey, apartmentId);
    for (const u of users) {
      const userId = String(u.userId || "").trim();
      if (userId) map.set(userId, apartmentId);
    }
  };

  const hint = String(options?.apartmentHint || "").trim();
  if (hint) {
    await addApartmentUsers(hint);
  }
  const stillMissing = () => [...needed].some((id) => !map.has(id));
  if (!stillMissing()) return map;

  const tenantId = String(options?.tenantId || "").trim();
  if (!tenantId) return map;

  const rows = await env.DB.prepare(
    `SELECT DISTINCT apartment_id AS apartment_id
     FROM users
     WHERE tenant_id = ?
       AND is_active = 1
       AND apartment_id IS NOT NULL
       AND TRIM(apartment_id) != ''`
  )
    .bind(tenantId)
    .all();
  // Cap fan-out: full-tenant apartment scans on every calendar load were hanging Axema.
  const MAX_APARTMENT_LOOKUPS = 15;
  const apartments = (rows.results || [])
    .map((row: { apartment_id?: string }) => String(row.apartment_id || "").trim())
    .filter((apt) => isUsableApartmentId(apt) && apt !== hint)
    .slice(0, MAX_APARTMENT_LOOKUPS);

  // Parallel VAKA lookups (KV-cached); avoid per-row D1.
  await Promise.all(apartments.map((apt) => addApartmentUsers(apt)));
  return map;
};

export const vakaBookingProvider: BookingProvider = {
  id: "vaka",

  async isActiveForTenant(env, tenantId) {
    const row = await getConnectedVakaIntegration(env.DB, tenantId);
    return Boolean(row);
  },

  async listServices(env, auth) {
    const integration = await requireIntegration(env, String(auth.tenant.id));
    if (!integration) return [];
    const apiKey = integration.api_key;
    const isAdmin = auth.user.is_admin === 1 || auth.user.is_account_owner === 1;

    let resources: VakaResource[] = [];
    let deviceId = integration.device_id;

    if (isAdmin) {
      if (!deviceId) {
        // Discover device via apartment lookup on a bookable user if needed — fallback empty.
        const sample = (await env.DB
          .prepare(
            `SELECT apartment_id FROM users WHERE tenant_id = ? AND is_active = 1 AND apartment_id IS NOT NULL LIMIT 1`
          )
          .bind(auth.tenant.id)
          .first()) as any;
        if (sample?.apartment_id) {
          const users = await getUsersByApartment(env, apiKey, String(sample.apartment_id));
          deviceId = users[0]?.deviceId || null;
          if (deviceId) {
            await setVakaDeviceId(env.DB, String(auth.tenant.id), String(deviceId));
          }
        }
      }
      if (!deviceId) return [];
      resources = (await getAllResources(env, apiKey, String(deviceId))).filter((r) => r.enabled !== false);
    } else {
      const { resourceIds, deviceId: fromUsers } = await resourceIdsForUser(env, auth, apiKey);
      if (fromUsers && !integration.device_id) {
        await setVakaDeviceId(env.DB, String(auth.tenant.id), fromUsers);
        deviceId = fromUsers;
      }
      const fetched = await Promise.all(resourceIds.map((id) => getResourceById(env, apiKey, id)));
      resources = fetched.filter((r): r is VakaResource => Boolean(r && r.enabled !== false));
    }

    if (!resources.length) return [];
    const schedules = deviceId
      ? await getTimeSchedules(env, apiKey, String(deviceId))
      : new Map<string, VakaWeekSchedule>();
    let reservations: VakaReservation[] = [];
    if (deviceId) {
      try {
        reservations = await getReservationsForDevice(env, apiKey, String(deviceId), {
          tenantId: String(auth.tenant.id),
        });
      } catch (err) {
        console.error("VAKA listServices reservations failed", err);
      }
    }
    const nowUtc = new Date();

    return resources.map((resource) => {
      const week = resource.timeScheduleId ? schedules.get(String(resource.timeScheduleId)) || null : null;
      try {
        return mapResourceToService(resource, week, reservations, nowUtc);
      } catch (err) {
        console.error("VAKA mapResourceToService failed", resource?.id, err);
        // Still expose the resource; next_available may be empty if schedule math fails.
        return mapResourceToService(resource, null, [], nowUtc);
      }
    });
  },

  async getWeekAvailability(env, auth, bookingObjectId, weekStart, nowUtc) {
    const parsed = parseExternalId(bookingObjectId);
    if (!parsed || parsed.provider !== "vaka") return null;
    const integration = await requireIntegration(env, String(auth.tenant.id));
    if (!integration) return null;
    const resource = await getResourceById(env, integration.api_key, parsed.externalId);
    if (!resource) return null;
    const deviceId = resource.deviceId || integration.device_id;
    if (!deviceId || !resource.timeScheduleId) return [];
    const schedules = await getTimeSchedules(env, integration.api_key, String(deviceId));
    const week = schedules.get(String(resource.timeScheduleId));
    if (!week || isSingleSlotPerDaySchedule(week)) {
      // Month view should be used; return empty week to signal caller — actually return null to let month handle?
      // Router will call getWeek only for time-slot services. If misclassified, return [].
      if (week && isSingleSlotPerDaySchedule(week)) return [];
      return [];
    }

    // Use KV unless recently busted after a portal write (skipCache-on-every-nav hung Axema).
    const reservations = await getReservationsForDevice(env, integration.api_key, String(deviceId), {
      tenantId: String(auth.tenant.id),
    });
    const resourceReservations = reservations.filter((r) => String(r.resourceId) === parsed.externalId);
    const apartmentId = String(auth.user.apartment_id || "").trim();
    const isAdmin = auth.user.is_admin === 1 || auth.user.is_account_owner === 1;
    const { firstUserId } = await resourceIdsForUser(env, auth, integration.api_key);
    const userMap = isAdmin
      ? await buildUserIdToApartment(env, integration.api_key, resourceReservations, {
          apartmentHint: apartmentId,
          tenantId: String(auth.tenant.id),
        })
      : new Map<string, string>();

    const days: WeekAvailabilityDay[] = [];
    const start = new Date(`${weekStart}T00:00:00.000Z`);
    for (let i = 0; i < 7; i += 1) {
      const day = new Date(start.getTime());
      day.setUTCDate(start.getUTCDate() + i);
      const ymd = day.toISOString().slice(0, 10);
      const vakaDow = jsUtcDayToVakaWeekday(day.getUTCDay());
      const daySlots = week[vakaDow] || [];
      const slots = daySlots.map((slotDef) => {
        const { startIso, endIso } = slotRangeIsoForDate(ymd, slotDef.startMinutes, slotDef.lengthMinutes);
        const label = formatSlotLabel(slotDef.startMinutes, slotDef.lengthMinutes);
        let status: WeekAvailabilityDay["slots"][0]["status"] = "available";
        let bookingId: string | null = null;
        let bookedBy: string | null = null;
        let blockId: string | null = null;
        if (new Date(endIso).getTime() <= nowUtc.getTime()) {
          status = "disabled";
        } else {
          const hit = findOverlappingReservation(resourceReservations, startIso, endIso, {
            calendarYmd: ymd,
          });
          if (hit) {
            if (isServiceReservation(hit)) {
              status = "blocked";
              blockId = hit.id;
            } else if (firstUserId && String(hit.userId || "") === firstUserId) {
              status = "mine";
              bookingId = encodeExternalId("vaka", hit.id);
            } else {
              status = "booked";
              bookingId = encodeExternalId("vaka", hit.id);
              bookedBy = (hit.userId && userMap.get(String(hit.userId))) || null;
            }
          }
        }
        return {
          id: `${ymd}-${slotDef.startMinutes}-${slotDef.lengthMinutes}`,
          label,
          status,
          start_time: startIso,
          end_time: endIso,
          booking_id: bookingId,
          booked_by_apartment_id: bookedBy,
          block_id: blockId,
        };
      });
      days.push({ date: ymd, slots });
    }
    return days;
  },

  async getMonthAvailability(env, auth, bookingObjectId, month, nowUtc) {
    const parsed = parseExternalId(bookingObjectId);
    if (!parsed || parsed.provider !== "vaka") return null;
    const integration = await requireIntegration(env, String(auth.tenant.id));
    if (!integration) return null;
    const resource = await getResourceById(env, integration.api_key, parsed.externalId);
    if (!resource) return null;
    const deviceId = resource.deviceId || integration.device_id;
    if (!deviceId || !resource.timeScheduleId) return [];
    const schedules = await getTimeSchedules(env, integration.api_key, String(deviceId));
    const week = schedules.get(String(resource.timeScheduleId));
    if (!week || !isSingleSlotPerDaySchedule(week)) {
      // Misclassified or missing week schedule — still return a calendar shell so UI does not hang.
      console.error("VAKA month availability missing single-slot schedule", {
        resourceId: parsed.externalId,
        timeScheduleId: resource.timeScheduleId,
        hasWeek: Boolean(week),
      });
      return [];
    }

    let reservations: VakaReservation[] = [];
    try {
      // KV unless busted after portal write — always-skipCache made month stepping stall on Axema.
      reservations = await getReservationsForDevice(env, integration.api_key, String(deviceId), {
        tenantId: String(auth.tenant.id),
      });
    } catch (err) {
      console.error("VAKA month availability reservations failed", err);
    }
    const resourceReservations = reservations.filter((r) => String(r.resourceId) === parsed.externalId);
    const { firstUserId } = await resourceIdsForUser(env, auth, integration.api_key);
    const apartmentId = String(auth.user.apartment_id || "").trim();
    const isAdmin = auth.user.is_admin === 1 || auth.user.is_account_owner === 1;
    let userMap = new Map<string, string>();
    if (isAdmin) {
      try {
        userMap = await buildUserIdToApartment(env, integration.api_key, resourceReservations, {
          apartmentHint: apartmentId,
          tenantId: String(auth.tenant.id),
        });
      } catch (err) {
        console.error("VAKA month availability user map failed", err);
      }
    }

    const [yearStr, monthStr] = month.split("-");
    const year = Number(yearStr);
    const monthIndex = Number(monthStr) - 1;
    if (!Number.isFinite(year) || !Number.isFinite(monthIndex) || monthIndex < 0 || monthIndex > 11) {
      return [];
    }
    const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
    const days: MonthAvailabilityDay[] = [];
    for (let dayNum = 1; dayNum <= daysInMonth; dayNum += 1) {
      const ymd = `${yearStr}-${pad2(monthIndex + 1)}-${pad2(dayNum)}`;
      const dayDate = new Date(`${ymd}T00:00:00.000Z`);
      const vakaDow = jsUtcDayToVakaWeekday(dayDate.getUTCDay());
      const daySlots = week[vakaDow] || [];
      if (!daySlots.length) {
        days.push({ date: ymd, status: "disabled" });
        continue;
      }
      const slotDef = daySlots[0];
      const { startIso, endIso } = slotRangeIsoForDate(ymd, slotDef.startMinutes, slotDef.lengthMinutes);
      if (new Date(endIso).getTime() <= nowUtc.getTime()) {
        days.push({ date: ymd, status: "disabled" });
        continue;
      }
      const hit = findOverlappingReservation(resourceReservations, startIso, endIso, {
        calendarYmd: ymd,
      });
      if (!hit) {
        days.push({ date: ymd, status: "available" });
        continue;
      }
      if (isServiceReservation(hit)) {
        days.push({ date: ymd, status: "blocked", block_id: hit.id || undefined });
        continue;
      }
      if (firstUserId && String(hit.userId || "") === firstUserId) {
        days.push({
          date: ymd,
          status: "mine",
          booking_id: encodeExternalId("vaka", hit.id),
        });
        continue;
      }
      days.push({
        date: ymd,
        status: "booked",
        booking_id: encodeExternalId("vaka", hit.id),
        booked_by_apartment_id: (hit.userId && userMap.get(String(hit.userId))) || null,
      });
    }
    return days;
  },

  async listCurrentBookings(env, auth, nowIso) {
    const integration = await requireIntegration(env, String(auth.tenant.id));
    if (!integration) return [];
    const isAdmin = auth.user.is_admin === 1 || auth.user.is_account_owner === 1;
    let reservations: VakaReservation[] = [];
    try {
      if (isAdmin) {
        const deviceId = integration.device_id;
        if (!deviceId) return [];
        reservations = await getReservationsForDevice(env, integration.api_key, String(deviceId), {
          tenantId: String(auth.tenant.id),
        });
      } else {
        const { firstUserId } = await resourceIdsForUser(env, auth, integration.api_key);
        if (!firstUserId) {
          // Apartment→VAKA user lookup failed/empty; do not pretend the user has no bookings.
          console.warn("VAKA listCurrentBookings missing vaka user", auth.user?.apartment_id);
          return [];
        }
        const busted = await reservationsCacheBusted(env, String(auth.tenant.id));
        reservations = await getReservationsByUser(env, integration.api_key, firstUserId, {
          skipCache: busted,
        });
      }
    } catch (err) {
      console.error("VAKA listCurrentBookings reservations failed", err);
      return [];
    }
    const now = new Date(nowIso).getTime();
    const upcoming = reservations.filter((r) => {
      const endMs = Date.parse(String(r.endTime || ""));
      return Number.isFinite(endMs) && endMs > now && String(r.id || "").trim() && String(r.resourceId || "").trim();
    });

    const resourceIds = Array.from(
      new Set(upcoming.filter((r) => !isServiceReservation(r)).map((r) => String(r.resourceId)))
    );
    const resourceEntries = await Promise.all(
      resourceIds.map(async (resourceId) => {
        const resource = await getResourceById(env, integration.api_key, resourceId);
        return [resourceId, resource] as const;
      })
    );
    const resourcesById = new Map(resourceEntries);

    const out: CurrentBooking[] = [];
    for (const r of upcoming) {
      if (isServiceReservation(r)) {
        if (!isAdmin) continue;
        out.push({
          id: encodeExternalId("vaka", r.id),
          source: "vaka",
          service_name: "VAKA",
          booking_confirmation_message: "",
          booking_object_id: encodeExternalId("vaka", r.resourceId),
          date: formatVakaWallDate(r.startTime),
          time_label: formatVakaTimeLabel(String(r.startTime || ""), String(r.endTime || "")),
          duration_label: formatVakaDurationLabel(String(r.startTime || ""), String(r.endTime || "")),
          billing_label: VAKA_BILLING_LABEL,
          status: "blocked",
          start_time: r.startTime,
          end_time: r.endTime,
        });
        continue;
      }
      const resource = resourcesById.get(String(r.resourceId));
      out.push({
        id: encodeExternalId("vaka", r.id),
        source: "vaka",
        service_name: resource?.name || "VAKA",
        booking_confirmation_message: String(resource?.description || ""),
        booking_object_id: encodeExternalId("vaka", r.resourceId),
        date: formatVakaWallDate(r.startTime),
        time_label: formatVakaTimeLabel(String(r.startTime || ""), String(r.endTime || "")),
        duration_label: formatVakaDurationLabel(String(r.startTime || ""), String(r.endTime || "")),
        billing_label: VAKA_BILLING_LABEL,
        status: "mine",
        start_time: r.startTime,
        end_time: r.endTime,
      });
    }
    return out;
  },

  async createBooking(env, auth, input: CreateBookingInput): Promise<CreateBookingResult | { error: Response }> {
    const parsed = parseExternalId(input.bookingObjectId);
    if (!parsed || parsed.provider !== "vaka") {
      return { error: jsonError(404, "not_found") };
    }
    if (input.action === "block") {
      return { error: jsonError(400, "block_not_supported") };
    }
    const integration = await requireIntegration(env, String(auth.tenant.id));
    if (!integration) {
      return { error: jsonError(404, "vaka_not_connected") };
    }
    const userResolved = await resolveVakaUserIdForBooking(
      env,
      auth,
      integration.api_key,
      input.bookingForUserId
    );
    if ("error" in userResolved) return userResolved;

    const startTime = toVakaApiDateTime(input.startTime);
    const endTime = toVakaApiDateTime(input.endTime);
    const result = await vakaFetch<{ correlationId?: string }>(env, `/v1/reservations`, {
      method: "POST",
      apiKey: integration.api_key,
      body: {
        userId: userResolved.userId,
        resourceId: parsed.externalId,
        startTime,
        endTime,
      },
    });
    if (!result.ok) {
      const detail = extractVakaErrorDetail(result.data, "vaka_create_failed");
      console.error("VAKA create reservation failed", result.status, detail, result.data);
      // Conflict/limit often means Axema state diverged (e.g. booked outside our UI) — drop KV + ETag.
      await invalidateReservationCaches(env, {
        tenantId: String(auth.tenant.id),
        deviceId: integration.device_id,
        userId: userResolved.userId,
      });
      await bumpTenantLastChanged(env.DB, String(auth.tenant.id));
      return { error: jsonError(result.status >= 400 ? result.status : 502, detail) };
    }
    const correlationId = String(result.data?.correlationId || "").trim() || crypto.randomUUID();
    await putWriteStatus(env, correlationId, {
      tenantId: String(auth.tenant.id),
      kind: "create",
      status: "pending",
      resourceId: parsed.externalId,
      startTime,
      endTime,
      vakaUserId: userResolved.userId,
      createdAt: Date.now(),
    });
    const resource = await getResourceById(env, integration.api_key, parsed.externalId);
    const deviceId = String(resource?.deviceId || integration.device_id || "").trim() || null;
    if (deviceId && !integration.device_id) {
      await setVakaDeviceId(env.DB, String(auth.tenant.id), deviceId);
    }
    await invalidateReservationCaches(env, {
      tenantId: String(auth.tenant.id),
      deviceId,
      userId: userResolved.userId,
    });
    // Same ETag clock as local D1 bookings — force clients off 304 until they re-fetch.
    await bumpTenantLastChanged(env.DB, String(auth.tenant.id));

    // Webhook may have already written a terminal status (race with pending put above).
    const already = await getWriteStatusRecord(env, correlationId);
    if (already?.status === "failed") {
      return { error: jsonError(409, already.error || "vaka_create_failed") };
    }
    if (already?.status === "succeeded" && already.reservationId) {
      return {
        kind: "booking",
        booking_id: encodeExternalId("vaka", already.reservationId),
      };
    }

    // write_id === correlationId so API webhook reservationResult can complete the record.
    return { kind: "pending", write_id: correlationId, await_confirmation: true };
  },

  async cancelBooking(env, auth, bookingId) {
    const parsed = parseExternalId(bookingId);
    if (!parsed || parsed.provider !== "vaka") return null;
    const integration = await requireIntegration(env, String(auth.tenant.id));
    if (!integration) {
      return { error: jsonError(404, "vaka_not_connected") };
    }
    const result = await vakaFetch<{ correlationId?: string }>(
      env,
      `/v1/reservations/${encodeURIComponent(parsed.externalId)}`,
      { method: "DELETE", apiKey: integration.api_key }
    );
    if (!result.ok) {
      const detail = extractVakaErrorDetail(result.data, "vaka_cancel_failed");
      await invalidateReservationCaches(env, {
        tenantId: String(auth.tenant.id),
        deviceId: integration.device_id,
      });
      await bumpTenantLastChanged(env.DB, String(auth.tenant.id));
      return { error: jsonError(result.status >= 400 ? result.status : 502, detail) };
    }
    const correlationId = String(result.data?.correlationId || "").trim() || crypto.randomUUID();
    await putWriteStatus(env, correlationId, {
      tenantId: String(auth.tenant.id),
      kind: "cancel",
      status: "pending",
      reservationId: parsed.externalId,
      createdAt: Date.now(),
    });
    await invalidateReservationCaches(env, {
      tenantId: String(auth.tenant.id),
      deviceId: integration.device_id,
    });
    await bumpTenantLastChanged(env.DB, String(auth.tenant.id));

    const already = await getWriteStatusRecord(env, correlationId);
    if (already?.status === "failed") {
      return { error: jsonError(409, already.error || "vaka_cancel_failed") };
    }
    if (already?.status === "succeeded") {
      return { ok: true as const };
    }

    return { pending: true as const, write_id: correlationId };
  },

  async getWriteStatus(env, auth, writeId): Promise<WriteStatus | null> {
    const correlationId = String(writeId || "").trim();
    if (!correlationId) return null;

    const record = await getWriteStatusRecord(env, correlationId);
    if (!record) return null;
    if (record.tenantId && record.tenantId !== String(auth.tenant.id)) return null;

    if (record.status === "failed") {
      return { status: "failed", error: record.error || "vaka_write_failed" };
    }
    if (record.status === "succeeded") {
      return {
        status: "succeeded",
        booking_id: record.reservationId ? encodeExternalId("vaka", record.reservationId) : undefined,
      };
    }

    const createdAt = Number(record.createdAt || 0);
    if (createdAt > 0 && Date.now() - createdAt > WRITE_PENDING_MAX_MS) {
      await putWriteStatus(env, correlationId, {
        ...record,
        status: "failed",
        error: "write_timeout",
      });
      await bumpTenantLastChanged(env.DB, String(auth.tenant.id));
      return { status: "failed", error: "write_timeout" };
    }

    // Webhook is the fast path (D1 already terminal above). Otherwise reconcile via Reservations API.
    try {
      const reconciled = await reconcilePendingWrite(env, auth, correlationId, record);
      if (reconciled) return reconciled;
    } catch (err) {
      console.error("VAKA write-status reconcile failed", err);
    }
    return { status: "pending" };
  },
};

const timesCloseEnough = (a: string | undefined, b: string | undefined, skewMs = 60_000) => {
  const am = Date.parse(String(a || ""));
  const bm = Date.parse(String(b || ""));
  if (!Number.isFinite(am) || !Number.isFinite(bm)) return false;
  return Math.abs(am - bm) <= skewMs;
};

const reconcilePendingWrite = async (
  env: Env,
  auth: ProviderAuthContext,
  correlationId: string,
  record: VakaWriteRecord
): Promise<WriteStatus | null> => {
  const integration = await requireIntegration(env, String(auth.tenant.id));
  if (!integration) return null;

  if (record.kind === "create") {
    const resourceId = String(record.resourceId || "").trim();
    const vakaUserId = String(record.vakaUserId || "").trim();
    if (!resourceId || !vakaUserId || !record.startTime) return null;
    const reservations = await getReservationsByUser(env, integration.api_key, vakaUserId, {
      skipCache: true,
    });
    const match = reservations.find((r) => {
      if (String(r.resourceId) !== resourceId) return false;
      if (isServiceReservation(r)) return false;
      // Prefer exact UTC instant, then Stockholm wall-clock (Axema display), never date-only.
      if (timesCloseEnough(r.startTime, record.startTime) && timesCloseEnough(r.endTime, record.endTime)) {
        return true;
      }
      return (
        formatVakaWallDate(String(r.startTime || "")) === formatVakaWallDate(String(record.startTime || "")) &&
        formatVakaWallClock(String(r.startTime || "")) === formatVakaWallClock(String(record.startTime || "")) &&
        formatVakaWallClock(String(r.endTime || "")) === formatVakaWallClock(String(record.endTime || ""))
      );
    });
    if (!match?.id) return null;
    await putWriteStatus(env, correlationId, {
      ...record,
      status: "succeeded",
      reservationId: String(match.id),
    });
    await bumpTenantLastChanged(env.DB, String(auth.tenant.id));
    return { status: "succeeded", booking_id: encodeExternalId("vaka", String(match.id)) };
  }

  if (record.kind === "cancel") {
    const reservationId = String(record.reservationId || "").trim();
    if (!reservationId) return null;
    const apartmentId = String(auth.user.apartment_id || "").trim();
    if (!apartmentId) return null;
    const users = await getUsersByApartment(env, integration.api_key, apartmentId);
    const vakaUserId = String(users[0]?.userId || "").trim();
    if (!vakaUserId) return null;
    const reservations = await getReservationsByUser(env, integration.api_key, vakaUserId, {
      skipCache: true,
    });
    if (reservations.some((r) => String(r.id) === reservationId)) return null;
    await putWriteStatus(env, correlationId, { ...record, status: "succeeded" });
    await bumpTenantLastChanged(env.DB, String(auth.tenant.id));
    return { status: "succeeded", booking_id: encodeExternalId("vaka", reservationId) };
  }

  return null;
};
