// Copyright (C) 2026 embsign AB
// SPDX-License-Identifier: AGPL-3.0-only

import { createElement } from "../hooks/dom.js";

/** Match http(s) URLs; trim common trailing punctuation from the captured URL. */
const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi;

const trimTrailingPunctuation = (url) => url.replace(/[.,;:!?)]+$/g, "");

/**
 * Split plain text into text nodes and safe <a> elements for http(s) URLs.
 * Does not interpret HTML — only auto-links bare URLs.
 */
export const linkifyToNodes = (raw) => {
  const text = String(raw || "");
  if (!text) {
    return [];
  }
  const nodes = [];
  let lastIndex = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const full = match[0];
    const url = trimTrailingPunctuation(full);
    const start = match.index ?? 0;
    if (!url) {
      continue;
    }
    if (start > lastIndex) {
      nodes.push(document.createTextNode(text.slice(lastIndex, start)));
    }
    nodes.push(
      createElement("a", {
        className: "booking-info-link",
        text: url,
        attrs: {
          href: url,
          target: "_blank",
          rel: "noopener noreferrer",
        },
      })
    );
    const trailing = full.slice(url.length);
    if (trailing) {
      nodes.push(document.createTextNode(trailing));
    }
    lastIndex = start + full.length;
  }
  if (lastIndex < text.length) {
    nodes.push(document.createTextNode(text.slice(lastIndex)));
  }
  return nodes;
};

export const bookingInfoHighlight = (message) => {
  const text = String(message || "").trim();
  if (!text) {
    return null;
  }
  return createElement("div", {
    className: "booking-info-highlight",
    children: linkifyToNodes(text),
  });
};
