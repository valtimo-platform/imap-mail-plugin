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

import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { PLUGIN_ID, PLUGIN_VERSION } from "./manifest.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const { fastify } = await buildApp({ appSecret: config.appSecret, logger: { level: config.logLevel } });

  const shutdown = async (signal: string) => {
    fastify.log.info({ signal }, "Shutting down");
    await fastify.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await fastify.listen({ port: config.port, host: "0.0.0.0" });
  fastify.log.info(
    `${PLUGIN_ID}@${PLUGIN_VERSION} listening on port ${config.port}` +
      (config.publicBaseUrl ? `, register it in GZAC as ${config.publicBaseUrl}` : ""),
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
