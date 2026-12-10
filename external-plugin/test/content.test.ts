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
import { identityOf, MAX_DOCUMENT_BODY_CHARS, threadReferences, toDocumentContent, type MessageSummary } from "../src/content.js";
import { toFetchedSummary } from "../src/mailbox.js";

const summary: MessageSummary = {
  uid: 42,
  messageId: "<abc@mail.example.com>",
  from: [{ name: "Jan Jansen", address: "jan@example.com" }],
  to: [{ address: "intake@gemeente.nl" }, { name: "Alias" }],
  cc: [{ address: "cc@gemeente.nl" }],
  subject: "Aanvraag",
  sentAt: new Date("2026-12-01T10:00:00Z"),
  receivedAt: new Date("2026-12-01T10:00:05Z"),
  inReplyTo: "<parent@x>",
  referencesHeader: "References: <root@x>\r\n <parent@x>\r\n\r\n",
};

const noAttachments = { attachments: [], attachmentCount: 0 };

describe("identityOf", () => {
  it("prefers the Message-ID", () => {
    expect(identityOf(summary, "imap.example.com", "INBOX", 7n)).toBe("msgid:<abc@mail.example.com>");
  });

  it("falls back to UIDVALIDITY and UID", () => {
    const { messageId: _, ...withoutId } = summary;
    expect(identityOf(withoutId, "imap.example.com", "INBOX", 7n)).toBe("uid:imap.example.com/INBOX/7/42");
    expect(identityOf({ ...summary, messageId: "  " }, "h", "F", 1)).toBe("uid:h/F/1/42");
  });
});

describe("threadReferences", () => {
  it("collects unique ids from References and In-Reply-To", () => {
    expect(threadReferences(summary)).toEqual(["<root@x>", "<parent@x>"]);
    expect(threadReferences({ ...summary, referencesHeader: undefined, inReplyTo: undefined })).toEqual([]);
  });
});

describe("toDocumentContent", () => {
  it("maps a multipart/alternative mail with the classic variable names", () => {
    const attachments = [{ fileName: "a.pdf", contentType: "application/pdf", sizeInBytes: 3 }];
    const content = toDocumentContent("msgid:<abc@mail.example.com>", summary, {
      text: "Hallo",
      html: "<p>Hallo</p>",
      preferHtml: true,
      attachments,
      attachmentCount: 1,
    });
    expect(content).toEqual({
      mailIdentity: "msgid:<abc@mail.example.com>",
      mailMessageId: "<abc@mail.example.com>",
      mailSender: "jan@example.com",
      mailSenderName: "Jan Jansen",
      mailRecipients: ["intake@gemeente.nl"],
      mailCcRecipients: ["cc@gemeente.nl"],
      mailSubject: "Aanvraag",
      mailReferences: ["<root@x>", "<parent@x>"],
      mailReceivedAt: "2026-12-01T10:00:05.000Z",
      mailSentAt: "2026-12-01T10:00:00.000Z",
      mailBody: "<p>Hallo</p>",
      mailBodyIsHtml: true,
      mailBodyText: "Hallo",
      mailBodyHtml: "<p>Hallo</p>",
      mailBodyTruncated: false,
      mailAttachments: attachments,
      mailAttachmentCount: 1,
    });
  });

  it("prefers plain text outside multipart/alternative", () => {
    const content = toDocumentContent("i", summary, { text: "Hallo", html: "<p>sig</p>", preferHtml: false, ...noAttachments });
    expect(content).toMatchObject({ mailBody: "Hallo", mailBodyIsHtml: false });
  });

  it("gives an empty mail an empty text body and leaves missing values out", () => {
    const content = toDocumentContent("i", { uid: 1, from: [], to: [], cc: [] }, { preferHtml: false, text: "  ", ...noAttachments });
    expect(content).toEqual({
      mailIdentity: "i",
      mailRecipients: [],
      mailCcRecipients: [],
      mailReferences: [],
      mailBody: "",
      mailBodyIsHtml: false,
      mailBodyTruncated: false,
      mailAttachments: [],
      mailAttachmentCount: 0,
    });
  });

  it("truncates an oversized body and says so", () => {
    const content = toDocumentContent("i", summary, {
      text: "x".repeat(MAX_DOCUMENT_BODY_CHARS + 10),
      preferHtml: false,
      ...noAttachments,
    });
    expect((content.mailBody as string).length).toBe(MAX_DOCUMENT_BODY_CHARS);
    expect(content.mailBodyTruncated).toBe(true);
  });
});

describe("toFetchedSummary", () => {
  it("maps an imapflow fetch result", () => {
    const fetched = toFetchedSummary({
      seq: 1,
      uid: 9,
      size: 2048,
      internalDate: "2026-12-01T10:00:05.000Z",
      envelope: {
        date: new Date("2026-12-01T10:00:00Z"),
        subject: "Aanvraag",
        messageId: "<a@b>",
        from: [{ name: "Jan", address: "jan@example.com" }],
        to: [{ address: "intake@gemeente.nl" }],
      },
      headers: Buffer.from("References: <r@x>\r\n\r\n"),
      bodyStructure: { type: "text/plain", size: 4 },
    });
    expect(fetched).toEqual({
      summary: {
        uid: 9,
        messageId: "<a@b>",
        from: [{ name: "Jan", address: "jan@example.com" }],
        to: [{ address: "intake@gemeente.nl" }],
        cc: [],
        subject: "Aanvraag",
        sentAt: new Date("2026-12-01T10:00:00Z"),
        receivedAt: new Date("2026-12-01T10:00:05Z"),
        referencesHeader: "References: <r@x>\r\n\r\n",
        size: 2048,
      },
      structure: { type: "text/plain", size: 4 },
    });
  });
});
