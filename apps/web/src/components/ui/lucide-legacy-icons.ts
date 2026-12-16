/*
 * ISC License
 *
 * Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2022.
 *
 * Permission to use, copy, modify, and/or distribute this software for any
 * purpose with or without fee is hereby granted, provided that the above
 * copyright notice and this permission notice appear in all copies.
 *
 * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
 * WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
 * MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
 * ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
 * WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
 * ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
 * OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
 */
import { createLucideIcon } from "lucide-react";
import { MOON_ICON_PATH } from "../../../../../packages/fanous-tokens/nav/mode-toggle.js";

// Glyphs retained from Lucide 0.487 (ISC). Lucide 1 changed these drawings.
export const CircleHelp = createLucideIcon("CircleHelp", [
  ["circle", { cx: "12", cy: "12", r: "10", key: "1" }],
  ["path", { d: "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", key: "2" }],
  ["path", { d: "M12 17h.01", key: "3" }],
]);

export const Copyright = createLucideIcon("Copyright", [
  ["circle", { cx: "12", cy: "12", r: "10", key: "1" }],
  ["path", { d: "M14.83 14.83a4 4 0 1 1 0-5.66", key: "2" }],
]);

export const FileCheck2 = createLucideIcon("FileCheck2", [
  ["path", { d: "M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4", key: "1" }],
  ["path", { d: "M14 2v4a2 2 0 0 0 2 2h4", key: "2" }],
  ["path", { d: "m3 15 2 2 4-4", key: "3" }],
]);

export const FileVideo = createLucideIcon("FileVideo", [
  ["path", { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z", key: "1" }],
  ["path", { d: "M14 2v4a2 2 0 0 0 2 2h4", key: "2" }],
  ["path", { d: "m10 11 5 3-5 3v-6Z", key: "3" }],
]);

export const FileX2 = createLucideIcon("FileX2", [
  ["path", { d: "M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4", key: "1" }],
  ["path", { d: "M14 2v4a2 2 0 0 0 2 2h4", key: "2" }],
  ["path", { d: "m8 12.5-5 5", key: "3" }],
  ["path", { d: "m3 12.5 5 5", key: "4" }],
]);

export const Music = createLucideIcon("Music", [
  ["path", { d: "M9 18V5l12-2v13", key: "1" }],
  ["circle", { cx: "6", cy: "18", r: "3", key: "2" }],
  ["circle", { cx: "18", cy: "16", r: "3", key: "3" }],
]);

export const Trash2 = createLucideIcon("Trash2", [
  ["path", { d: "M3 6h18", key: "1" }],
  ["path", { d: "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6", key: "2" }],
  ["path", { d: "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2", key: "3" }],
  ["line", { x1: "10", x2: "10", y1: "11", y2: "17", key: "4" }],
  ["line", { x1: "14", x2: "14", y1: "11", y2: "17", key: "5" }],
]);

export { CircleHelp as HelpCircle };

export const Moon = createLucideIcon("Moon", [
  ["path", { d: MOON_ICON_PATH, key: "crescent" }],
]);
