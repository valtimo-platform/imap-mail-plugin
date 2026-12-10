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

// Kept in memory: GZAC re-pushes every configuration about every 60 s with a fresh service token,
// so a restart converges. The token is only ever read when calling GZAC back; never log it.
export interface ConfigRecord {
  configurationId: string;
  pluginId: string;
  pluginVersion: string;
  title: string | null;
  properties: Record<string, unknown>;
  gzacBaseUrl: string;
  serviceToken: string;
  ownerId: string | null;
}

export class ConfigStore {
  private readonly configs = new Map<string, ConfigRecord>();

  set(record: ConfigRecord): void {
    this.configs.set(record.configurationId, record);
  }

  get(configurationId: string): ConfigRecord | undefined {
    return this.configs.get(configurationId);
  }

  delete(configurationId: string): boolean {
    return this.configs.delete(configurationId);
  }

  list(): ConfigRecord[] {
    return [...this.configs.values()];
  }
}
