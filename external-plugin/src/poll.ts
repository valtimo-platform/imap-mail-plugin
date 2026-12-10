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

import { addressesOf, identityOf, type MailBodies, senderOf, toDocumentContent } from "./content.js";
import { type FilterableMail, matchesFilter } from "./filter.js";
import { GzacError, type CaseStarter } from "./gzac.js";
import { MailRejectedError, type MailboxConnector, type MailboxSession } from "./mailbox.js";
import { planMessage } from "./mime.js";
import { describeMailbox, type ImapSettings } from "./settings.js";

export interface Logger {
  debug(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/** As the classic MailMessageParser. */
export const MAX_BODY_BYTES = 10_000_000;

const MAX_REMEMBERED_IDENTITIES = 10_000;

/**
 * Mails a case was started for, remembered for the lifetime of the process. Closes the window in
 * which GZAC created the case but marking the mail on the server failed.
 */
export class ProcessedIdentities {
  private readonly identities = new Set<string>();

  has(identity: string): boolean {
    return this.identities.has(identity);
  }

  add(identity: string): void {
    this.identities.add(identity);
    if (this.identities.size > MAX_REMEMBERED_IDENTITIES) {
      const oldest = this.identities.values().next().value;
      if (oldest !== undefined) this.identities.delete(oldest);
    }
  }
}

/** Per configuration, so two configurations can read the same folder with different filters. */
export function processedKeyword(configurationId: string): string {
  return `ValtimoProcessed-${configurationId.replace(/[^A-Za-z0-9-]/g, "_")}`;
}

export interface PollContext {
  configurationId: string;
  settings: ImapSettings;
  connect: MailboxConnector;
  gzac: CaseStarter;
  processed: ProcessedIdentities;
  log: Logger;
  shouldStop: () => boolean;
}

export interface PollResult {
  candidates: number;
  started: number;
  skipped: number;
  rejected: number;
  failed: number;
  aborted?: string;
}

export async function pollOnce(ctx: PollContext): Promise<PollResult> {
  const { settings, log, configurationId } = ctx;
  const result: PollResult = { candidates: 0, started: 0, skipped: 0, rejected: 0, failed: 0 };
  const mailbox = describeMailbox(settings);

  if (settings.protocol === "imap" && !settings.startTlsEnable) {
    log.warn({ configurationId, mailbox }, "STARTTLS is off: the password and every mail cross the network unencrypted");
  }

  const session = await ctx.connect(settings, (err) =>
    log.warn({ configurationId, mailbox, err: err.message }, "IMAP connection error"),
  );
  try {
    const keyword = session.supportsKeywords ? processedKeyword(configurationId) : undefined;
    if (!keyword && settings.postProcessAction === "NONE") {
      throw new Error(
        `postProcessAction NONE needs custom keywords to recognise handled mail, which folder '${settings.folder}' ` +
          "does not accept. Use MARK_READ, MOVE or DELETE.",
      );
    }
    if (settings.postProcessAction === "MOVE" && settings.targetFolder) await session.ensureFolder(settings.targetFolder);

    const uids = (
      await session.searchCandidates({
        unseenOnly: settings.postProcessAction === "MARK_READ",
        ...(keyword ? { withoutKeyword: keyword } : {}),
      })
    ).slice(0, settings.maxMessagesPerPoll);
    result.candidates = uids.length;
    if (uids.length === 0) return result;

    const handled = (uid: number) => markHandled(session, settings, uid, keyword);
    let versionTag: string | undefined;

    const fetched = (await session.fetchSummaries(uids)).sort((a, b) => a.summary.uid - b.summary.uid);
    for (const { summary, structure } of fetched) {
      if (ctx.shouldStop()) {
        result.aborted = "stopped";
        break;
      }
      const uid = summary.uid;
      const identity = identityOf(summary, settings.host, settings.folder, session.uidValidity);
      try {
        if (ctx.processed.has(identity)) {
          result.skipped++;
          await handled(uid);
          continue;
        }

        const filterable: FilterableMail = { recipients: addressesOf(summary.to) };
        const sender = senderOf(summary)?.address;
        if (sender !== undefined) filterable.sender = sender;
        if (summary.subject !== undefined) filterable.subject = summary.subject;
        if (!matchesFilter(settings.filter, filterable)) {
          result.skipped++;
          // Tagged only, so another configuration on this folder still sees it. Without keywords
          // it is post-processed like the classic plugin does, or it would hold a slot forever.
          await (keyword ? session.addFlags(uid, [keyword]) : handled(uid));
          continue;
        }

        const plan = planMessage(structure);
        const bodies: MailBodies = {
          preferHtml: plan.preferHtml,
          attachments: plan.attachments,
          attachmentCount: plan.attachmentCount,
        };
        if (plan.text) bodies.text = await session.downloadText(uid, plan.text.part, MAX_BODY_BYTES);
        if (plan.html) bodies.html = await session.downloadText(uid, plan.html.part, MAX_BODY_BYTES);

        versionTag ??= await ctx.gzac.activeVersionTag(settings.caseDefinitionKey);
        const started = await ctx.gzac.startCase({
          caseDefinitionKey: settings.caseDefinitionKey,
          caseDefinitionVersionTag: versionTag,
          processDefinitionKey: settings.processDefinitionKey,
          content: toDocumentContent(identity, summary, bodies),
        });
        ctx.processed.add(identity);
        result.started++;
        log.info({ configurationId, uid, identity, documentId: started.documentId }, "Started a case for a mail");
        await markHandledLogged(handled, uid, log, configurationId);
      } catch (err) {
        if (err instanceof MailRejectedError) {
          result.rejected++;
          log.error({ configurationId, uid, identity, err: err.message }, "Refused a mail; no case was started and it will not be retried");
          await markHandledLogged(handled, uid, log, configurationId);
        } else if (err instanceof GzacError && err.abortsPoll) {
          result.failed++;
          result.aborted = err.message;
          log.error({ configurationId, uid, identity, err: err.message }, "GZAC call failed; stopping this poll, mail left on the server");
          break;
        } else {
          result.failed++;
          log.error(
            { configurationId, uid, identity, err: err instanceof Error ? err.message : String(err) },
            "Failed to handle a mail; leaving it on the server",
          );
        }
      }
    }
    return result;
  } finally {
    await session.close().catch((err: unknown) =>
      log.warn({ configurationId, err: err instanceof Error ? err.message : String(err) }, "Could not close the IMAP session"),
    );
  }
}

async function markHandled(
  session: MailboxSession,
  settings: ImapSettings,
  uid: number,
  keyword: string | undefined,
): Promise<void> {
  const flags = keyword ? [keyword] : [];
  switch (settings.postProcessAction) {
    case "MARK_READ":
      await session.addFlags(uid, [...flags, "\\Seen"]);
      return;
    case "MOVE":
      await session.addFlags(uid, flags);
      await session.move(uid, settings.targetFolder!);
      return;
    case "DELETE":
      await session.delete(uid);
      return;
    case "NONE":
      await session.addFlags(uid, flags);
      return;
  }
}

// The case already exists; failing here would roll nothing back. ProcessedIdentities prevents the
// duplicate until a restart.
async function markHandledLogged(handled: (uid: number) => Promise<void>, uid: number, log: Logger, configurationId: string) {
  try {
    await handled(uid);
  } catch (err) {
    log.error(
      { configurationId, uid, err: err instanceof Error ? err.message : String(err) },
      "Could not mark a handled mail on the server",
    );
  }
}
