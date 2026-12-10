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

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeBodyHash, computeSignature, HmacVerifier } from "../src/hmac.js";

interface Vector {
  name: string;
  method: string;
  path: string;
  timestamp: string;
  body: string;
  bodyHash: string;
  expectedSignature: string;
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/hmac-vectors.json", import.meta.url), "utf8")) as {
  secret: string;
  vectors: Vector[];
};

describe("HMAC golden vectors", () => {
  afterEach(() => vi.useRealTimers());

  it.each(fixture.vectors.map((v) => [v.name, v] as const))("%s", (_name, v) => {
    expect(computeBodyHash(Buffer.from(v.body, "utf8"))).toBe(v.bodyHash);
    expect(computeSignature(fixture.secret, v.method, v.path, v.timestamp, v.bodyHash)).toBe(v.expectedSignature);

    vi.useFakeTimers();
    vi.setSystemTime(new Date(v.timestamp));
    const verifier = new HmacVerifier(fixture.secret);
    expect(verifier.verify(v.method, v.path, v.expectedSignature, v.timestamp, Buffer.from(v.body, "utf8"))).toEqual({
      valid: true,
    });
  });
});

describe("HmacVerifier", () => {
  afterEach(() => vi.useRealTimers());

  const v = fixture.vectors[0]!;
  const body = Buffer.from(v.body, "utf8");
  const atVectorTime = () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(v.timestamp));
  };

  it("rejects a tampered body", () => {
    atVectorTime();
    const result = new HmacVerifier(fixture.secret).verify(v.method, v.path, v.expectedSignature, v.timestamp, Buffer.from("{}"));
    expect(result).toEqual({ valid: false, error: "Invalid signature" });
  });

  it("rejects another secret", () => {
    atVectorTime();
    const result = new HmacVerifier("another-secret-value").verify(v.method, v.path, v.expectedSignature, v.timestamp, body);
    expect(result.valid).toBe(false);
  });

  it("rejects a timestamp outside the five-minute window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.parse(v.timestamp) + 5 * 60 * 1000 + 1));
    const result = new HmacVerifier(fixture.secret).verify(v.method, v.path, v.expectedSignature, v.timestamp, body);
    expect(result).toEqual({ valid: false, error: "Timestamp drift too large" });
  });

  it("rejects missing headers", () => {
    const verifier = new HmacVerifier(fixture.secret);
    expect(verifier.verify("GET", "/x", undefined, v.timestamp, body).valid).toBe(false);
    expect(verifier.verify("GET", "/x", "abc", undefined, body).valid).toBe(false);
    expect(verifier.verify("GET", "/x", "abc", "not-a-date", body)).toEqual({ valid: false, error: "Invalid timestamp format" });
  });

  it("accepts a POST signature only once", () => {
    atVectorTime();
    const verifier = new HmacVerifier(fixture.secret);
    expect(verifier.verify(v.method, v.path, v.expectedSignature, v.timestamp, body).valid).toBe(true);
    expect(verifier.verify(v.method, v.path, v.expectedSignature, v.timestamp, body)).toEqual({
      valid: false,
      error: "Replayed signature",
    });
  });

  it("lets a GET signature repeat", () => {
    const get = fixture.vectors.find((x) => x.method === "GET")!;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(get.timestamp));
    const verifier = new HmacVerifier(fixture.secret);
    expect(verifier.verify(get.method, get.path, get.expectedSignature, get.timestamp, Buffer.alloc(0)).valid).toBe(true);
    expect(verifier.verify(get.method, get.path, get.expectedSignature, get.timestamp, Buffer.alloc(0)).valid).toBe(true);
  });
});
