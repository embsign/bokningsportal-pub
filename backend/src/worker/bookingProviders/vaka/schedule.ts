// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

export type VakaWeekSlot = {
  startMinutes: number;
  lengthMinutes: number;
};

/** Monday=0 … Sunday=6 (VAKA Week schedule). */
export type VakaWeekSchedule = VakaWeekSlot[][];

export const parseVakaWeekSchedule = (schedule: unknown): VakaWeekSchedule | null => {
  if (!Array.isArray(schedule) || schedule.length < 7) {
    return null;
  }
  const days: VakaWeekSchedule = [];
  for (let d = 0; d < 7; d += 1) {
    const daySlots = Array.isArray(schedule[d]) ? schedule[d] : [];
    const parsed: VakaWeekSlot[] = [];
    for (const slot of daySlots) {
      if (!Array.isArray(slot) || slot.length < 2) continue;
      const startMinutes = Number(slot[0]);
      const lengthMinutes = Number(slot[1]);
      if (!Number.isFinite(startMinutes) || !Number.isFinite(lengthMinutes) || lengthMinutes <= 0) {
        continue;
      }
      parsed.push({ startMinutes, lengthMinutes });
    }
    parsed.sort((a, b) => a.startMinutes - b.startMinutes);
    days.push(parsed);
  }
  return days;
};

/** True when every day that has slots has exactly one slot (→ full-day / month view). */
export const isSingleSlotPerDaySchedule = (week: VakaWeekSchedule): boolean => {
  let sawAny = false;
  for (const day of week) {
    if (day.length === 0) continue;
    sawAny = true;
    if (day.length !== 1) return false;
  }
  return sawAny;
};

const pad2 = (n: number) => String(n).padStart(2, "0");

export const formatClockFromMinutes = (minutesFromMidnight: number): string => {
  const normalized = ((minutesFromMidnight % (24 * 60)) + 24 * 60) % (24 * 60);
  const hh = Math.floor(normalized / 60);
  const mm = normalized % 60;
  return `${pad2(hh)}:${pad2(mm)}`;
};

export const formatSlotLabel = (startMinutes: number, lengthMinutes: number): string => {
  const endMinutes = startMinutes + lengthMinutes;
  const crossesMidnight = endMinutes > 24 * 60;
  const startLabel = formatClockFromMinutes(startMinutes);
  const endLabel = formatClockFromMinutes(endMinutes);
  return crossesMidnight ? `${startLabel}-${endLabel}(+)` : `${startLabel}-${endLabel}`;
};

const VAKA_WALL_TIME_ZONE = "Europe/Stockholm";

const wallTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();
const wallTimeFormatter = (timeZone: string) => {
  let formatter = wallTimeFormatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    wallTimeFormatterCache.set(timeZone, formatter);
  }
  return formatter;
};

/** Convert a wall-clock local time in `timeZone` to a UTC Date. */
export const zonedWallTimeToUtc = (
  year: number,
  monthIndex: number,
  day: number,
  hour: number,
  minute: number,
  timeZone = VAKA_WALL_TIME_ZONE
): Date => {
  // Iterate: interpret desired local wall time by correcting UTC guess against Intl parts.
  const formatter = wallTimeFormatter(timeZone);
  let utcMs = Date.UTC(year, monthIndex, day, hour, minute, 0, 0);
  for (let i = 0; i < 4; i += 1) {
    const parts = formatter.formatToParts(new Date(utcMs));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || "0");
    // Some engines emit hour "24" for midnight; normalize.
    const hourPart = get("hour") % 24;
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), hourPart, get("minute"), get("second"));
    const desired = Date.UTC(year, monthIndex, day, hour, minute, 0);
    const delta = desired - asUtc;
    if (delta === 0) break;
    utcMs += delta;
  }
  return new Date(utcMs);
};

/** VAKA schedule times are wall-clock in the device locale (Sweden → Europe/Stockholm). */
export const slotRangeIsoForDate = (
  dateYmd: string,
  startMinutes: number,
  lengthMinutes: number
): { startIso: string; endIso: string } => {
  const [y, m, d] = dateYmd.split("-").map(Number);
  const startHour = Math.floor(startMinutes / 60);
  const startMinute = startMinutes % 60;
  const start = zonedWallTimeToUtc(y, m - 1, d, startHour, startMinute);
  const end = new Date(start.getTime() + lengthMinutes * 60_000);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
};

/** Format for VAKA Reservations API examples: `yyyy-mm-ddThh:mmZ`. */
export const toVakaApiDateTime = (iso: string): string => {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}T${pad2(
    date.getUTCHours()
  )}:${pad2(date.getUTCMinutes())}Z`;
};

type VakaWallParts = { year: number; month: number; day: number; hour: number; minute: number };

/** Read an instant as Europe/Stockholm wall-clock parts (for labels / ICS floating times). */
export const toVakaWallParts = (isoOrDate: string | Date, timeZone = VAKA_WALL_TIME_ZONE): VakaWallParts | null => {
  const date = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = wallTimeFormatter(timeZone).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || "0");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
  };
};

export const formatVakaWallDate = (isoOrDate: string | Date): string => {
  const parts = toVakaWallParts(isoOrDate);
  if (!parts) {
    const raw = String(isoOrDate || "");
    return raw.slice(0, 10) || "";
  }
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
};

export const formatVakaWallClock = (isoOrDate: string | Date): string => {
  const parts = toVakaWallParts(isoOrDate);
  if (!parts) {
    const raw = String(isoOrDate || "");
    return raw.slice(11, 16) || "";
  }
  return `${pad2(parts.hour)}:${pad2(parts.minute)}`;
};

/** GUI time label in Axema/local wall clock, e.g. `15:00-12:00` or `15:00-12:00(+)` when overnight. */
export const formatVakaTimeLabel = (startIso: string, endIso: string): string => {
  const start = toVakaWallParts(startIso);
  const end = toVakaWallParts(endIso);
  if (!start || !end) {
    return `${String(startIso || "").slice(11, 16)}-${String(endIso || "").slice(11, 16)}`;
  }
  const startLabel = `${pad2(start.hour)}:${pad2(start.minute)}`;
  const endLabel = `${pad2(end.hour)}:${pad2(end.minute)}`;
  const crossesDay =
    end.year !== start.year || end.month !== start.month || end.day !== start.day;
  return crossesDay ? `${startLabel}-${endLabel}(+)` : `${startLabel}-${endLabel}`;
};

export const formatVakaNextAvailableLabel = (
  start: Date,
  bookingType: "full-day" | "time-slot"
): string => {
  const parts = toVakaWallParts(start);
  if (!parts) return "";
  const ymd = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
  if (bookingType === "full-day") return ymd;
  return `${ymd} ${pad2(parts.hour)}:${pad2(parts.minute)}`;
};

/** Length label for GUI from reservation span (Stockholm-agnostic; uses UTC instants). */
export const formatVakaDurationLabel = (startIso: string, endIso: string): string => {
  const startMs = Date.parse(String(startIso || ""));
  const endMs = Date.parse(String(endIso || ""));
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return "";
  }
  const hours = (endMs - startMs) / 3_600_000;
  if (Math.abs(hours - 24) < 0.05) {
    return "1 dygn";
  }
  if (Number.isInteger(hours)) {
    return `${hours} timmar`;
  }
  const rounded = Math.round(hours * 10) / 10;
  return `${String(rounded).replace(".", ",")} timmar`;
};

export const VAKA_BILLING_LABEL = "Hanteras av Axema";

/** JS getUTCDay: 0=Sun … 6=Sat → VAKA index 0=Mon … 6=Sun */
export const jsUtcDayToVakaWeekday = (jsUtcDay: number): number => (jsUtcDay + 6) % 7;

export const fullDayTimesFromSlot = (
  slot: VakaWeekSlot
): { fullDayStartTime: string; fullDayEndTime: string } => {
  const start = formatClockFromMinutes(slot.startMinutes);
  const end = formatClockFromMinutes(slot.startMinutes + slot.lengthMinutes);
  return { fullDayStartTime: start, fullDayEndTime: end };
};
