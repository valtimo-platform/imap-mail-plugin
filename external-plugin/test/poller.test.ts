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
import type { MailboxConnector } from "../src/mailbox.js";
import { Poller } from "../src/poller.js";
import { PollerRegistry } from "../src/registry.js";
import type { ConfigRecord } from "../src/store.js";
import { plainMessage, recordingLogger, stubGzac, stubMailbox } from "./stubs.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("Poller", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("polls at once, then the interval after each completed poll", async () => {
    const poll = vi.fn(async () => {});
    const poller = new Poller({ intervalMs: 30_000, poll, log: recordingLogger(), configurationId: "c" });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(2);
    await poller.stop();
  });

  it("never overlaps a slow poll", async () => {
    let running = 0;
    let maxRunning = 0;
    const slow = deferred();
    const poll = vi.fn(async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await slow.promise;
      running--;
    });
    const poller = new Poller({ intervalMs: 30_000, poll, log: recordingLogger(), configurationId: "c" });
    poller.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(poll).toHaveBeenCalledTimes(1);
    slow.resolve();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll).toHaveBeenCalledTimes(2);
    expect(maxRunning).toBe(1);
    await poller.stop();
  });

  it("keeps polling after a failed poll and logs it", async () => {
    const log = recordingLogger();
    const poll = vi.fn(async () => {
      throw new Error("connection refused");
    });
    const poller = new Poller({ intervalMs: 30_000, poll, log, configurationId: "c" });
    poller.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll).toHaveBeenCalledTimes(2);
    expect(log.entries.filter((e) => e.level === "error")).toHaveLength(2);
    await poller.stop();
  });

  it("stops scheduling, and stop() waits for a running poll", async () => {
    const slow = deferred();
    const poll = vi.fn(async () => slow.promise);
    const poller = new Poller({ intervalMs: 30_000, poll, log: recordingLogger(), configurationId: "c" });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    let stopped = false;
    void poller.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    slow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(poll).toHaveBeenCalledTimes(1);
  });
});

describe("PollerRegistry", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const record = (properties: Record<string, unknown> = {}, serviceToken = "t-1"): ConfigRecord => ({
    configurationId: "c-1",
    pluginId: "ritense.imap-mail",
    pluginVersion: "0.1.0",
    title: null,
    gzacBaseUrl: "http://gzac:8080",
    serviceToken,
    ownerId: null,
    properties: {
      host: "imap.example.com",
      username: "intake@gemeente.nl",
      password: "pw",
      caseDefinitionKey: "mail-intake",
      processDefinitionKey: "mail-intake-process",
      pollIntervalSeconds: 60,
      ...properties,
    },
  });

  function setup(connect?: MailboxConnector) {
    const box = stubMailbox([plainMessage(1)]);
    const gzac = stubGzac();
    const log = recordingLogger();
    const registry = new PollerRegistry({ connect: connect ?? box.connect, gzacFor: () => gzac, log });
    return { box, gzac, log, registry };
  }

  it("starts one poller per configuration and does not restart it on a token re-push", async () => {
    const { box, gzac, registry } = setup();
    registry.apply(record());
    await vi.advanceTimersByTimeAsync(0);
    expect(box.connects).toBe(1);
    expect(gzac.requests).toHaveLength(1);

    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(20_000);
      registry.apply(record({}, `t-${i + 2}`));
    }
    expect(box.connects).toBe(2);
    await registry.stopAll();
  });

  it("restarts on changed settings without overlapping the running poll", async () => {
    const slow = deferred();
    let running = 0;
    let maxRunning = 0;
    const box = stubMailbox([plainMessage(1)]);
    const folders: string[] = [];
    const connect: MailboxConnector = async (settings, onError) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      folders.push(settings.folder);
      await slow.promise;
      const session = await box.connect(settings, onError);
      return { ...session, close: async () => void running-- };
    };
    const registry = new PollerRegistry({ connect, gzacFor: () => stubGzac(), log: recordingLogger() });

    registry.apply(record());
    await vi.advanceTimersByTimeAsync(0);
    registry.apply(record({ folder: "Aanvragen" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(folders).toEqual(["INBOX"]);

    slow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(folders).toEqual(["INBOX", "Aanvragen"]);
    expect(maxRunning).toBe(1);
    await registry.stopAll();
  });

  it("stops polling when the configuration is deleted", async () => {
    const { box, registry } = setup();
    registry.apply(record());
    await vi.advanceTimersByTimeAsync(0);
    await registry.remove("c-1");
    expect(registry.isPolling("c-1")).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(box.connects).toBe(1);
  });

  it("does not poll an invalid configuration and says why", async () => {
    const { box, log, registry } = setup();
    registry.apply(record({ postProcessAction: "MOVE" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(box.connects).toBe(0);
    expect(registry.isPolling("c-1")).toBe(false);
    expect(log.entries.find((e) => e.level === "error")?.obj).toMatchObject({
      err: "targetFolder is required when postProcessAction is MOVE",
    });

    registry.apply(record({ postProcessAction: "MOVE", targetFolder: "Verwerkt" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(box.connects).toBe(1);
    await registry.stopAll();
  });
});
