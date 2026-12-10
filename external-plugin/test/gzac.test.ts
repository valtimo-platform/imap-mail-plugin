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
import { CASE_DEFINITION_PATH, GzacClient, GzacError, START_CASE_PATH, type FetchLike } from "../src/gzac.js";

interface Call {
  url: string;
  init: RequestInit;
}

function stubFetch(responses: Array<{ status: number; body?: unknown } | Error>) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error("unexpected call");
    if (next instanceof Error) throw next;
    return new Response(next.body === undefined ? "" : JSON.stringify(next.body), { status: next.status });
  };
  return { calls, fetchImpl };
}

const target = { baseUrl: "http://gzac:8080/", token: "eyJ-latest" };
const request = {
  caseDefinitionKey: "mail-intake",
  caseDefinitionVersionTag: "1.0.0",
  processDefinitionKey: "mail-intake-process",
  content: { mailSubject: "Aanvraag" },
};

describe("GzacClient", () => {
  it("resolves the active case definition version", async () => {
    const { calls, fetchImpl } = stubFetch([
      {
        status: 200,
        body: [
          { caseDefinitionKey: "mail-intake", caseDefinitionVersionTag: "0.9.0", active: false },
          { caseDefinitionKey: "mail-intake", caseDefinitionVersionTag: "1.0.0", active: true },
        ],
      },
    ]);
    const client = new GzacClient(() => target, fetchImpl);
    expect(await client.activeVersionTag("mail-intake")).toBe("1.0.0");
    expect(calls[0]!.url).toBe(`http://gzac:8080${CASE_DEFINITION_PATH}?caseDefinitionKey=mail-intake&active=true`);
    expect(calls[0]!.init.method).toBe("GET");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer eyJ-latest");
  });

  it("refuses a case definition without an active version", async () => {
    const { fetchImpl } = stubFetch([{ status: 200, body: [] }]);
    await expect(new GzacClient(() => target, fetchImpl).activeVersionTag("x")).rejects.toMatchObject({
      kind: "configuration",
      abortsPoll: true,
    });
  });

  it("starts a case with the document content and reads the ids", async () => {
    const { calls, fetchImpl } = stubFetch([
      { status: 200, body: { document: { id: "d-1" }, processInstanceId: { id: "p-1" }, errors: [] } },
    ]);
    const started = await new GzacClient(() => target, fetchImpl).startCase(request);
    expect(started).toEqual({ documentId: "d-1", processInstanceId: "p-1" });
    expect(calls[0]!.url).toBe(`http://gzac:8080${START_CASE_PATH}`);
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      processDefinitionKey: "mail-intake-process",
      request: {
        definition: "mail-intake",
        caseDefinitionKey: "mail-intake",
        caseDefinitionVersionTag: "1.0.0",
        content: { mailSubject: "Aanvraag" },
      },
    });
  });

  it("reads string ids too", async () => {
    const { fetchImpl } = stubFetch([{ status: 200, body: { document: { id: "d-2" }, processInstanceId: "p-2" } }]);
    expect(await new GzacClient(() => target, fetchImpl).startCase(request)).toEqual({ documentId: "d-2", processInstanceId: "p-2" });
  });

  it("maps a 400 to a per-mail rejection", async () => {
    const { fetchImpl } = stubFetch([{ status: 400, body: { errors: ["content is invalid"] } }]);
    const err = await new GzacClient(() => target, fetchImpl).startCase(request).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GzacError);
    expect(err).toMatchObject({ kind: "rejected", abortsPoll: false, message: "GZAC did not create the case: content is invalid" });
  });

  it.each([
    [401, "unauthorized"],
    [403, "unauthorized"],
    [500, "unavailable"],
    [404, "unavailable"],
  ])("maps %i to %s", async (status, kind) => {
    const { fetchImpl } = stubFetch([{ status }]);
    await expect(new GzacClient(() => target, fetchImpl).startCase(request)).rejects.toMatchObject({ kind, abortsPoll: true });
  });

  it("maps a network failure to unavailable", async () => {
    const { fetchImpl } = stubFetch([new TypeError("fetch failed")]);
    await expect(new GzacClient(() => target, fetchImpl).startCase(request)).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("refuses to call without a configuration", async () => {
    const { calls, fetchImpl } = stubFetch([]);
    await expect(new GzacClient(() => undefined, fetchImpl).startCase(request)).rejects.toMatchObject({ kind: "unavailable" });
    expect(calls).toHaveLength(0);
  });

  it("uses the latest token on every call", async () => {
    const { calls, fetchImpl } = stubFetch([{ status: 200, body: {} }, { status: 200, body: {} }]);
    let token = "first";
    const client = new GzacClient(() => ({ baseUrl: "http://gzac:8080", token }), fetchImpl);
    await client.startCase(request);
    token = "second";
    await client.startCase(request);
    expect(calls.map((c) => (c.init.headers as Record<string, string>).Authorization)).toEqual(["Bearer first", "Bearer second"]);
  });
});
