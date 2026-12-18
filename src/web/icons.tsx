/** @jsxImportSource hono/jsx */
/**
 * The Lucide icons the pages use, as one SVG sprite of `<symbol>`s rendered
 * once per page and referenced with `<use href="#lucide-name">`.
 *
 * Lucide (https://lucide.dev), lucide-static v1.94.0, ISC licence:
 * Copyright (c) 2026 Lucide Icons and Contributors. Permission to use,
 * copy, modify, and/or distribute this software for any purpose with or
 * without fee is hereby granted, provided that the above copyright notice
 * and this permission notice appear in all copies. THE SOFTWARE IS
 * PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES.
 */
import { raw } from "hono/html";

/** Inner markup of each icon, keyed by its Lucide name. */
const ICONS = {
  check: `<path d="M20 6 9 17l-5-5" />`,
  "circle-alert": `<circle cx="12" cy="12" r="10" /> <line x1="12" x2="12" y1="8" y2="12" /> <line x1="12" x2="12.01" y1="16" y2="16" />`,
  "circle-check": `<circle cx="12" cy="12" r="10" /> <path d="m16 9-5.5 5.5L8 12" />`,
  info: `<circle cx="12" cy="12" r="10" /> <path d="M12 16v-4" /> <path d="M12 8h.01" />`,
  "log-out": `<path d="m16 17 5-5-5-5" /> <path d="M21 12H9" /> <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />`,
  "notebook-pen": `<path d="M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4" /> <path d="M2 6h4" /> <path d="M2 10h4" /> <path d="M2 14h4" /> <path d="M2 18h4" /> <path d="M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z" />`,
  plug: `<path d="M12 22v-5" /> <path d="M15 8V2" /> <path d="M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z" /> <path d="M9 8V2" />`,
  "refresh-cw": `<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" /> <path d="M21 3v5h-5" /> <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" /> <path d="M8 16H3v5" />`,
  "trash-2": `<path d="M10 11v6" /> <path d="M14 11v6" /> <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /> <path d="M3 6h18" /> <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />`,
  "triangle-alert": `<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" /> <path d="M12 9v4" /> <path d="M12 17h.01" />`,
  vault: `<rect width="18" height="18" x="3" y="3" rx="2" /> <circle cx="7.5" cy="7.5" r=".5" fill="currentColor" /> <path d="m7.9 7.9 2.7 2.7" /> <circle cx="16.5" cy="7.5" r=".5" fill="currentColor" /> <path d="m13.4 10.6 2.7-2.7" /> <circle cx="7.5" cy="16.5" r=".5" fill="currentColor" /> <path d="m7.9 16.1 2.7-2.7" /> <circle cx="16.5" cy="16.5" r=".5" fill="currentColor" /> <path d="m13.4 13.4 2.7 2.7" /> <circle cx="12" cy="12" r="2" />`,
} as const;

/** The name of an icon in the sprite. */
export type IconName = keyof typeof ICONS;

const SPRITE = `<!-- Lucide icons (https://lucide.dev), ISC licence: Copyright (c) Lucide Contributors. --><svg xmlns="http://www.w3.org/2000/svg" hidden>${Object.entries(
  ICONS,
)
  .map(
    ([name, body]) =>
      `<symbol id="lucide-${name}" viewBox="0 0 24 24">${body}</symbol>`,
  )
  .join("")}</svg>`;

/**
 * The sprite holding every icon; render it once, first in `<body>`.
 *
 * @returns the hidden SVG sprite
 */
export function IconSprite() {
  return raw(SPRITE);
}

/**
 * An icon from the sprite, decorative beside its label.
 *
 * @param props - the icon name and an optional extra class
 * @returns the inline SVG reference
 */
export function Icon(props: { name: IconName; class?: string }) {
  return (
    <svg
      class={props.class ? `gambol-icon ${props.class}` : "gambol-icon"}
      aria-hidden="true"
    >
      <use href={`#lucide-${props.name}`} />
    </svg>
  );
}
