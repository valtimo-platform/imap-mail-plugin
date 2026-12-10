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

import type { CaseStarter } from "./gzac.js";
import type { MailboxConnector } from "./mailbox.js";
import { type Logger, pollOnce, ProcessedIdentities } from "./poll.js";
import { Poller } from "./poller.js";
import { InvalidSettingsError, parseSettings } from "./settings.js";
import type { ConfigRecord } from "./store.js";

export interface RegistryDeps {
  connect: MailboxConnector;
  /** A GZAC client that reads the latest pushed service token at call time. */
  gzacFor: (configurationId: string) => CaseStarter;
  log: Logger;
}

interface Entry {
  fingerprint: string;
  poller?: Poller;
  processed: ProcessedIdentities;
}

// The token changes on every re-push and must not restart the poller, or a 5-minute interval
// would never be reached.
function fingerprintOf(record: ConfigRecord): string {
  const properties = Object.keys(record.properties)
    .sort()
    .map((key) => [key, record.properties[key]]);
  return JSON.stringify([record.gzacBaseUrl, record.pluginVersion, properties]);
}

/** One poller per configuration, restarted only when its settings change. */
export class PollerRegistry {
  private readonly entries = new Map<string, Entry>();
  // Polls of removed configurations still finishing; a re-added one waits for them.
  private readonly draining = new Map<string, Promise<void>>();

  constructor(private readonly deps: RegistryDeps) {}

  apply(record: ConfigRecord): void {
    const id = record.configurationId;
    const fingerprint = fingerprintOf(record);
    const previous = this.entries.get(id);
    if (previous?.fingerprint === fingerprint) return;

    const stopped = previous?.poller?.stop() ?? this.draining.get(id) ?? Promise.resolve();
    const entry: Entry = { fingerprint, processed: previous?.processed ?? new ProcessedIdentities() };
    this.entries.set(id, entry);

    let settings;
    try {
      settings = parseSettings(record.properties);
    } catch (err) {
      if (!(err instanceof InvalidSettingsError)) throw err;
      this.deps.log.error({ configurationId: id, err: err.message }, "Invalid configuration; not polling it");
      return;
    }

    const gzac = this.deps.gzacFor(id);
    const poller: Poller = new Poller({
      configurationId: id,
      intervalMs: settings.pollIntervalSeconds * 1000,
      log: this.deps.log,
      poll: async () => {
        const result = await pollOnce({
          configurationId: id,
          settings,
          connect: this.deps.connect,
          gzac,
          processed: entry.processed,
          log: this.deps.log,
          shouldStop: () => poller.isStopped,
        });
        if (result.candidates > 0) this.deps.log.info({ configurationId: id, ...result }, "Poll finished");
      },
    });
    entry.poller = poller;
    poller.start(stopped);
    this.deps.log.info({ configurationId: id, intervalSeconds: settings.pollIntervalSeconds }, "Polling started");
  }

  async remove(configurationId: string): Promise<void> {
    const entry = this.entries.get(configurationId);
    this.entries.delete(configurationId);
    const stop = entry?.poller?.stop() ?? Promise.resolve();
    this.draining.set(configurationId, stop);
    await stop;
    if (this.draining.get(configurationId) === stop) this.draining.delete(configurationId);
  }

  async stopAll(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(entries.map((e) => e.poller?.stop()));
  }

  isPolling(configurationId: string): boolean {
    const poller = this.entries.get(configurationId)?.poller;
    return !!poller && !poller.isStopped;
  }
}
