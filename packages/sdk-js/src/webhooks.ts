import { WebhookVerificationError } from "./errors";
import type { Job } from "./types";

export type WebhookEventType = "job.completed" | "job.failed" | "job.canceled";

export interface WebhookEvent {
  type: WebhookEventType;
  timestamp: string;
  data: Job;
}

export type WebhookHeaders = Headers | Record<string, string | string[] | undefined>;

export interface VerifyWebhookOptions {
  toleranceSeconds?: number;
  now?: Date;
}

const encoder = new TextEncoder();

function header(headers: WebhookHeaders, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? value.join(" ") : value;
  }
  return undefined;
}

function base64Bytes(value: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

export async function verifyWebhook(
  payload: string | Uint8Array,
  headers: WebhookHeaders,
  secret: string | readonly string[],
  options: VerifyWebhookOptions = {},
): Promise<WebhookEvent> {
  const id = header(headers, "webhook-id");
  const timestamp = header(headers, "webhook-timestamp");
  const signatures = header(headers, "webhook-signature");
  if (!id || !timestamp || !signatures) throw new WebhookVerificationError("Missing required webhook headers");

  const seconds = /^\d+$/.test(timestamp) ? Number(timestamp) : Number.NaN;
  if (!Number.isSafeInteger(seconds)) throw new WebhookVerificationError("Invalid webhook-timestamp header");
  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (Math.abs(now - seconds) > (options.toleranceSeconds ?? 300)) {
    throw new WebhookVerificationError("Webhook timestamp is outside the allowed tolerance");
  }

  const body = typeof payload === "string" ? encoder.encode(payload) : new Uint8Array(payload);
  const prefix = encoder.encode(`${id}.${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix);
  signed.set(body, prefix.length);

  const candidates = signatures
    .split(" ")
    .filter((entry) => entry.startsWith("v1,"))
    .map((entry) => base64Bytes(entry.slice(3)))
    .filter((bytes) => bytes !== undefined);

  for (const s of typeof secret === "string" ? [secret] : secret) {
    const keyBytes = base64Bytes(s.startsWith("whsec_") ? s.slice(6) : s);
    if (!keyBytes) throw new WebhookVerificationError("Webhook secret is not valid base64");
    const key = await globalThis.crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, [
      "verify",
    ]);
    for (const candidate of candidates) {
      if (await globalThis.crypto.subtle.verify("HMAC", key, candidate, signed)) {
        try {
          return JSON.parse(new TextDecoder().decode(body)) as WebhookEvent;
        } catch (cause) {
          throw new WebhookVerificationError("Webhook body is not valid JSON", { cause });
        }
      }
    }
  }
  throw new WebhookVerificationError("No matching webhook signature");
}
