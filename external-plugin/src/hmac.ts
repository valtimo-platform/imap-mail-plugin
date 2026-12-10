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

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from "fastify";

// GZAC→app request authentication, byte-compatible with GZAC's ExternalPluginHmacSigner and the
// plugin host. Canonical string: `{METHOD}\n{path}\n{timestamp}\n{sha256hex(body)}`, path without
// query string, body the raw request bytes (empty for GET/DELETE).

export const SIGNATURE_HEADER = "x-valtimo-signature";
export const TIMESTAMP_HEADER = "x-valtimo-timestamp";

const ALGORITHM = "sha256";
const MAX_TIMESTAMP_DRIFT_MS = 5 * 60 * 1000;
const SIDE_EFFECTING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function computeBodyHash(body: Buffer | string): string {
  return createHash(ALGORITHM).update(body).digest("hex");
}

export function computeSignature(
  secret: string,
  method: string,
  path: string,
  timestamp: string,
  bodyHash: string,
): string {
  const payload = `${method.toUpperCase()}\n${path}\n${timestamp}\n${bodyHash}`;
  return createHmac(ALGORITHM, secret).update(payload, "utf8").digest("hex");
}

export type HmacResult = { valid: true } | { valid: false; error: string };

export class HmacVerifier {
  // Accepted signatures on side-effecting methods, single-use within the drift window.
  private readonly seenSignatures = new Map<string, number>();

  constructor(private readonly secret: string) {}

  verify(
    method: string,
    path: string,
    signatureHeader: string | undefined,
    timestampHeader: string | undefined,
    body: Buffer,
  ): HmacResult {
    if (!signatureHeader) return { valid: false, error: "Missing signature header" };
    if (!timestampHeader) return { valid: false, error: "Missing timestamp header" };

    const requestTime = Date.parse(timestampHeader);
    if (Number.isNaN(requestTime)) return { valid: false, error: "Invalid timestamp format" };
    if (Math.abs(Date.now() - requestTime) > MAX_TIMESTAMP_DRIFT_MS) {
      return { valid: false, error: "Timestamp drift too large" };
    }

    const expected = computeSignature(this.secret, method, path, timestampHeader, computeBodyHash(body));
    const sig = Buffer.from(signatureHeader, "utf8");
    const exp = Buffer.from(expected, "utf8");
    if (sig.length !== exp.length || !timingSafeEqual(sig, exp)) {
      return { valid: false, error: "Invalid signature" };
    }
    if (this.isReplay(method, signatureHeader)) {
      return { valid: false, error: "Replayed signature" };
    }
    return { valid: true };
  }

  private isReplay(method: string, signature: string): boolean {
    const now = Date.now();
    for (const [sig, seenAt] of this.seenSignatures) {
      if (now - seenAt > MAX_TIMESTAMP_DRIFT_MS) this.seenSignatures.delete(sig);
    }
    if (!SIDE_EFFECTING_METHODS.has(method.toUpperCase())) return false;
    if (this.seenSignatures.has(signature)) return true;
    this.seenSignatures.set(signature, now);
    return false;
  }
}

function rawBodyOf(request: FastifyRequest): Buffer {
  const raw = (request as unknown as { rawBody?: Buffer | string }).rawBody;
  if (raw === undefined) return Buffer.alloc(0);
  return typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
}

/** Routes with a body must opt in to raw-body capture (`config: { rawBody: true }`). */
export function createHmacAuthHook(verifier: HmacVerifier): preHandlerHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const result = verifier.verify(
      request.method,
      request.url.split("?")[0] ?? "",
      request.headers[SIGNATURE_HEADER] as string | undefined,
      request.headers[TIMESTAMP_HEADER] as string | undefined,
      rawBodyOf(request),
    );
    if (!result.valid) {
      request.log.warn({ error: result.error, path: request.url.split("?")[0] }, "HMAC verification failed");
      await reply.code(401).send({ error: `Unauthorized: ${result.error}` });
    }
  };
}
