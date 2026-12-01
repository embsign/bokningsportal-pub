// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import { createElement } from "../hooks/dom.js";
import { BookingObjectsTable } from "../components/BookingObjectsTable.js";
import { BookingScreensSection } from "../components/BookingScreensSection.js";
import { UserList } from "../components/UserList.js";

const sectionCard = ({ title, description, actions, content }) =>
  createElement("div", {
    className: "admin-section card",
    children: [
      createElement("div", {
        className: "admin-section-header",
        children: [
          createElement("div", {
            children: [
              createElement("div", { className: "admin-section-title", text: title }),
              description
                ? createElement("div", { className: "admin-section-desc", text: description })
                : null,
            ].filter(Boolean),
          }),
          createElement("div", {
            className: "admin-section-actions",
            children: actions,
          }),
        ],
      }),
      content || null,
    ].filter(Boolean),
  });

export const AdminDashboard = ({
  adminUser,
  users,
  userQuery,
  userListError,
  bookingObjects,
  bookingScreens,
  vakaIntegration,
  vakaApprovalIdDraft,
  vakaBusy,
  vakaError,
  onVakaApprovalIdChange,
  onVakaConnect,
  onVakaDisconnect,
  onAdd,
  onCopy,
  onEdit,
  onAddUser,
  onImportUsers,
  onDownloadAllQrPdf,
  allQrPdfLoading,
  onEditUser,
  onDeleteUser,
  onUserQueryChange,
  onCreateReport,
  onOpenOrderScreens,
  onOpenOwnTabletModal,
  onCloseOwnTabletModal,
  onOpenPairScreen,
  onCloseOrderScreens,
  onConfirmOrderScreens,
  onClosePairScreen,
  onConfirmPairScreen,
  onPairCodeInput,
  onPairNameInput,
  onEditScreen,
  onDeleteScreen,
  onCloseEditScreen,
  onConfirmEditScreen,
  onEditScreenNameInput,
  orderScreensModalOpen,
  ownTabletModalOpen,
  kioskWebTabletUrl,
  pairScreenModalOpen,
  editScreenModalOpen,
  pairScreenCode,
  pairScreenName,
  editScreenName,
  modal,
  importModal,
  editUserModal,
  reportModal,
  confirmModal,
}) => {
  const userSection = sectionCard({
    title: "Lägenheter",
    description: "Hantera lägenheter och behörigheter.",
    actions: [
      createElement("button", {
        className: "secondary-button admin-btn-add",
        text: "Lägg till",
        onClick: onAddUser,
      }),
      createElement("button", {
        className: "secondary-button admin-btn-add",
        text: "Importera",
        onClick: onImportUsers,
      }),
      createElement("button", {
        className: "secondary-button admin-btn-add",
        text: allQrPdfLoading ? "Laddar PDF…" : "Alla QR-koder (PDF)",
        attrs: { disabled: allQrPdfLoading ? "disabled" : null },
        onClick: onDownloadAllQrPdf,
      }),
    ],
    content: createElement("div", {
      className: "admin-section-content",
      children: [
        userListError ? createElement("div", { className: "form-error", text: userListError }) : null,
        UserList({
          users: users || [],
          query: userQuery || "",
          onQueryChange: onUserQueryChange,
          onPrimaryAction: onEditUser,
          primaryLabel: "Redigera",
          onDelete: onDeleteUser,
          emptyText: "Inga användare ännu.",
        }),
      ].filter(Boolean),
    }),
  });

  const bookingTable = BookingObjectsTable({
    bookingObjects,
    onEdit,
    onCopy,
  });

  const bookingSection = sectionCard({
    title: "Bokningsobjekt",
    description: "Skapa och hantera resurser som kan bokas.",
    actions: [
      createElement("button", {
        className: "secondary-button admin-btn-add",
        text: "Lägg till",
        onClick: () => onAdd(),
      }),
    ],
    content: bookingTable,
  });

  const reportsSection = sectionCard({
    title: "Debiteringsunderlag / Rapporter",
    description: "Export och sammanställningar för debitering.",
    actions: [
      createElement("button", {
        className: "secondary-button admin-btn-add",
        text: "Skapa rapport",
        onClick: onCreateReport,
      }),
    ],
  });

  const vakaConnected = Boolean(vakaIntegration?.connected);
  const vakaSection = sectionCard({
    title: "VAKA Online",
    description: vakaConnected
      ? `Ansluten${vakaIntegration?.customer_name ? `: ${vakaIntegration.customer_name}` : ""}${
          vakaIntegration?.organisation_number ? ` (org.nr ${vakaIntegration.organisation_number})` : ""
        }`
      : "Aktivera appen i VAKA Online (Automated Subscription Flow), vänta tills webhooken lyckats, ange godkännande-ID och anslut.",
    actions: vakaConnected
      ? [
          createElement("button", {
            className: "secondary-button admin-btn-delete",
            text: vakaBusy ? "Arbetar…" : "Koppla från",
            onClick: onVakaDisconnect,
            attrs: { disabled: Boolean(vakaBusy) },
          }),
        ]
      : [
          createElement("button", {
            className: "primary-button",
            text: vakaBusy ? "Ansluter…" : "Anslut",
            onClick: onVakaConnect,
            attrs: { disabled: Boolean(vakaBusy) || !String(vakaApprovalIdDraft || "").trim() },
          }),
        ],
    content: createElement("div", {
      className: "form-stack",
      children: [
        vakaError
          ? createElement("div", { className: "error-state", text: vakaError })
          : null,
        !vakaConnected
          ? createElement("label", {
              className: "form-subfield",
              children: [
                createElement("span", { text: "Godkännande-ID från VAKA Online" }),
                createElement("input", {
                  className: "input",
                  attrs: {
                    type: "text",
                    value: vakaApprovalIdDraft || "",
                    placeholder: "t.ex. 00000000-0000-0000-0000-000000000000",
                    autocomplete: "off",
                  },
                  onInput: (event) => onVakaApprovalIdChange?.(event.target.value),
                }),
              ],
            })
          : createElement("div", {
              className: "admin-section-desc",
              text: "Bokningsobjekt från VAKA visas tillsammans med lokala objekt för boende och administratörer.",
            }),
      ].filter(Boolean),
    }),
  });

  const bookingScreensSection = BookingScreensSection({
    bookingScreens,
    orderModalOpen: orderScreensModalOpen,
    ownTabletModalOpen,
    kioskWebTabletUrl,
    pairModalOpen: pairScreenModalOpen,
    editModalOpen: editScreenModalOpen,
    pairingCode: pairScreenCode,
    pairName: pairScreenName,
    editName: editScreenName,
    onOpenOrder: onOpenOrderScreens,
    onOpenOwnTabletModal,
    onCloseOwnTabletModal,
    onOpenPair: onOpenPairScreen,
    onCloseOrder: onCloseOrderScreens,
    onConfirmOrder: onConfirmOrderScreens,
    onClosePair: onClosePairScreen,
    onConfirmPair: onConfirmPairScreen,
    onPairCodeInput: onPairCodeInput,
    onPairNameInput: onPairNameInput,
    onEdit: onEditScreen,
    onDelete: onDeleteScreen,
    onCloseEdit: onCloseEditScreen,
    onConfirmEdit: onConfirmEditScreen,
    onEditNameInput: onEditScreenNameInput,
  });

  return createElement("section", {
    className: "admin-dashboard",
    children: [
      createElement("div", {
        className: "admin-welcome",
        children: [
          createElement("div", { className: "screen-title", text: "Admin Dashboard" }),
          createElement("div", {
            className: "screen-subtitle",
            text: `${adminUser.association} • ${adminUser.name}`,
          }),
        ],
      }),
      createElement("div", {
        className: "admin-grid",
        children: [userSection, bookingSection, bookingScreensSection, vakaSection, reportsSection],
      }),
      modal,
      importModal,
      editUserModal,
      reportModal,
      confirmModal,
    ],
  });
};
