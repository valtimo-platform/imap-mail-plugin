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

import type { Logger } from "./poll.js";

export interface PollerOptions {
  intervalMs: number;
  poll: () => Promise<unknown>;
  log: Logger;
  configurationId: string;
}

/**
 * Runs `poll` now and then `intervalMs` after each run completes. The next run is only scheduled
 * once the previous one finished, so two polls of one configuration never overlap.
 */
export class Poller {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly options: PollerOptions) {}

  /** `after`: the stop of the poller this one replaces, so their polls cannot overlap either. */
  start(after: Promise<unknown> = Promise.resolve()): void {
    void after.then(
      () => this.schedule(0),
      () => this.schedule(0),
    );
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  get isPolling(): boolean {
    return this.inFlight !== undefined;
  }

  /** Resolves once a poll that is still running has finished. */
  stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    return this.inFlight ?? Promise.resolve();
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.run(), delayMs);
  }

  private async run(): Promise<void> {
    this.timer = undefined;
    if (this.stopped || this.inFlight) return;
    this.inFlight = this.options.poll().then(
      () => undefined,
      (err: unknown) => {
        this.options.log.error(
          { configurationId: this.options.configurationId, err: err instanceof Error ? err.message : String(err) },
          "Poll failed",
        );
      },
    );
    await this.inFlight;
    this.inFlight = undefined;
    this.schedule(this.options.intervalMs);
  }
}
