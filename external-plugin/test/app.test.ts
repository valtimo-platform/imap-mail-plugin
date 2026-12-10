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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, buildApp } from "../src/app.js";
import type { FetchLike } from "../src/gzac.js";
import { computeBodyHash, computeSignature } from "../src/hmac.js";
import { CONTENT_HASH, PLUGIN_ID, PLUGIN_VERSION } from "../src/manifest.js";
import { plainMessage, stubMailbox, type StubMailbox } from "./stubs.js";

const SECRET = "test-secret-0123456789";
const CONFIG_ID = "11111111-1111-1111-1111-111111111111";

let tick = 0;
function signedHeaders(method: string, path: string, body = "") {
  // Distinct timestamps keep repeated identical requests clear of the replay check.
  const timestamp = new Date(Date.now() + tick++).toISOString();
  return {
    ...(body ? { "content-type": "application/json" } : {}),
    "x-valtimo-timestamp": timestamp,
    "x-valtimo-signature": computeSignature(SECRET, method, path, timestamp, computeBodyHash(body)),
  };
}

async function signed(app: App, method: "GET" | "POST" | "DELETE", url: string, body?: unknown) {
  const payload = body === undefined ? "" : JSON.stringify(body);
  return app.fastify.inject({ method, url, headers: signedHeaders(method, url, payload), ...(payload ? { payload } : {}) });
}

const imapProperties = {
  host: "imap.example.com",
  username: "intake@gemeente.nl",
  password: "pw-secret",
  caseDefinitionKey: "mail-intake",
  processDefinitionKey: "mail-intake-process",
  pollIntervalSeconds: 60,
};

async function pushConfig(app: App, extra: Record<string, unknown> = {}) {
  return signed(app, "POST", `/api/host/configurations/${CONFIG_ID}`, {
    pluginId: PLUGIN_ID,
    pluginVersion: PLUGIN_VERSION,
    title: "Intake mailbox",
    properties: imapProperties,
    serviceToken: "eyJ-token-1",
    gzacBaseUrl: "http://gzac:8080",
    ownerId: "owner-1",
    expectedContentHash: CONTENT_HASH,
    ...extra,
  });
}

describe("app routes", () => {
  let app: App;
  let box: StubMailbox;
  let calls: Array<{ url: string; init: RequestInit }>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    box = stubMailbox([plainMessage(1)]);
    calls = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      const body = url.includes("/case-definition")
        ? [{ caseDefinitionKey: "mail-intake", caseDefinitionVersionTag: "2.0.0", active: true }]
        : { document: { id: "d-1" }, processInstanceId: "p-1" };
      return new Response(JSON.stringify(body), { status: 200 });
    };
    app = await buildApp({ appSecret: SECRET, connect: box.connect, fetch: fetchImpl });
  });

  afterEach(async () => {
    await app.fastify.close();
    vi.useRealTimers();
  });

  it("serves health unsigned", async () => {
    const res = await app.fastify.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "UP" });
  });

  it("refuses unsigned discovery", async () => {
    expect((await app.fastify.inject({ method: "GET", url: "/api/host/plugins" })).statusCode).toBe(401);
  });

  it("serves discovery with manifest and content hash", async () => {
    const res = await signed(app, "GET", "/api/host/plugins");
    expect(res.statusCode).toBe(200);
    const [entry] = res.json();
    expect(entry).toMatchObject({ pluginId: "ritense.imap-mail", version: "0.1.0", contentHash: CONTENT_HASH });
    expect(entry.manifest.permissions).toEqual({
      capabilities: ["gzac_api"],
      endpoints: [
        { method: "GET", pattern: "/api/v1/case-definition" },
        { method: "POST", pattern: "/api/v1/process-document/operation/new-document-and-start-process" },
      ],
    });
    expect(entry.manifest.configurationSchema.properties.password["x-secret"]).toBe(true);
  });

  it("labels every configuration property in en and nl", async () => {
    const [entry] = (await signed(app, "GET", "/api/host/plugins")).json();
    for (const locale of ["en", "nl"]) {
      for (const key of Object.keys(entry.manifest.configurationSchema.properties)) {
        expect(entry.manifest.translations[locale][`config.${key}.label`], `${locale} ${key}`).toBeTruthy();
        expect(entry.manifest.translations[locale][`config.${key}.tooltip`], `${locale} ${key}`).toBeTruthy();
      }
    }
  });

  it("starts polling on push and calls GZAC with the pushed service token", async () => {
    expect((await pushConfig(app)).statusCode).toBe(201);
    await vi.advanceTimersByTimeAsync(0);
    expect(box.connects).toBe(1);
    expect(calls.map((c) => c.url)).toEqual([
      "http://gzac:8080/api/v1/case-definition?caseDefinitionKey=mail-intake&active=true",
      "http://gzac:8080/api/v1/process-document/operation/new-document-and-start-process",
    ]);
    expect((calls[1]!.init.headers as Record<string, string>).Authorization).toBe("Bearer eyJ-token-1");
    expect(JSON.parse(calls[1]!.init.body as string).request.caseDefinitionVersionTag).toBe("2.0.0");
  });

  it("uses the latest token after a re-push without restarting the poller", async () => {
    await pushConfig(app);
    await vi.advanceTimersByTimeAsync(0);
    await pushConfig(app, { serviceToken: "eyJ-token-2" });
    box.messages.push(plainMessage(2));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(box.connects).toBe(2);
    expect((calls.at(-1)!.init.headers as Record<string, string>).Authorization).toBe("Bearer eyJ-token-2");
  });

  it("stores a pushed configuration and lists only a summary", async () => {
    expect((await pushConfig(app)).statusCode).toBe(201);
    expect((await pushConfig(app)).statusCode).toBe(201);
    const res = await signed(app, "GET", "/api/host/configurations");
    expect(res.json()).toEqual([
      { configurationId: CONFIG_ID, pluginId: PLUGIN_ID, pluginVersion: PLUGIN_VERSION, ownerId: "owner-1" },
    ]);
    expect(res.body).not.toContain("pw-secret");
    expect(res.body).not.toContain("eyJ-token");
  });

  it("refuses a push without a service token", async () => {
    expect((await pushConfig(app, { serviceToken: undefined })).statusCode).toBe(400);
    expect(app.registry.isPolling(CONFIG_ID)).toBe(false);
  });

  it("refuses a push pinned to another content hash", async () => {
    expect((await pushConfig(app, { expectedContentHash: "sha256:other" })).statusCode).toBe(409);
  });

  it("refuses a push for another plugin version", async () => {
    expect((await pushConfig(app, { pluginVersion: "9.9.9" })).statusCode).toBe(400);
  });

  it("stops the poller when the configuration is deleted", async () => {
    await pushConfig(app);
    await vi.advanceTimersByTimeAsync(0);
    expect(app.registry.isPolling(CONFIG_ID)).toBe(true);
    expect((await signed(app, "DELETE", `/api/host/configurations/${CONFIG_ID}`)).statusCode).toBe(204);
    expect(app.registry.isPolling(CONFIG_ID)).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(box.connects).toBe(1);
    expect((await signed(app, "DELETE", `/api/host/configurations/${CONFIG_ID}`)).statusCode).toBe(404);
  });

  it("refuses a replayed push", async () => {
    const url = `/api/host/configurations/${CONFIG_ID}`;
    const payload = JSON.stringify({ properties: imapProperties, serviceToken: "t", gzacBaseUrl: "http://gzac:8080" });
    const headers = signedHeaders("POST", url, payload);
    expect((await app.fastify.inject({ method: "POST", url, headers, payload })).statusCode).toBe(201);
    expect((await app.fastify.inject({ method: "POST", url, headers, payload })).statusCode).toBe(401);
  });

  it("refuses a body that does not match the signature", async () => {
    const url = `/api/host/configurations/${CONFIG_ID}`;
    const headers = signedHeaders("POST", url, JSON.stringify({ serviceToken: "a" }));
    const res = await app.fastify.inject({ method: "POST", url, headers, payload: JSON.stringify({ serviceToken: "b" }) });
    expect(res.statusCode).toBe(401);
  });

  it("serves the logo publicly", async () => {
    const res = await app.fastify.inject({ method: "GET", url: `/plugins/${PLUGIN_ID}/${PLUGIN_VERSION}/logo` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/svg+xml");
  });
});
