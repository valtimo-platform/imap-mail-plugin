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

import { ImapFlow, type FetchMessageObject, type MessageAddressObject } from "imapflow";
import type { Readable } from "node:stream";
import type { MessageSummary } from "./content.js";
import type { StructureNode } from "./mime.js";
import type { ImapSettings } from "./settings.js";

/** The slice of IMAP the poller needs; stubbed in tests. */
export interface MailboxSession {
  readonly uidValidity: bigint;
  /** Whether the folder accepts custom keywords (PERMANENTFLAGS contains \*). */
  readonly supportsKeywords: boolean;
  /** Candidate UIDs, oldest first. */
  searchCandidates(options: { unseenOnly: boolean; withoutKeyword?: string }): Promise<number[]>;
  fetchSummaries(uids: number[]): Promise<FetchedSummary[]>;
  /** A body part decoded to UTF-8; throws MailRejectedError beyond maxBytes. */
  downloadText(uid: number, part: string, maxBytes: number): Promise<string>;
  addFlags(uid: number, flags: string[]): Promise<void>;
  move(uid: number, targetFolder: string): Promise<void>;
  delete(uid: number): Promise<void>;
  ensureFolder(path: string): Promise<void>;
  close(): Promise<void>;
}

export interface FetchedSummary {
  summary: MessageSummary;
  structure?: StructureNode;
}

export type MailboxConnector = (settings: ImapSettings, onError: (err: Error) => void) => Promise<MailboxSession>;

/** Over a hard limit: refused for good, and post-processed so it does not block the folder. */
export class MailRejectedError extends Error {}

const CONNECT_TIMEOUT_MS = 30_000;
const SOCKET_TIMEOUT_MS = 60_000;
const MAX_LITERAL_BYTES = 64 * 1024 * 1024;

const toDate = (value: Date | string | undefined): Date | undefined => {
  if (value === undefined) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

const addresses = (list: MessageAddressObject[] | undefined) =>
  (list ?? []).map((a) => ({
    ...(a.name ? { name: a.name } : {}),
    ...(a.address ? { address: a.address } : {}),
  }));

export function toFetchedSummary(message: FetchMessageObject): FetchedSummary {
  const envelope = message.envelope ?? {};
  const summary: MessageSummary = {
    uid: message.uid,
    from: addresses(envelope.from),
    to: addresses(envelope.to),
    cc: addresses(envelope.cc),
  };
  if (envelope.messageId) summary.messageId = envelope.messageId;
  if (envelope.subject !== undefined) summary.subject = envelope.subject;
  if (envelope.inReplyTo) summary.inReplyTo = envelope.inReplyTo;
  const sentAt = toDate(envelope.date);
  const receivedAt = toDate(message.internalDate);
  if (sentAt) summary.sentAt = sentAt;
  if (receivedAt) summary.receivedAt = receivedAt;
  if (message.headers) summary.referencesHeader = message.headers.toString("utf8");
  if (message.size !== undefined) summary.size = message.size;
  return message.bodyStructure ? { summary, structure: message.bodyStructure as StructureNode } : { summary };
}

async function readBounded(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.length;
    if (total > maxBytes) {
      stream.destroy();
      throw new MailRejectedError(`Mail body exceeds the maximum of ${maxBytes / 1_000_000} MB`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export const imapflowConnector: MailboxConnector = async (settings, onError) => {
  const client = new ImapFlow({
    host: settings.host,
    port: settings.port,
    secure: settings.protocol === "imaps",
    // Required, never opportunistic: without it a stripped capability list sends the password in clear.
    ...(settings.protocol === "imap" ? { doSTARTTLS: settings.startTlsEnable } : {}),
    tls: { rejectUnauthorized: true },
    auth: { user: settings.username, pass: settings.password },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: CONNECT_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
    maxLiteralSize: MAX_LITERAL_BYTES,
    maxResponseSize: MAX_LITERAL_BYTES * 2,
  });
  // An unhandled 'error' event would crash the process.
  client.on("error", onError);
  await client.connect();

  let lock: { release(): void } | undefined;
  try {
    lock = await client.getMailboxLock(settings.folder);
  } catch (err) {
    await client.logout().catch(() => client.close());
    throw err;
  }
  const mailbox = client.mailbox || undefined;
  const permanentFlags = mailbox?.permanentFlags;

  return {
    uidValidity: mailbox?.uidValidity ?? 0n,
    supportsKeywords: !permanentFlags || permanentFlags.has("\\*"),

    async searchCandidates({ unseenOnly, withoutKeyword }) {
      const result = await client.search(
        {
          deleted: false,
          ...(unseenOnly ? { seen: false } : {}),
          ...(withoutKeyword ? { unKeyword: withoutKeyword } : {}),
        },
        { uid: true },
      );
      return (result || []).slice().sort((a, b) => a - b);
    },

    async fetchSummaries(uids) {
      if (uids.length === 0) return [];
      const messages = await client.fetchAll(
        uids,
        { uid: true, envelope: true, internalDate: true, size: true, bodyStructure: true, headers: ["references"] },
        { uid: true },
      );
      return messages.map(toFetchedSummary);
    },

    async downloadText(uid, part, maxBytes) {
      const result = await client.download(String(uid), part, { uid: true, maxBytes: maxBytes + 1 });
      if (!result.content) return "";
      return (await readBounded(result.content, maxBytes)).toString("utf8");
    },

    async addFlags(uid, flags) {
      if (flags.length === 0) return;
      if (!(await client.messageFlagsAdd([uid], flags, { uid: true }))) {
        throw new Error(`Could not set ${flags.join(" ")} on message ${uid}`);
      }
    },

    async move(uid, targetFolder) {
      if (!(await client.messageMove([uid], targetFolder, { uid: true }))) {
        throw new Error(`Could not move message ${uid} to '${targetFolder}'`);
      }
    },

    async delete(uid) {
      if (!(await client.messageDelete([uid], { uid: true }))) throw new Error(`Could not delete message ${uid}`);
    },

    async ensureFolder(path) {
      const folders = await client.list();
      if (!folders.some((f) => f.path === path)) await client.mailboxCreate(path);
    },

    async close() {
      lock?.release();
      await client.logout().catch(() => client.close());
    },
  };
};
