// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import type { Env } from "../types.js";

export type BookingProviderId = "local" | "vaka";

export type ServiceCapabilities = {
  canBlock: boolean;
  canUnblock: boolean;
  awaitWriteConfirmation: boolean;
};

export type ProviderService = {
  id: string;
  source: BookingProviderId;
  name: string;
  description: string;
  booking_type: "time-slot" | "full-day";
  slot_duration_minutes: number | null;
  full_day_start_time: string | null;
  full_day_end_time: string | null;
  time_slot_start_time: string | null;
  time_slot_end_time: string | null;
  window_min_days: number;
  window_max_days: number;
  next_available: string;
  next_available_start: string;
  booking_confirmation_message: string;
  price_weekday_cents?: number;
  price_weekend_cents?: number;
  price_monday_cents?: number;
  price_tuesday_cents?: number;
  price_wednesday_cents?: number;
  price_thursday_cents?: number;
  price_friday_cents?: number;
  price_saturday_cents?: number;
  price_sunday_cents?: number;
  group_id?: string | null;
  max_bookings_limit?: number | null;
  max_bookings_scope?: string | null;
  max_bookings_reached?: boolean;
  capabilities: ServiceCapabilities;
};

export type AvailabilitySlot = {
  id: string;
  label: string;
  status: "available" | "booked" | "mine" | "disabled" | "blocked";
  start_time: string;
  end_time: string;
  price_cents?: number | null;
  booking_id?: string | null;
  booked_by_apartment_id?: string | null;
  block_id?: string | null;
};

export type WeekAvailabilityDay = {
  date: string;
  slots: AvailabilitySlot[];
};

export type MonthAvailabilityDay = {
  date: string;
  status: "available" | "booked" | "mine" | "disabled" | "blocked";
  booking_id?: string | null;
  booked_by_apartment_id?: string | null;
  block_id?: string | null;
};

export type CurrentBooking = {
  id: string;
  source: BookingProviderId;
  service_name: string;
  booking_confirmation_message: string;
  booking_object_id: string;
  booking_group_id?: string | null;
  date: string;
  time_label: string;
  /** Provider-formatted length for GUI summaries, e.g. `1 dygn` / `18 timmar`. */
  duration_label?: string;
  /** Provider-formatted billing for GUI summaries, e.g. `Hanteras av Axema`. */
  billing_label?: string;
  status: "mine" | "blocked";
  start_time?: string;
  end_time?: string;
};

export type CreateBookingInput = {
  bookingObjectId: string;
  startTime: string;
  endTime: string;
  action: "book" | "block";
  bookingForUserId?: string;
  blockReason?: string;
};

export type CreateBookingResult =
  | { kind: "booking"; booking_id: string }
  | { kind: "block"; booking_block_id: string }
  | { kind: "pending"; write_id: string; await_confirmation: true };

export type WriteStatus =
  | { status: "pending" }
  | { status: "succeeded"; booking_id?: string }
  | { status: "failed"; error: string };

export type ProviderAuthContext = {
  user: any;
  tenant: any;
};

export type BookingProvider = {
  id: BookingProviderId;
  isActiveForTenant: (env: Env, tenantId: string) => Promise<boolean>;
  listServices: (env: Env, auth: ProviderAuthContext) => Promise<ProviderService[]>;
  getWeekAvailability: (
    env: Env,
    auth: ProviderAuthContext,
    bookingObjectId: string,
    weekStart: string,
    nowUtc: Date
  ) => Promise<WeekAvailabilityDay[] | null>;
  getMonthAvailability: (
    env: Env,
    auth: ProviderAuthContext,
    bookingObjectId: string,
    month: string,
    nowUtc: Date
  ) => Promise<MonthAvailabilityDay[] | null>;
  listCurrentBookings: (env: Env, auth: ProviderAuthContext, nowIso: string) => Promise<CurrentBooking[]>;
  createBooking: (
    env: Env,
    auth: ProviderAuthContext,
    input: CreateBookingInput
  ) => Promise<CreateBookingResult | { error: Response }>;
  cancelBooking: (
    env: Env,
    auth: ProviderAuthContext,
    bookingId: string
  ) => Promise<{ ok: true } | { pending: true; write_id: string } | { error: Response } | null>;
  getWriteStatus: (env: Env, auth: ProviderAuthContext, writeId: string) => Promise<WriteStatus | null>;
};
