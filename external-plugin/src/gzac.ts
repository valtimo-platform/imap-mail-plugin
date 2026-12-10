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

// Callbacks into GZAC with the configuration's service token. Both paths are declared under
// permissions.endpoints; GZAC refuses anything else.

export const CASE_DEFINITION_PATH = "/api/v1/case-definition";
export const START_CASE_PATH = "/api/v1/process-document/operation/new-document-and-start-process";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ERROR_DETAIL_LENGTH = 500;

/**
 * `rejected` is about this one mail (GZAC answered 400, e.g. document validation) and leaves the
 * rest of the poll running. Every other kind would fail identically for the next mail too.
 */
export type GzacFailureKind = "rejected" | "configuration" | "unauthorized" | "unavailable";

export class GzacError extends Error {
  constructor(
    readonly kind: GzacFailureKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }

  get abortsPoll(): boolean {
    return this.kind !== "rejected";
  }
}

export interface GzacTarget {
  baseUrl: string;
  token: string;
}

export interface StartCaseRequest {
  caseDefinitionKey: string;
  caseDefinitionVersionTag: string;
  processDefinitionKey: string;
  content: Record<string, unknown>;
}

export interface StartedCase {
  documentId?: string;
  processInstanceId?: string;
}

export interface CaseStarter {
  activeVersionTag(caseDefinitionKey: string): Promise<string>;
  startCase(request: StartCaseRequest): Promise<StartedCase>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Body of new-document-and-start-process; `definition` is the case definition key, as the classic plugin passes it. */
export function buildStartCaseBody(request: StartCaseRequest): Record<string, unknown> {
  return {
    processDefinitionKey: request.processDefinitionKey,
    request: {
      definition: request.caseDefinitionKey,
      caseDefinitionKey: request.caseDefinitionKey,
      caseDefinitionVersionTag: request.caseDefinitionVersionTag,
      content: request.content,
    },
  };
}

function failureFor(status: number, what: string, detail?: string): GzacError {
  const suffix = detail ? `: ${detail}` : "";
  if (status === 401 || status === 403) {
    return new GzacError("unauthorized", `GZAC refused ${what} with ${status}; check the granted endpoints${suffix}`, status);
  }
  return new GzacError("unavailable", `GZAC answered ${status} to ${what}${suffix}`, status);
}

export function parseActiveVersion(body: unknown, caseDefinitionKey: string): string {
  const list = Array.isArray(body) ? (body as Array<Record<string, unknown>>) : [];
  const active = list.find(
    (d) => d && d.caseDefinitionKey === caseDefinitionKey && d.active === true && typeof d.caseDefinitionVersionTag === "string",
  );
  if (!active) {
    throw new GzacError("configuration", `Case definition '${caseDefinitionKey}' has no active version in GZAC`);
  }
  return active.caseDefinitionVersionTag as string;
}

// Ids are serialised as a bare string or as {"id": "..."} depending on the GZAC version.
function idOf(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object") {
    const id = (value as Record<string, unknown>).id;
    if (typeof id === "string" && id) return id;
    if (id && typeof id === "object") return idOf(id);
  }
  return undefined;
}

export function parseStartCaseResponse(status: number, body: unknown): StartedCase {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (status >= 200 && status < 300) {
    const document = record.document as Record<string, unknown> | undefined;
    const started: StartedCase = {};
    const documentId = idOf(document?.id);
    const processInstanceId = idOf(record.processInstanceId);
    if (documentId) started.documentId = documentId;
    if (processInstanceId) started.processInstanceId = processInstanceId;
    return started;
  }
  if (status === 400) {
    const errors = Array.isArray(record.errors) ? record.errors.map(String).join("; ") : "";
    throw new GzacError("rejected", `GZAC did not create the case: ${clip(errors) || "bad request"}`, status);
  }
  throw failureFor(status, "the case start");
}

const clip = (value: string) =>
  value.length > MAX_ERROR_DETAIL_LENGTH ? `${value.slice(0, MAX_ERROR_DETAIL_LENGTH)}…` : value;

export class GzacClient implements CaseStarter {
  constructor(
    private readonly target: () => GzacTarget | undefined,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ) {}

  async activeVersionTag(caseDefinitionKey: string): Promise<string> {
    const query = new URLSearchParams({ caseDefinitionKey, active: "true" });
    const { status, body } = await this.call("GET", `${CASE_DEFINITION_PATH}?${query}`, undefined, "the case definition lookup");
    if (status !== 200) throw failureFor(status, "the case definition lookup");
    return parseActiveVersion(body, caseDefinitionKey);
  }

  async startCase(request: StartCaseRequest): Promise<StartedCase> {
    const { status, body } = await this.call("POST", START_CASE_PATH, buildStartCaseBody(request), "the case start");
    return parseStartCaseResponse(status, body);
  }

  private async call(method: string, path: string, payload: unknown, what: string): Promise<{ status: number; body: unknown }> {
    const target = this.target();
    if (!target) throw new GzacError("unavailable", `No GZAC service token for ${what}: the configuration is gone`);
    const headers: Record<string, string> = { Authorization: `Bearer ${target.token}`, Accept: "application/json" };
    if (payload !== undefined) headers["Content-Type"] = "application/json";

    let response: Response;
    try {
      response = await this.fetchImpl(target.baseUrl.replace(/\/+$/, "") + path, {
        method,
        headers,
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new GzacError("unavailable", `Could not reach GZAC for ${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const text = await response.text().catch(() => "");
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: response.status, body };
  }
}
