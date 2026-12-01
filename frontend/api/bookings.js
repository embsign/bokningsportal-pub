// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import { apiRequest } from "./client.js";

const formatDayLabel = (date) =>
  date
    .toLocaleDateString("sv-SE", { weekday: "short" })
    .replace(".", "")
    .replace(/^./, (char) => char.toUpperCase());

const formatDateLabel = (date) => `${date.getDate()}/${date.getMonth() + 1}`;

export const getCurrentBookings = async ({ skipEtag = false } = {}) => {
  const { bookings } = await apiRequest(
    "/bookings/current",
    skipEtag ? { skipEtag: true } : undefined
  );
  return bookings.map((booking) => {
    const date = new Date(booking.date);
    return {
      id: booking.id,
      source: booking.source || "local",
      bookingObjectId: booking.booking_object_id,
      groupId: booking.booking_group_id || "",
      startTime: booking.start_time || "",
      endTime: booking.end_time || "",
      serviceName: booking.service_name,
      bookingMessage: booking.booking_confirmation_message || "",
      dayLabel: formatDayLabel(date),
      dateLabel: formatDateLabel(date),
      timeLabel: booking.time_label,
      durationLabel: booking.duration_label || "",
      billingLabel: booking.billing_label || "",
      status: booking.status,
    };
  });
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const pollWriteStatus = async (
  writeId,
  // Keep the wait bounded so a stuck pending fails with write_timeout instead of feeling frozen.
  { timeoutMs = 35_000, intervalMs = 800, maxAttempts = 40 } = {}
) => {
  const started = Date.now();
  let attempts = 0;
  // Hard caps against infinite retries: time budget + attempt budget.
  while (attempts < maxAttempts && Date.now() - started < timeoutMs) {
    attempts += 1;
    // skipEtag: pending→succeeded must not be sticky via 304/ETag while polling.
    const status = await apiRequest(`/bookings/write-status/${encodeURIComponent(writeId)}`, {
      skipEtag: true,
    });
    if (status?.status === "succeeded") {
      return status;
    }
    if (status?.status === "failed") {
      const error = new Error(status.error || "write_failed");
      error.detail = status.error || "write_failed";
      throw error;
    }
    await sleep(intervalMs);
  }
  const error = new Error("write_timeout");
  error.detail = "write_timeout";
  throw error;
};

/** Create booking; if provider returns pending, wait until confirmed (hourglass UX). */
export const createBooking = async (payload) => {
  const result = await apiRequest("/bookings", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (result?.kind === "pending" && result.write_id) {
    const status = await pollWriteStatus(result.write_id);
    return {
      kind: "booking",
      booking_id: status.booking_id || null,
    };
  }
  return result;
};

export const cancelBooking = async (bookingId) => {
  const result = await apiRequest(`/bookings/${bookingId}`, { method: "DELETE" });
  if (result?.kind === "pending" && result.write_id) {
    await pollWriteStatus(result.write_id);
    return null;
  }
  return result;
};
