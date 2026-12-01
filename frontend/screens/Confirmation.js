// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import { createElement } from "../hooks/dom.js";
import { BookingSummary } from "../components/BookingSummary.js";
import { calendarPlusIcon } from "../utils/icons.js";
import { bookingInfoHighlight } from "../utils/linkify.js";

const bookingErrorText = (errorDetail) => {
  const raw = String(errorDetail || "").trim();
  const normalized = raw.replace(/^external_create_failed:/i, "").trim();
  const lower = normalized.toLowerCase();

  if (normalized === "max_bookings_reached") {
    return "Du har nått max antal aktiva bokningar för den här bokningsgruppen. Avboka en aktiv bokning först.";
  }
  if (normalized === "outside_booking_window") {
    return "Vald tid ligger utanför tillåtet bokningsfönster.";
  }
  if (normalized === "blocked") {
    return "Tiden är blockerad och kan inte bokas.";
  }
  if (normalized === "target_user_not_found") {
    return "Vald användare hittades inte.";
  }
  if (normalized === "forbidden") {
    return "Du saknar behörighet att boka den här tiden.";
  }
  if (normalized === "write_timeout") {
    return "Bekräftelsen tog för lång tid. Kontrollera om bokningen syns under Mina bokningar, annars försök igen.";
  }
  if (normalized === "block_not_supported") {
    return "Blockering stöds inte för det här objektet.";
  }
  if (normalized === "apartment_required" || normalized === "vaka_user_not_found") {
    return "Lägenheten kunde inte kopplas till Axema/VAKA. Kontrollera lägenhetsnummer och försök igen.";
  }
  if (normalized === "vaka_not_connected") {
    return "Axema/VAKA är inte anslutet för föreningen.";
  }
  if (
    /limit\s*exceeded|too many reservations|max.*(reservation|bokning)/i.test(normalized) ||
    lower.includes("limitexceeded")
  ) {
    return "Axema avvisade bokningen: max antal reservationer är nått. Avboka en befintlig bokning för objektet och försök igen.";
  }
  if (
    normalized === "vaka_create_failed" ||
    normalized === "vaka_operation_failed" ||
    normalized === "vaka_write_failed" ||
    normalized === "write_failed"
  ) {
    return "Axema kunde inte skapa bokningen. Kontrollera om max antal reservationer är nått, eller försök igen.";
  }
  // Human-readable provider text (not a machine code).
  if (normalized && !/^[a-z0-9_.:-]+$/i.test(normalized) && normalized.length >= 8) {
    return normalized;
  }
  return "Kunde inte skapa bokningen. Försök igen.";
};

const calendarAction = ({ isKioskMode, calendarQrImageUrl, calendarDownloadUrl, bookingMessage }) => {
  if (!calendarDownloadUrl) {
    return null;
  }

  if (isKioskMode && calendarQrImageUrl) {
    return createElement("div", {
      className: "booking-complete-content confirmation-calendar-action",
      children: [
        bookingInfoHighlight(bookingMessage),
        createElement("div", {
          className: "screen-subtitle",
          text: "Skanna QR-koden för att lägga till bokningen i din mobilkalender.",
        }),
        createElement("img", {
          className: "confirmation-qr-image",
          attrs: {
            src: calendarQrImageUrl,
            alt: "QR-kod för kalenderfil",
          },
        }),
      ],
    });
  }

  return createElement("div", {
    className: "booking-complete-content confirmation-calendar-action",
    children: [
      bookingInfoHighlight(bookingMessage),
      createElement("div", {
        className: "calendar-download-actions",
        children: [
          createElement("div", {
            className: "calendar-download-help",
            text: "Tryck på kalenderikonen för att lägga till en kalendernotis i mobilen.",
          }),
          createElement("a", {
            className: "calendar-inline-link",
            children: [calendarPlusIcon()],
            attrs: {
              href: calendarDownloadUrl,
              title: "Ladda ner kalenderfil",
              "aria-label": "Ladda ner kalenderfil",
              target: "_blank",
              rel: "noopener noreferrer",
            },
          }),
        ],
      }),
    ],
  });
};

export const Confirmation = ({
  summary,
  state,
  errorDetail,
  maxBookingsReached,
  confirmed,
  isKioskMode,
  calendarQrImageUrl,
  calendarDownloadUrl,
  onBack,
  onConfirm,
  onAcknowledge,
  confirmDisabled,
  isAdminUser,
  adminUsers,
  bookingAction,
  bookingForUserId,
  onChangeBookingAction,
  onChangeBookingForUserId,
  canBlock = true,
  awaitingExternalConfirm = false,
}) => {
  const primaryActionLabel = bookingAction === "block" ? "Blockera" : "Boka";
  let content;
  if (state === "loading") {
    content = createElement("div", {
      className: "form-stack",
      children: [
        createElement("div", { className: "skeleton skeleton-card" }),
        awaitingExternalConfirm
          ? createElement("div", {
              className: "screen-subtitle",
              text: "Bekräftar bokning… Vänta tills den är klar.",
            })
          : null,
      ].filter(Boolean),
    });
  } else if (maxBookingsReached && !confirmed) {
    content = createElement("div", {
      className: "booking-warning-box",
      attrs: { role: "alert" },
      text: "Du har nått max antal aktiva bokningar för det här objektet. Avboka en aktiv bokning först.",
    });
  } else if (state === "error") {
    content = createElement("div", {
      className: "booking-warning-box",
      attrs: { role: "alert" },
      text: bookingErrorText(errorDetail),
    });
  } else if (!summary) {
    content = createElement("div", { className: "empty-state", text: "Ingen bokning att bekräfta." });
  } else if (confirmed) {
    content = calendarAction({
      isKioskMode,
      calendarQrImageUrl,
      calendarDownloadUrl,
      bookingMessage: summary?.bookingMessage || "",
    });
  } else {
    content = BookingSummary({ summary });
  }

  const showBookAction = !confirmed && !maxBookingsReached && state !== "error" && state !== "loading";
  const footer = confirmed
    ? createElement("div", {
        className: "modal-footer modal-footer-align-end",
        children: [
          createElement("button", {
            className: "primary-button",
            text: "OK",
            onClick: onAcknowledge,
          }),
        ],
      })
    : createElement("div", {
        className: showBookAction ? "modal-footer" : "modal-footer modal-footer-align-end",
        children: [
          createElement("button", {
            className: showBookAction ? "secondary-button" : "primary-button",
            text: "Tillbaka",
            onClick: onBack,
          }),
          showBookAction
            ? createElement("button", {
                className: "primary-button",
                text: primaryActionLabel,
                onClick: onConfirm,
                attrs: { disabled: confirmDisabled },
              })
            : null,
        ].filter(Boolean),
      });

  const adminControls =
    !confirmed && isAdminUser && state !== "error" && state !== "loading" && !maxBookingsReached
      ? createElement("div", {
          className: "form-stack",
          children: [
            createElement("label", {
              className: "form-subfield",
              children: [
                createElement("span", { text: "Åtgärd" }),
                createElement("select", {
                  className: "input",
                  onChange: (event) => onChangeBookingAction(event.target.value),
                  children: [
                    createElement("option", {
                      text: "Boka till mig",
                      attrs: { value: "self", selected: bookingAction === "self" },
                    }),
                    createElement("option", {
                      text: "Boka åt annan",
                      attrs: { value: "other", selected: bookingAction === "other" },
                    }),
                    canBlock
                      ? createElement("option", {
                          text: "Blockera tid",
                          attrs: { value: "block", selected: bookingAction === "block" },
                        })
                      : null,
                  ].filter(Boolean),
                }),
              ],
            }),
            bookingAction === "other"
              ? createElement("label", {
                  className: "form-subfield",
                  children: [
                    createElement("span", { text: "Välj användare" }),
                    createElement("select", {
                      className: "input",
                      onChange: (event) => onChangeBookingForUserId(event.target.value),
                      children: [
                        createElement("option", {
                          text: "Välj användare...",
                          attrs: { value: "", selected: !bookingForUserId },
                        }),
                        ...(adminUsers || []).map((user) =>
                          createElement("option", {
                            text: `${user.apartment_id}${user.house ? ` (${user.house})` : ""}`,
                            attrs: {
                              value: user.id,
                              selected: bookingForUserId === user.id,
                            },
                          })
                        ),
                      ],
                    }),
                  ],
                })
              : null,
          ].filter(Boolean),
        })
      : null;

  const modalTitle = confirmed
    ? "Bokning klar"
    : state === "error" || maxBookingsReached
      ? "Kunde inte boka"
      : "Bekräfta bokning";

  const modal = createElement("div", {
    className: "modal card",
    children: [
      createElement("div", { className: "modal-title", text: modalTitle }),
      confirmed
        ? createElement("div", {
            className: "screen-subtitle",
            text: "Tiden är nu bokad och markerad i schemat.",
          })
        : null,
      adminControls,
      content,
      footer,
    ].filter(Boolean),
  });

  return createElement("section", {
    className: "screen",
    children: [createElement("div", { className: "modal-overlay", children: [modal] })],
  });
};
