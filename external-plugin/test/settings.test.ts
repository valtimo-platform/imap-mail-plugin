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
import { matchesFilter } from "../src/filter.js";
import { InvalidSettingsError, parseSettings } from "../src/settings.js";

const base = {
  host: "imap.example.com",
  username: "intake@gemeente.nl",
  password: " secret ",
  caseDefinitionKey: "mail-intake",
  processDefinitionKey: "mail-intake-process",
};

describe("parseSettings", () => {
  it("applies the classic defaults", () => {
    expect(parseSettings(base)).toEqual({
      ...base,
      port: 993,
      protocol: "imaps",
      folder: "INBOX",
      startTlsEnable: true,
      maxMessagesPerPoll: 25,
      postProcessAction: "MARK_READ",
      pollIntervalSeconds: 300,
      filter: {},
    });
  });

  it("defaults the port per protocol and keeps an explicit one", () => {
    expect(parseSettings({ ...base, protocol: "imap" }).port).toBe(143);
    expect(parseSettings({ ...base, protocol: "IMAP", port: 3143 }).port).toBe(3143);
  });

  it("accepts MOVE with a different target folder", () => {
    const settings = parseSettings({ ...base, postProcessAction: "move", targetFolder: "Verwerkt" });
    expect(settings).toMatchObject({ postProcessAction: "MOVE", targetFolder: "Verwerkt" });
  });

  it("keeps non-blank filters only", () => {
    expect(parseSettings({ ...base, senderContains: " @burger.nl ", subjectContains: "  " }).filter).toEqual({
      senderContains: "@burger.nl",
    });
  });

  it.each([
    [{ host: "" }, "host must not be blank"],
    [{ password: "" }, "password must not be blank"],
    [{ caseDefinitionKey: undefined }, "caseDefinitionKey must not be blank"],
    [{ protocol: "pop3" }, "Unsupported protocol 'pop3'"],
    [{ port: 70000 }, "port must be between 1 and 65535"],
    [{ port: 1.5 }, "port must be an integer"],
    [{ maxMessagesPerPoll: 0 }, "maxMessagesPerPoll must be between 1 and 500"],
    [{ pollIntervalSeconds: 10 }, "pollIntervalSeconds must be between 30 and 86400"],
    [{ postProcessAction: "ARCHIVE" }, "Unsupported postProcessAction 'ARCHIVE'"],
    [{ postProcessAction: "MOVE" }, "targetFolder is required when postProcessAction is MOVE"],
    [{ postProcessAction: "MOVE", targetFolder: "inbox" }, "targetFolder must differ from folder"],
  ])("rejects %o", (override, message) => {
    expect(() => parseSettings({ ...base, ...override })).toThrow(InvalidSettingsError);
    expect(() => parseSettings({ ...base, ...override })).toThrow(message);
  });
});

describe("matchesFilter", () => {
  const mail = { sender: "Jan@Example.com", subject: "Aanvraag kapvergunning", recipients: ["intake@gemeente.nl"] };

  it("matches everything without a filter", () => {
    expect(matchesFilter({}, mail)).toBe(true);
    expect(matchesFilter({}, { recipients: [] })).toBe(true);
  });

  it("matches case-insensitive substrings", () => {
    expect(matchesFilter({ senderContains: "jan@example" }, mail)).toBe(true);
    expect(matchesFilter({ subjectContains: "KAPVERGUNNING" }, mail)).toBe(true);
    expect(matchesFilter({ recipientContains: "intake@" }, mail)).toBe(true);
  });

  it("AND-s the filters", () => {
    expect(matchesFilter({ senderContains: "jan", subjectContains: "bouw" }, mail)).toBe(false);
  });

  it("does not match a missing field", () => {
    expect(matchesFilter({ subjectContains: "x" }, { recipients: [] })).toBe(false);
    expect(matchesFilter({ recipientContains: "intake" }, { ...mail, recipients: [] })).toBe(false);
  });
});
