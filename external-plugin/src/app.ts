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

import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import rawBody from "fastify-raw-body";
import { readFile } from "node:fs/promises";
import { GzacClient, type FetchLike } from "./gzac.js";
import { createHmacAuthHook, HmacVerifier } from "./hmac.js";
import { imapflowConnector, type MailboxConnector } from "./mailbox.js";
import { CONTENT_HASH, LOGO_PATH, manifest, PLUGIN_ID, PLUGIN_VERSION } from "./manifest.js";
import { PollerRegistry } from "./registry.js";
import { type ConfigRecord, ConfigStore } from "./store.js";

export interface AppDeps {
  appSecret: string;
  connect?: MailboxConnector;
  fetch?: FetchLike;
  store?: ConfigStore;
  logger?: boolean | { level: string };
}

const LOGO_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const bodyOf = (request: FastifyRequest) =>
  (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;

const nonEmptyString = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

type PluginParams = { pluginId: string; version: string };

export interface App {
  fastify: FastifyInstance;
  registry: PollerRegistry;
  store: ConfigStore;
}

export async function buildApp(deps: AppDeps): Promise<App> {
  const fastify = Fastify({ logger: deps.logger ?? false });
  const store = deps.store ?? new ConfigStore();
  const hmac = createHmacAuthHook(new HmacVerifier(deps.appSecret));
  const registry = new PollerRegistry({
    connect: deps.connect ?? imapflowConnector,
    gzacFor: (id) =>
      new GzacClient(() => {
        const record = store.get(id);
        return record ? { baseUrl: record.gzacBaseUrl, token: record.serviceToken } : undefined;
      }, deps.fetch),
    log: fastify.log,
  });
  fastify.addHook("onClose", async () => registry.stopAll());

  // Exact request bytes for the HMAC check, per route via `config: { rawBody: true }`.
  await fastify.register(rawBody, { field: "rawBody", global: false, encoding: false, runFirst: true });

  fastify.get("/health", async () => ({ status: "UP" }));

  fastify.get("/api/host/plugins", { preHandler: hmac }, async () => [
    { pluginId: PLUGIN_ID, version: PLUGIN_VERSION, manifest, contentHash: CONTENT_HASH },
  ]);

  fastify.post<{ Params: { configId: string } }>(
    "/api/host/configurations/:configId",
    { preHandler: hmac, config: { rawBody: true } },
    async (request, reply) => {
      const body = bodyOf(request);
      const gzacBaseUrl = nonEmptyString(body.gzacBaseUrl);
      const serviceToken = nonEmptyString(body.serviceToken);
      if (!serviceToken || !gzacBaseUrl) {
        return reply.code(400).send({ error: "Missing required field: serviceToken and/or gzacBaseUrl" });
      }
      const pluginId = nonEmptyString(body.pluginId) ?? PLUGIN_ID;
      const pluginVersion = nonEmptyString(body.pluginVersion) ?? PLUGIN_VERSION;
      if (pluginId !== PLUGIN_ID || pluginVersion !== PLUGIN_VERSION) {
        return reply.code(400).send({ error: `This app serves ${PLUGIN_ID}@${PLUGIN_VERSION}, not ${pluginId}@${pluginVersion}` });
      }
      const expected = nonEmptyString(body.expectedContentHash);
      if (expected && expected !== CONTENT_HASH) {
        return reply.code(409).send({ error: "expectedContentHash does not match the plugin this app serves" });
      }
      const properties = body.properties && typeof body.properties === "object" ? body.properties : {};
      const record: ConfigRecord = {
        configurationId: request.params.configId,
        pluginId,
        pluginVersion,
        title: nonEmptyString(body.title),
        properties: properties as Record<string, unknown>,
        gzacBaseUrl,
        serviceToken,
        ownerId: nonEmptyString(body.ownerId),
      };
      // POST is an upsert: GZAC re-pushes every ~60 s with a fresh token.
      store.set(record);
      registry.apply(record);
      return reply.code(201).send({ configurationId: record.configurationId });
    },
  );

  fastify.delete<{ Params: { configId: string } }>(
    "/api/host/configurations/:configId",
    { preHandler: hmac },
    async (request, reply) => {
      const known = store.delete(request.params.configId);
      await registry.remove(request.params.configId);
      if (!known) return reply.code(404).send({ error: `Configuration not found: ${request.params.configId}` });
      return reply.code(204).send();
    },
  );

  // Summaries only: one app can serve several GZACs that share the secret.
  fastify.get("/api/host/configurations", { preHandler: hmac }, async () =>
    store.list().map((r) => ({
      configurationId: r.configurationId,
      pluginId: r.pluginId,
      pluginVersion: r.pluginVersion,
      ownerId: r.ownerId,
    })),
  );

  // Public, so GZAC's plugin pickers can show the logo.
  fastify.get<{ Params: PluginParams }>("/plugins/:pluginId/:version/logo", async (request, reply) => {
    if (request.params.pluginId !== PLUGIN_ID || request.params.version !== PLUGIN_VERSION) {
      return reply.code(404).send({ error: "Not found" });
    }
    return reply
      .header("Content-Type", "image/svg+xml")
      .header("Content-Security-Policy", LOGO_CSP)
      .header("X-Content-Type-Options", "nosniff")
      .header("Cache-Control", "public, max-age=3600")
      .header("Access-Control-Allow-Origin", "*")
      .send(await readFile(LOGO_PATH));
  });

  return { fastify, registry, store };
}
