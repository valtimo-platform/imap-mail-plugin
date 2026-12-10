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

import type { MessageSummary } from "../src/content.js";
import type { CaseStarter, StartCaseRequest, StartedCase } from "../src/gzac.js";
import type { FetchedSummary, MailboxConnector, MailboxSession } from "../src/mailbox.js";
import type { StructureNode } from "../src/mime.js";
import type { Logger } from "../src/poll.js";

export interface StubMessage {
  summary: MessageSummary;
  structure?: StructureNode;
  parts?: Record<string, string>;
  flags: Set<string>;
  folder: string;
}

export interface StubMailbox {
  messages: StubMessage[];
  supportsKeywords: boolean;
  connects: number;
  closes: number;
  createdFolders: string[];
  failFlags?: boolean;
  connect: MailboxConnector;
}

export function plainMessage(uid: number, overrides: Partial<MessageSummary> = {}, body = "Hello"): StubMessage {
  return {
    summary: {
      uid,
      messageId: `<m${uid}@example.com>`,
      from: [{ name: "Jan Jansen", address: "jan@example.com" }],
      to: [{ address: "intake@gemeente.nl" }],
      cc: [],
      subject: `Request ${uid}`,
      sentAt: new Date("2026-12-01T10:00:00Z"),
      receivedAt: new Date("2026-12-01T10:00:05Z"),
      ...overrides,
    },
    structure: { type: "text/plain", size: body.length },
    parts: { "1": body },
    flags: new Set(),
    folder: "INBOX",
  };
}

export function stubMailbox(messages: StubMessage[], supportsKeywords = true): StubMailbox {
  const box: StubMailbox = {
    messages,
    supportsKeywords,
    connects: 0,
    closes: 0,
    createdFolders: [],
    connect: async () => {
      box.connects++;
      const inFolder = () => box.messages.filter((m) => m.folder === "INBOX" && !m.flags.has("\\Deleted"));
      const find = (uid: number) => box.messages.find((m) => m.summary.uid === uid)!;
      const session: MailboxSession = {
        uidValidity: 7n,
        supportsKeywords: box.supportsKeywords,
        async searchCandidates({ unseenOnly, withoutKeyword }) {
          return inFolder()
            .filter((m) => !unseenOnly || !m.flags.has("\\Seen"))
            .filter((m) => !withoutKeyword || !m.flags.has(withoutKeyword))
            .map((m) => m.summary.uid);
        },
        async fetchSummaries(uids): Promise<FetchedSummary[]> {
          return uids.map((uid) => {
            const m = find(uid);
            return m.structure ? { summary: m.summary, structure: m.structure } : { summary: m.summary };
          });
        },
        async downloadText(uid, part) {
          return find(uid).parts?.[part] ?? "";
        },
        async addFlags(uid, flags) {
          if (box.failFlags) throw new Error("STORE failed");
          for (const f of flags) find(uid).flags.add(f);
        },
        async move(uid, target) {
          find(uid).folder = target;
        },
        async delete(uid) {
          find(uid).flags.add("\\Deleted");
        },
        async ensureFolder(path) {
          box.createdFolders.push(path);
        },
        async close() {
          box.closes++;
        },
      };
      return session;
    },
  };
  return box;
}

export interface StubGzac extends CaseStarter {
  requests: StartCaseRequest[];
  lookups: string[];
  fail?: (request: StartCaseRequest) => Error | undefined;
}

export function stubGzac(): StubGzac {
  const gzac: StubGzac = {
    requests: [],
    lookups: [],
    async activeVersionTag(key) {
      gzac.lookups.push(key);
      return "1.0.0";
    },
    async startCase(request): Promise<StartedCase> {
      const failure = gzac.fail?.(request);
      if (failure) throw failure;
      gzac.requests.push(request);
      return { documentId: `doc-${gzac.requests.length}` };
    },
  };
  return gzac;
}

export interface RecordingLogger extends Logger {
  entries: Array<{ level: string; obj: object; msg: string }>;
}

export function recordingLogger(): RecordingLogger {
  const entries: RecordingLogger["entries"] = [];
  const at = (level: string) => (obj: object, msg: string) => void entries.push({ level, obj, msg });
  return { entries, debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}
