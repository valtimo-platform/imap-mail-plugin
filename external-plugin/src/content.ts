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

import { type AttachmentInfo, chooseBody } from "./mime.js";

export interface Address {
  name?: string;
  address?: string;
}

/** What the poller knows about one message before downloading any body part. */
export interface MessageSummary {
  uid: number;
  messageId?: string;
  from: Address[];
  to: Address[];
  cc: Address[];
  subject?: string;
  sentAt?: Date;
  receivedAt?: Date;
  inReplyTo?: string;
  referencesHeader?: string;
  size?: number;
}

export interface MailBodies {
  text?: string;
  html?: string;
  preferHtml: boolean;
  attachments: AttachmentInfo[];
  attachmentCount: number;
}

// Per body variant in the case document. A body past this is cut off and flagged, never dropped.
export const MAX_DOCUMENT_BODY_CHARS = 256 * 1024;

const MESSAGE_ID_PATTERN = /<[^<>\s]+>/g;

/** Same forms as the classic identityOf; IMAP always has a UID, so no digest fallback. */
export function identityOf(summary: MessageSummary, host: string, folder: string, uidValidity: bigint | number): string {
  const messageId = summary.messageId?.trim();
  if (messageId) return `msgid:${messageId}`;
  return `uid:${host}/${folder}/${uidValidity.toString()}/${summary.uid}`;
}

export function senderOf(summary: MessageSummary): Address | undefined {
  return summary.from.find((a) => a.address) ?? summary.from[0];
}

export function addressesOf(list: Address[]): string[] {
  return list.map((a) => a.address).filter((a): a is string => !!a);
}

export function threadReferences(summary: MessageSummary): string[] {
  const found = [summary.referencesHeader ?? "", summary.inReplyTo ?? ""].flatMap((v) => v.match(MESSAGE_ID_PATTERN) ?? []);
  return [...new Set(found)];
}

function truncate(value: string): { value: string; truncated: boolean } {
  return value.length > MAX_DOCUMENT_BODY_CHARS
    ? { value: value.slice(0, MAX_DOCUMENT_BODY_CHARS), truncated: true }
    : { value, truncated: false };
}

const isoOf = (date: Date | undefined): string | undefined =>
  date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;

/**
 * The case document content for one mail. Field names are the classic plugin's process variable
 * names, minus the resource ids: bodies are inline, attachments are metadata only.
 */
export function toDocumentContent(identity: string, summary: MessageSummary, bodies: MailBodies): Record<string, unknown> {
  const text = bodies.text?.trim() ? truncate(bodies.text) : undefined;
  const html = bodies.html?.trim() ? truncate(bodies.html) : undefined;
  const choice = chooseBody(!!text, !!html, bodies.preferHtml);
  const body = choice === "html" ? html : choice === "text" ? text : undefined;
  const sender = senderOf(summary);

  const content: Record<string, unknown> = {
    mailIdentity: identity,
    mailRecipients: addressesOf(summary.to),
    mailCcRecipients: addressesOf(summary.cc),
    mailReferences: threadReferences(summary),
    mailBody: body?.value ?? "",
    mailBodyIsHtml: choice === "html",
    mailBodyTruncated: !!(text?.truncated || html?.truncated),
    mailAttachments: bodies.attachments,
    mailAttachmentCount: bodies.attachmentCount,
  };
  // Left out rather than null, as the classic plugin leaves these variables unset.
  const optional: Record<string, string | undefined> = {
    mailMessageId: summary.messageId?.trim() || undefined,
    mailSender: sender?.address,
    mailSenderName: sender?.name?.trim() || undefined,
    mailSubject: summary.subject,
    mailReceivedAt: isoOf(summary.receivedAt),
    mailSentAt: isoOf(summary.sentAt),
    mailBodyText: text?.value,
    mailBodyHtml: html?.value,
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) content[key] = value;
  }
  return content;
}
