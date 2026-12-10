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
import { GzacError } from "../src/gzac.js";
import { MailRejectedError, type MailboxConnector } from "../src/mailbox.js";
import { pollOnce, ProcessedIdentities, processedKeyword, type PollContext } from "../src/poll.js";
import { parseSettings } from "../src/settings.js";
import { plainMessage, recordingLogger, stubGzac, stubMailbox, type StubMailbox } from "./stubs.js";

const CONFIG_ID = "11111111-1111-1111-1111-111111111111";
const KEYWORD = processedKeyword(CONFIG_ID);

const settingsFor = (extra: Record<string, unknown> = {}) =>
  parseSettings({
    host: "imap.example.com",
    username: "intake@gemeente.nl",
    password: "pw",
    caseDefinitionKey: "mail-intake",
    processDefinitionKey: "mail-intake-process",
    ...extra,
  });

function context(box: StubMailbox, extra: Partial<PollContext> = {}, settings = settingsFor()) {
  const gzac = stubGzac();
  const log = recordingLogger();
  const ctx: PollContext = {
    configurationId: CONFIG_ID,
    settings,
    connect: box.connect,
    gzac,
    processed: new ProcessedIdentities(),
    log,
    shouldStop: () => false,
    ...extra,
  };
  return { ctx, gzac, log };
}

describe("pollOnce", () => {
  it("starts a case per new mail and marks it processed", async () => {
    const box = stubMailbox([plainMessage(1), plainMessage(2)]);
    const { ctx, gzac } = context(box);

    expect(await pollOnce(ctx)).toEqual({ candidates: 2, started: 2, skipped: 0, rejected: 0, failed: 0 });
    expect(gzac.lookups).toEqual(["mail-intake"]);
    expect(gzac.requests.map((r) => r.content.mailSubject)).toEqual(["Request 1", "Request 2"]);
    expect(gzac.requests[0]).toMatchObject({
      caseDefinitionKey: "mail-intake",
      caseDefinitionVersionTag: "1.0.0",
      processDefinitionKey: "mail-intake-process",
      content: { mailIdentity: "msgid:<m1@example.com>", mailSender: "jan@example.com", mailBody: "Hello" },
    });
    expect([...box.messages[0]!.flags].sort()).toEqual([KEYWORD, "\\Seen"].sort());
    expect(box.closes).toBe(1);

    expect((await pollOnce(ctx)).candidates).toBe(0);
    expect(gzac.requests).toHaveLength(2);
  });

  it("leaves a mail unprocessed when GZAC refuses it, and carries on", async () => {
    const box = stubMailbox([plainMessage(1), plainMessage(2)]);
    const { ctx, gzac, log } = context(box);
    gzac.fail = (r) => (r.content.mailSubject === "Request 1" ? new GzacError("rejected", "invalid content", 400) : undefined);

    expect(await pollOnce(ctx)).toMatchObject({ started: 1, failed: 1 });
    expect(box.messages[0]!.flags.size).toBe(0);
    expect(box.messages[1]!.flags.has("\\Seen")).toBe(true);
    expect(log.entries.some((e) => e.level === "error" && e.msg.includes("leaving it on the server"))).toBe(true);

    gzac.fail = undefined;
    expect(await pollOnce(ctx)).toMatchObject({ candidates: 1, started: 1 });
  });

  it("stops the poll when GZAC is unreachable, leaving the rest untouched", async () => {
    const box = stubMailbox([plainMessage(1), plainMessage(2)]);
    const { ctx, gzac } = context(box);
    gzac.fail = () => new GzacError("unavailable", "down");

    const result = await pollOnce(ctx);
    expect(result).toMatchObject({ started: 0, failed: 1, aborted: "down" });
    expect(box.messages.every((m) => m.flags.size === 0)).toBe(true);
    expect(box.closes).toBe(1);
  });

  it("tags a mail that does not pass the filter without post-processing it", async () => {
    const box = stubMailbox([plainMessage(1, { subject: "Nieuwsbrief" }), plainMessage(2, { subject: "Aanvraag" })]);
    const { ctx, gzac } = context(box, {}, settingsFor({ subjectContains: "aanvraag" }));

    expect(await pollOnce(ctx)).toMatchObject({ started: 1, skipped: 1 });
    expect([...box.messages[0]!.flags]).toEqual([KEYWORD]);
    expect(gzac.requests).toHaveLength(1);
  });

  it("post-processes a non-matching mail when the server has no keywords, as the classic plugin does", async () => {
    const box = stubMailbox([plainMessage(1, { subject: "Nieuwsbrief" })], false);
    const { ctx } = context(box, {}, settingsFor({ subjectContains: "aanvraag" }));
    await pollOnce(ctx);
    expect([...box.messages[0]!.flags]).toEqual(["\\Seen"]);
  });

  it("refuses NONE when the server has no keywords", async () => {
    const box = stubMailbox([plainMessage(1)], false);
    const { ctx, gzac } = context(box, {}, settingsFor({ postProcessAction: "NONE" }));
    await expect(pollOnce(ctx)).rejects.toThrow("postProcessAction NONE needs custom keywords");
    expect(gzac.requests).toHaveLength(0);
    expect(box.closes).toBe(1);
  });

  it("with NONE only tags handled mail", async () => {
    const box = stubMailbox([plainMessage(1)]);
    const { ctx } = context(box, {}, settingsFor({ postProcessAction: "NONE" }));
    await pollOnce(ctx);
    expect([...box.messages[0]!.flags]).toEqual([KEYWORD]);
    expect((await pollOnce(ctx)).candidates).toBe(0);
  });

  it("moves handled mail to the target folder", async () => {
    const box = stubMailbox([plainMessage(1)]);
    const { ctx } = context(box, {}, settingsFor({ postProcessAction: "MOVE", targetFolder: "Verwerkt" }));
    await pollOnce(ctx);
    expect(box.createdFolders).toEqual(["Verwerkt"]);
    expect(box.messages[0]!.folder).toBe("Verwerkt");
  });

  it("deletes handled mail", async () => {
    const box = stubMailbox([plainMessage(1)]);
    const { ctx } = context(box, {}, settingsFor({ postProcessAction: "DELETE" }));
    await pollOnce(ctx);
    expect(box.messages[0]!.flags.has("\\Deleted")).toBe(true);
  });

  it("does not start a second case when marking failed after the first", async () => {
    const box = stubMailbox([plainMessage(1)]);
    const { ctx, gzac } = context(box);
    box.failFlags = true;
    expect(await pollOnce(ctx)).toMatchObject({ started: 1 });
    box.failFlags = false;
    expect(await pollOnce(ctx)).toMatchObject({ started: 0, skipped: 1 });
    expect(gzac.requests).toHaveLength(1);
    expect(box.messages[0]!.flags.has("\\Seen")).toBe(true);
  });

  it("refuses an oversized mail for good", async () => {
    const box = stubMailbox([plainMessage(1)]);
    const connect: MailboxConnector = async (settings, onError) => {
      const session = await box.connect(settings, onError);
      return { ...session, downloadText: async () => Promise.reject(new MailRejectedError("too big")) };
    };
    const { ctx, gzac } = context(box, { connect });
    expect(await pollOnce(ctx)).toMatchObject({ rejected: 1, started: 0 });
    expect(gzac.requests).toHaveLength(0);
    expect(box.messages[0]!.flags.has("\\Seen")).toBe(true);
  });

  it("handles at most maxMessagesPerPoll, oldest first", async () => {
    const box = stubMailbox([plainMessage(3), plainMessage(1), plainMessage(2)]);
    const { ctx, gzac } = context(box, {}, settingsFor({ maxMessagesPerPoll: 2 }));
    const connect: MailboxConnector = async (settings, onError) => {
      const session = await box.connect(settings, onError);
      return { ...session, searchCandidates: async (o) => (await session.searchCandidates(o)).sort((a, b) => a - b) };
    };
    await pollOnce({ ...ctx, connect });
    expect(gzac.requests.map((r) => r.content.mailSubject)).toEqual(["Request 1", "Request 2"]);
  });

  it("stops between mails once asked to", async () => {
    const box = stubMailbox([plainMessage(1), plainMessage(2)]);
    let stop = false;
    const { ctx, gzac } = context(box, { shouldStop: () => stop });
    gzac.fail = () => {
      stop = true;
      return undefined;
    };
    expect(await pollOnce(ctx)).toMatchObject({ started: 1, aborted: "stopped" });
  });

  it("never logs the password or the mail content", async () => {
    const box = stubMailbox([plainMessage(1, {}, "Geheime inhoud")]);
    const { ctx, log } = context(box, {}, settingsFor({ password: "pw-secret-value" }));
    await pollOnce(ctx);
    const logged = JSON.stringify(log.entries);
    expect(logged).not.toContain("pw-secret-value");
    expect(logged).not.toContain("Geheime inhoud");
    expect(logged).not.toContain("jan@example.com");
  });
});
