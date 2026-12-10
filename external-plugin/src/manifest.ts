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

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface PluginManifest {
  pluginId: string;
  version: string;
  [key: string]: unknown;
}

// manifest.json and logo.svg sit at the project root, one level up from src/ and dist/.
export const MANIFEST_PATH = fileURLToPath(new URL("../manifest.json", import.meta.url));
export const LOGO_PATH = fileURLToPath(new URL("../logo.svg", import.meta.url));

export const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as PluginManifest;
export const PLUGIN_ID = manifest.pluginId;
export const PLUGIN_VERSION = manifest.version;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

// Changes with the manifest; GZAC pins it and echoes it back as expectedContentHash.
export const CONTENT_HASH = `sha256:${createHash("sha256").update(JSON.stringify(canonicalize(manifest))).digest("hex")}`;
