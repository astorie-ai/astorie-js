import { createHmac } from "node:crypto";

import { Webhook } from "standardwebhooks";
import { describe, expect, it } from "vitest";

import { AstorieError, verifyWebhook, WebhookVerificationError } from "../src/index";

const SECRET = "whsec_" + Buffer.alloc(32, 7).toString("base64");
const OLD_SECRET = "whsec_" + Buffer.alloc(32, 9).toString("base64");
const ID = "msg_job_1";
const NOW = new Date("2026-12-15T10:00:00.000Z");
const TS = String(Math.floor(NOW.getTime() / 1000));
const BODY = JSON.stringify({
  type: "job.completed",
  timestamp: "2026-12-15T10:00:00.000Z",
  data: { object: "job", id: "job_1", status: "succeeded", version: 3 },
});

function sign(secret: string, id: string, timestamp: string, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return "v1," + createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
}

function headers(signature: string, timestamp = TS): Record<string, string> {
  return { "webhook-id": ID, "webhook-timestamp": timestamp, "webhook-signature": signature };
}

describe("verifyWebhook", () => {
  it("returns the event for a good signature", async () => {
    const event = await verifyWebhook(BODY, headers(sign(SECRET, ID, TS, BODY)), SECRET, { now: NOW });
    expect(event.type).toBe("job.completed");
    expect(event.data.id).toBe("job_1");
  });

  it("accepts bytes, a Headers object and a secret without the prefix", async () => {
    const h = new Headers(headers(sign(SECRET, ID, TS, BODY)));
    const event = await verifyWebhook(new TextEncoder().encode(BODY), h, SECRET.slice(6), { now: NOW });
    expect(event.data.status).toBe("succeeded");
  });

  it.each(["v1,é", "v1,✓ v1,abc", "v1,", "v2,é"])("rejects the signature %j as a verification error", async (signature) => {
    await expect(verifyWebhook(BODY, headers(signature), SECRET, { now: NOW })).rejects.toThrow(WebhookVerificationError);
  });

  it("rejects a tampered body", async () => {
    const tampered = BODY.replace("succeeded", "failed");
    await expect(verifyWebhook(tampered, headers(sign(SECRET, ID, TS, BODY)), SECRET, { now: NOW })).rejects.toThrow(
      WebhookVerificationError,
    );
  });

  it("rejects old and future timestamps outside the tolerance", async () => {
    for (const offset of [-301, 301]) {
      const ts = String(Number(TS) + offset);
      await expect(verifyWebhook(BODY, headers(sign(SECRET, ID, ts, BODY), ts), SECRET, { now: NOW })).rejects.toThrow(
        /tolerance/,
      );
    }
    const ts = String(Number(TS) - 600);
    await expect(
      verifyWebhook(BODY, headers(sign(SECRET, ID, ts, BODY), ts), SECRET, { now: NOW, toleranceSeconds: 900 }),
    ).resolves.toBeDefined();
  });

  it("rejects a malformed timestamp", async () => {
    await expect(verifyWebhook(BODY, headers(sign(SECRET, ID, TS, BODY), "1.5e9"), SECRET, { now: NOW })).rejects.toThrow(
      /webhook-timestamp/,
    );
  });

  it("accepts either signature during a rotation, with the new or only the old secret", async () => {
    const both = `${sign(SECRET, ID, TS, BODY)} ${sign(OLD_SECRET, ID, TS, BODY)}`;
    await expect(verifyWebhook(BODY, headers(both), SECRET, { now: NOW })).resolves.toBeDefined();
    await expect(verifyWebhook(BODY, headers(both), OLD_SECRET, { now: NOW })).resolves.toBeDefined();
    const oldOnly = sign(OLD_SECRET, ID, TS, BODY);
    await expect(verifyWebhook(BODY, headers(oldOnly), [SECRET, OLD_SECRET], { now: NOW })).resolves.toBeDefined();
    await expect(verifyWebhook(BODY, headers(oldOnly), SECRET, { now: NOW })).rejects.toThrow(/No matching/);
  });

  it("rejects missing headers", async () => {
    const full = headers(sign(SECRET, ID, TS, BODY));
    for (const name of Object.keys(full)) {
      const partial = { ...full, [name]: undefined };
      const error = await verifyWebhook(BODY, partial, SECRET, { now: NOW }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(WebhookVerificationError);
      expect(error).toBeInstanceOf(AstorieError);
    }
  });

  it("verifies a payload signed by the standardwebhooks library", async () => {
    const signature = new Webhook(SECRET).sign(ID, NOW, BODY);
    await expect(verifyWebhook(BODY, headers(signature), SECRET, { now: NOW })).resolves.toMatchObject({
      type: "job.completed",
    });
  });

  it("signs the way the standardwebhooks library verifies", () => {
    const now = new Date();
    const ts = String(Math.floor(now.getTime() / 1000));
    expect(new Webhook(SECRET).verify(BODY, headers(sign(SECRET, ID, ts, BODY), ts))).toMatchObject({
      type: "job.completed",
    });
  });
});
