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

// Mirrors the classic ImapMailConnectionProperties: defaults applied here, combinations validated
// here, on every (re)start of a poller rather than trusting the generated form.

export type Protocol = "imaps" | "imap";
export type PostProcessAction = "MARK_READ" | "MOVE" | "DELETE" | "NONE";

export interface MailFilter {
  senderContains?: string;
  subjectContains?: string;
  recipientContains?: string;
}

export interface ImapSettings {
  host: string;
  port: number;
  protocol: Protocol;
  username: string;
  password: string;
  folder: string;
  startTlsEnable: boolean;
  maxMessagesPerPoll: number;
  postProcessAction: PostProcessAction;
  targetFolder?: string;
  pollIntervalSeconds: number;
  caseDefinitionKey: string;
  processDefinitionKey: string;
  filter: MailFilter;
}

export const DEFAULT_PORTS: Record<Protocol, number> = { imaps: 993, imap: 143 };
export const DEFAULT_FOLDER = "INBOX";
export const DEFAULT_MAX_MESSAGES_PER_POLL = 25;
export const MAX_MESSAGES_PER_POLL_LIMIT = 500;
export const DEFAULT_POLL_INTERVAL_SECONDS = 300;
export const MIN_POLL_INTERVAL_SECONDS = 30;
export const MAX_POLL_INTERVAL_SECONDS = 86_400;

const PROTOCOLS: readonly Protocol[] = ["imaps", "imap"];
const POST_PROCESS_ACTIONS: readonly PostProcessAction[] = ["MARK_READ", "MOVE", "DELETE", "NONE"];

export class InvalidSettingsError extends Error {}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

function integer(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n)) throw new InvalidSettingsError(`${name} must be an integer`);
  return n;
}

function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return fallback;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T, name: string): T {
  const raw = text(value);
  if (raw === undefined) return fallback;
  const found = allowed.find((a) => a.toLowerCase() === raw.toLowerCase());
  if (!found) throw new InvalidSettingsError(`Unsupported ${name} '${raw}'. Supported: ${allowed.join(", ")}`);
  return found;
}

function required(value: unknown, name: string): string {
  const v = text(value);
  if (v === undefined) throw new InvalidSettingsError(`${name} must not be blank`);
  return v;
}

export function parseSettings(properties: Record<string, unknown>): ImapSettings {
  const protocol = oneOf(properties.protocol, PROTOCOLS, "imaps", "protocol");
  const port = integer(properties.port, "port") ?? DEFAULT_PORTS[protocol];
  if (port < 1 || port > 65535) throw new InvalidSettingsError(`port must be between 1 and 65535, was ${port}`);

  const maxMessagesPerPoll = integer(properties.maxMessagesPerPoll, "maxMessagesPerPoll") ?? DEFAULT_MAX_MESSAGES_PER_POLL;
  if (maxMessagesPerPoll < 1 || maxMessagesPerPoll > MAX_MESSAGES_PER_POLL_LIMIT) {
    throw new InvalidSettingsError(`maxMessagesPerPoll must be between 1 and ${MAX_MESSAGES_PER_POLL_LIMIT}, was ${maxMessagesPerPoll}`);
  }

  const pollIntervalSeconds = integer(properties.pollIntervalSeconds, "pollIntervalSeconds") ?? DEFAULT_POLL_INTERVAL_SECONDS;
  if (pollIntervalSeconds < MIN_POLL_INTERVAL_SECONDS || pollIntervalSeconds > MAX_POLL_INTERVAL_SECONDS) {
    throw new InvalidSettingsError(
      `pollIntervalSeconds must be between ${MIN_POLL_INTERVAL_SECONDS} and ${MAX_POLL_INTERVAL_SECONDS}, was ${pollIntervalSeconds}`,
    );
  }

  const folder = text(properties.folder) ?? DEFAULT_FOLDER;
  const postProcessAction = oneOf(properties.postProcessAction, POST_PROCESS_ACTIONS, "MARK_READ", "postProcessAction");
  const targetFolder = text(properties.targetFolder);
  if (postProcessAction === "MOVE") {
    if (!targetFolder) throw new InvalidSettingsError("targetFolder is required when postProcessAction is MOVE");
    if (targetFolder.toLowerCase() === folder.toLowerCase()) {
      throw new InvalidSettingsError(`targetFolder must differ from folder, both are '${folder}'`);
    }
  }

  const filter: MailFilter = {};
  const senderContains = text(properties.senderContains);
  const subjectContains = text(properties.subjectContains);
  const recipientContains = text(properties.recipientContains);
  if (senderContains) filter.senderContains = senderContains;
  if (subjectContains) filter.subjectContains = subjectContains;
  if (recipientContains) filter.recipientContains = recipientContains;

  return {
    host: required(properties.host, "host"),
    port,
    protocol,
    username: required(properties.username, "username"),
    // Not trimmed: a password may legitimately start or end with a space.
    password: typeof properties.password === "string" && properties.password ? properties.password : requiredPassword(),
    folder,
    startTlsEnable: bool(properties.startTlsEnable, true),
    maxMessagesPerPoll,
    postProcessAction,
    ...(postProcessAction === "MOVE" && targetFolder ? { targetFolder } : {}),
    pollIntervalSeconds,
    caseDefinitionKey: required(properties.caseDefinitionKey, "caseDefinitionKey"),
    processDefinitionKey: required(properties.processDefinitionKey, "processDefinitionKey"),
    filter,
  };
}

function requiredPassword(): never {
  throw new InvalidSettingsError("password must not be blank");
}

/** Identifies the mailbox in logs without the password. */
export function describeMailbox(settings: ImapSettings): string {
  return `${settings.protocol}://${settings.username}@${settings.host}:${settings.port}/${settings.folder}`;
}
