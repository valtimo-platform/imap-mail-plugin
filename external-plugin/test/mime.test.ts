/*
 * Copyright 2026 Ritense BV, the Netherlands.
 *
 * Licensed under EUPL, Version 1.2 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * https://joinup.ec.europa.eu/collection/eupl/eupl-text-eupl-12
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" basis,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { describe, expect, it } from "vitest";
import { chooseBody, MAX_LISTED_ATTACHMENTS, planMessage, safeFileName, type StructureNode } from "../src/mime.js";

const text = (part: string, size = 10): StructureNode => ({ part, type: "text/plain", size });
const html = (part: string, size = 20): StructureNode => ({ part, type: "text/html", size });

describe("planMessage", () => {
  it("reads a single-part message as section 1", () => {
    expect(planMessage({ type: "text/plain", size: 5 })).toEqual({
      text: { part: "1", size: 5 },
      preferHtml: false,
      attachments: [],
      attachmentCount: 0,
    });
  });

  it("prefers HTML in multipart/alternative", () => {
    const plan = planMessage({ type: "multipart/alternative", childNodes: [text("1"), html("2")] });
    expect(plan).toMatchObject({ text: { part: "1" }, html: { part: "2" }, preferHtml: true });
  });

  it("lists attachments by disposition or filename without downloading them", () => {
    const plan = planMessage({
      type: "multipart/mixed",
      childNodes: [
        { type: "multipart/alternative", part: "1", childNodes: [text("1.1"), html("1.2")] },
        { part: "2", type: "application/pdf", disposition: "attachment", dispositionParameters: { filename: "besluit.pdf" }, size: 1234 },
        { part: "3", type: "image/png", parameters: { name: "foto.png" }, size: 99 },
        { part: "4", type: "image/gif", disposition: "inline", id: "<logo@x>", size: 5 },
      ],
    });
    expect(plan.text).toEqual({ part: "1.1", size: 10 });
    expect(plan.html).toEqual({ part: "1.2", size: 20 });
    expect(plan.attachments).toEqual([
      { fileName: "besluit.pdf", contentType: "application/pdf", sizeInBytes: 1234 },
      { fileName: "foto.png", contentType: "image/png", sizeInBytes: 99 },
    ]);
    expect(plan.attachmentCount).toBe(2);
  });

  it("keeps the first body part of each type", () => {
    const plan = planMessage({ type: "multipart/mixed", childNodes: [text("1"), text("2"), html("3")] });
    expect(plan).toMatchObject({ text: { part: "1" }, html: { part: "3" }, preferHtml: false });
  });

  it("treats an inline text part with a filename as body", () => {
    const plan = planMessage({
      type: "multipart/mixed",
      childNodes: [{ part: "1", type: "text/plain", disposition: "inline", dispositionParameters: { filename: "a.txt" } }],
    });
    expect(plan.text?.part).toBe("1");
    expect(plan.attachmentCount).toBe(0);
  });

  it("stops walking past the depth limit", () => {
    let node: StructureNode = text("deep");
    for (let i = 0; i < 12; i++) node = { type: "multipart/mixed", childNodes: [node] };
    expect(planMessage(node).text).toBeUndefined();
  });

  it("counts every attachment but lists at most the limit", () => {
    const childNodes = Array.from({ length: MAX_LISTED_ATTACHMENTS + 5 }, (_, i) => ({
      part: String(i + 1),
      type: "application/octet-stream",
      disposition: "attachment",
    }));
    const plan = planMessage({ type: "multipart/mixed", childNodes });
    expect(plan.attachments).toHaveLength(MAX_LISTED_ATTACHMENTS);
    expect(plan.attachmentCount).toBe(MAX_LISTED_ATTACHMENTS + 5);
  });

  it("ignores an empty structure", () => {
    expect(planMessage(undefined)).toEqual({ preferHtml: false, attachments: [], attachmentCount: 0 });
  });
});

describe("safeFileName", () => {
  const named = (filename: string): StructureNode => ({ type: "application/pdf", dispositionParameters: { filename } });

  it("strips path traversal and unsafe characters", () => {
    expect(safeFileName(named("../../../etc/passwd"), 0)).toBe("passwd");
    expect(safeFileName(named("C:\\Users\\x\\rapport (1).pdf"), 0)).toBe("rapport _1_.pdf");
    expect(safeFileName(named("ünïcödé.txt"), 0)).toBe("_n_c_d_.txt");
  });

  it("falls back to a positional name", () => {
    expect(safeFileName(named("..."), 2)).toBe("attachment-3");
    expect(safeFileName({ type: "image/png" }, 0)).toBe("attachment-1");
  });

  it("uses the Content-ID when there is no filename", () => {
    expect(safeFileName({ type: "image/png", id: "<logo@example.com>" }, 0)).toBe("logo_example.com");
  });

  it("caps the length", () => {
    expect(safeFileName(named(`${"a".repeat(300)}.pdf`), 0)).toHaveLength(200);
  });
});

describe("chooseBody", () => {
  it("follows the classic rule", () => {
    expect(chooseBody(true, true, true)).toBe("html");
    expect(chooseBody(true, true, false)).toBe("text");
    expect(chooseBody(false, true, false)).toBe("html");
    expect(chooseBody(false, false, false)).toBe("none");
  });
});
