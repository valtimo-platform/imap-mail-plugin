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

// Plans what to download from an IMAP BODYSTRUCTURE, mirroring the classic MailMessageParser walk,
// without fetching any attachment bytes. Inbound mail is attacker-controlled: depth, count and
// filename length are bounded.

export interface StructureNode {
  part?: string;
  type: string;
  parameters?: Record<string, string>;
  id?: string;
  size?: number;
  disposition?: string;
  dispositionParameters?: Record<string, string>;
  childNodes?: StructureNode[];
}

export interface BodyPartRef {
  part: string;
  size: number;
}

export interface AttachmentInfo {
  fileName: string;
  contentType: string;
  sizeInBytes: number;
}

export interface MessagePlan {
  text?: BodyPartRef;
  html?: BodyPartRef;
  preferHtml: boolean;
  attachments: AttachmentInfo[];
  attachmentCount: number;
}

export const MAX_MULTIPART_DEPTH = 10;
export const MAX_LISTED_ATTACHMENTS = 100;
export const MAX_FILENAME_LENGTH = 200;

const UNSAFE_FILENAME_CHARS = /[^A-Za-z0-9._\- ]/g;

export function planMessage(root: StructureNode | undefined): MessagePlan {
  const plan: MessagePlan = { preferHtml: false, attachments: [], attachmentCount: 0 };
  if (root) walk(root, plan, 0, true);
  return plan;
}

function walk(node: StructureNode, plan: MessagePlan, depth: number, isRoot: boolean): void {
  if (depth > MAX_MULTIPART_DEPTH) return;
  const type = node.type.toLowerCase();

  if (type.startsWith("multipart/")) {
    for (const child of node.childNodes ?? []) walk(child, plan, depth + 1, false);
    if (type === "multipart/alternative") plan.preferHtml = true;
    return;
  }

  if (isAttachment(node, type)) {
    plan.attachmentCount++;
    if (plan.attachments.length < MAX_LISTED_ATTACHMENTS) {
      plan.attachments.push({
        fileName: safeFileName(node, plan.attachmentCount - 1),
        contentType: type,
        sizeInBytes: node.size ?? 0,
      });
    }
    return;
  }

  // A single-part message has no part number; its body is section 1.
  const ref: BodyPartRef = { part: node.part ?? (isRoot ? "1" : ""), size: node.size ?? 0 };
  if (!ref.part) return;
  if (type === "text/html") plan.html ??= ref;
  else if (type === "text/plain") plan.text ??= ref;
}

function fileNameOf(node: StructureNode): string | undefined {
  return node.dispositionParameters?.filename ?? node.parameters?.name;
}

// A part with a filename counts as an attachment even without Content-Disposition; some clients omit it.
function isAttachment(node: StructureNode, type: string): boolean {
  const disposition = node.disposition?.toLowerCase();
  if (disposition === "attachment") return true;
  const fileName = fileNameOf(node);
  if (disposition === "inline") return !!fileName && !type.startsWith("text/");
  return !!fileName && fileName.trim() !== "";
}

export function safeFileName(node: StructureNode, index: number): string {
  const raw = fileNameOf(node) ?? node.id?.replace(/^<|>$/g, "");
  const sanitised = raw
    ?.split("/")
    .pop()
    ?.split("\\")
    .pop()
    ?.replace(UNSAFE_FILENAME_CHARS, "_")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .slice(0, MAX_FILENAME_LENGTH);
  return sanitised && sanitised.trim() ? sanitised : `attachment-${index + 1}`;
}

export type BodyChoice = "html" | "text" | "none";

// HTML wins only for multipart/alternative siblings (or when it is all there is); elsewhere an HTML
// part is as likely to be a signature or disclaimer.
export function chooseBody(hasText: boolean, hasHtml: boolean, preferHtml: boolean): BodyChoice {
  if (hasHtml && (preferHtml || !hasText)) return "html";
  if (hasText) return "text";
  return "none";
}
