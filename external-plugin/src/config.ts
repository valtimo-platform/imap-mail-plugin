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

export const MIN_APP_SECRET_LENGTH = 16;

export interface AppConfig {
  port: number;
  appSecret: string;
  publicBaseUrl: string | undefined;
  logLevel: "debug" | "info" | "warn" | "error";
}

const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = env.PORT ? Number(env.PORT) : 8096;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535, got '${env.PORT}'`);
  }

  const appSecret = env.APP_SECRET ?? "";
  if (appSecret.length < MIN_APP_SECRET_LENGTH) {
    throw new Error(
      `APP_SECRET is required and must be at least ${MIN_APP_SECRET_LENGTH} characters ` +
        "(generate one with: openssl rand -hex 32)",
    );
  }

  const publicBaseUrl = env.PUBLIC_BASE_URL?.trim() || undefined;
  if (publicBaseUrl !== undefined) {
    const url = URL.canParse(publicBaseUrl) ? new URL(publicBaseUrl) : undefined;
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
      throw new Error(`PUBLIC_BASE_URL must be an http(s) URL, got '${publicBaseUrl}'`);
    }
  }

  const logLevel = (env.LOG_LEVEL ?? "info") as AppConfig["logLevel"];
  if (!LOG_LEVELS.includes(logLevel)) {
    throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}`);
  }

  return { port, appSecret, publicBaseUrl, logLevel };
}
