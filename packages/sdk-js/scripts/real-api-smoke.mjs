// Smoke test of @astorie/client against the REAL business API (the app's /api/gateway/v1), not
// the mock. It spends real wallet money: every paid job is capped by ASTORIE_SMOKE_MAX_CHARGE,
// the plan and worst-case spend are printed first, and nothing runs without --yes.
//
//   pnpm --filter @astorie/client build
//   ASTORIE_BASE_URL=https://<staging-host>/api/gateway ASTORIE_API_KEY=<test key> \
//     node packages/sdk-js/scripts/real-api-smoke.mjs --yes
//
// The key must belong to an account with the gateway-console flag, funds, and the scopes
// models:read, wallet:read, quotes:create, quotes:read, jobs:create, jobs:read, jobs:cancel and
// files:write.
//
// Env (defaults in brackets, the cheapest priced catalog models on 2026-12-15):
// ASTORIE_SMOKE_IMAGE_MODEL [openai/gpt-image-2.5-flare], ASTORIE_SMOKE_IMAGE_INPUT [1K, low],
// ASTORIE_SMOKE_VIDEO_MODEL [vidu/vidu-q3-turbo-t2v], ASTORIE_SMOKE_VIDEO_INPUT [540p, 1 s],
// ASTORIE_SMOKE_MAX_CHARGE [0.100000], ASTORIE_SMOKE_TIMEOUT_MS [300000].
//
// Capabilities, the job list, the ledger and file allocation are called too: any error there
// (a 404 included) fails the run.
import * as sdk from "@astorie/client";

const args = new Set(process.argv.slice(2));
const env = process.env;
const json = (name, fallback) => (env[name] ? JSON.parse(env[name]) : fallback);

const IMAGE_MODEL = env.ASTORIE_SMOKE_IMAGE_MODEL ?? "openai/gpt-image-2.5-flare";
const IMAGE_INPUT = json("ASTORIE_SMOKE_IMAGE_INPUT", { prompt: "A red chair on a white background", aspect_ratio: "1:1", resolution: "1K", quality: "low" });
const VIDEO_MODEL = env.ASTORIE_SMOKE_VIDEO_MODEL ?? "vidu/vidu-q3-turbo-t2v";
const VIDEO_INPUT = json("ASTORIE_SMOKE_VIDEO_INPUT", { prompt: "Waves at night", aspect_ratio: "16:9", resolution: "540p", duration: 1 });
const MAX_CHARGE = env.ASTORIE_SMOKE_MAX_CHARGE ?? "0.100000";
const TIMEOUT_MS = Number(env.ASTORIE_SMOKE_TIMEOUT_MS ?? 300_000);
const PROBE_FILE_KEY = "astorie-smoke-scope-probe-v1";
const PAID_JOBS = 3; // image, video, video to cancel (the replay must not buy a fourth)

// Money is compared as integer micro-USD, never as floats.
const micros = (s) => {
  const [whole, frac = ""] = String(s).split(".");
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0").slice(0, 6));
};
const usd = (m) => `${m < 0n ? "-" : ""}${(m < 0n ? -m : m) / 1_000_000n}.${String((m < 0n ? -m : m) % 1_000_000n).padStart(6, "0")}`;

console.log(`@astorie/client ${sdk.VERSION} real-API smoke against ${env.ASTORIE_BASE_URL ?? "(ASTORIE_BASE_URL unset)"}`);
console.log(`  image: ${IMAGE_MODEL} ${JSON.stringify(IMAGE_INPUT)}`);
console.log(`  video: ${VIDEO_MODEL} ${JSON.stringify(VIDEO_INPUT)}`);
console.log(`  at most ${PAID_JOBS} paid jobs, each capped at ${MAX_CHARGE} USD: worst case ${usd(micros(MAX_CHARGE) * BigInt(PAID_JOBS))} USD`);
if (!args.has("--yes")) {
  console.log("Dry plan only. Re-run with --yes to spend from this account.");
  process.exit(2);
}

const client = new sdk.Astorie();
const results = [];
const charged = []; // jobs this run paid for, read back after they are terminal

async function step(name, fn) {
  const started = Date.now();
  try {
    const note = (await fn()) ?? "";
    results.push({ name, outcome: "PASS", note });
  } catch (error) {
    const detail = error instanceof sdk.APIStatusError ? `${error.status} ${error.code} (${error.requestId})` : error?.message;
    results.push({ name, outcome: "FAIL", note: String(detail), denied: error instanceof sdk.PermissionDeniedError });
  }
  const last = results.at(-1);
  console.log(`${last.outcome.padEnd(4)} ${name} ${last.note} [${Date.now() - started} ms]`);
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function rejectsWith(promise, type) {
  try {
    await promise;
  } catch (error) {
    expect(error instanceof type, `expected ${type.name}, got ${error?.name}: ${error?.message}`);
    return error;
  }
  throw new Error(`expected ${type.name}, but the call succeeded`);
}

const opts = { maxChargeAmount: MAX_CHARGE, timeoutMs: TIMEOUT_MS, pollIntervalMs: 1_000 };
let before;
let image;

// -- free checks (no admission, no money) ---------------------------------------------------

await step("bad key is AuthenticationError", async () => {
  const bad = new sdk.Astorie({ apiKey: "not-a-real-key", maxRetries: 0 });
  const error = await rejectsWith(bad.getBalance(), sdk.AuthenticationError);
  return `${error.status} ${error.code}`;
});

await step("list models", async () => {
  const ids = (await client.listModels()).data.map((m) => m.id);
  const missing = [IMAGE_MODEL, VIDEO_MODEL].filter((id) => !ids.includes(id));
  return `${ids.length} models${missing.length ? `; not listed (may still be priced): ${missing.join(", ")}` : ""}`;
});

await step("balance before", async () => {
  before = await client.getBalance();
  return `available ${before.available_amount}, reserved ${before.reserved_amount}`;
});

await step("invalid input is InvalidRequestError, not retried, not charged", async () => {
  const error = await rejectsWith(client.submit(IMAGE_MODEL, { not_a_field: true }, opts), sdk.InvalidRequestError);
  return `${error.status} ${error.code} ${JSON.stringify(error.details)}`;
});

// -- the rest of the surface, free: a missing scope (403) stops the run before any money moves -

const endpoints = [
  ["capabilities (getModel)", async () => (await client.getModel(IMAGE_MODEL), "answered")],
  ["job list (listJobs)", async () => (await client.listJobs({ limit: 1 }), "answered")],
  ["ledger (listLedger)", async () => (await client.listLedger({ limit: 1 }), "answered")],
  ["usage (getUsage)", async () => (await client.getUsage(), "answered")],
  [
    "file allocation, one per account (createFile)",
    async () => {
      const { file, replayed } = await client.createFile({ filename: "probe.png", mimeType: "image/png", sizeBytes: 1, idempotencyKey: PROBE_FILE_KEY });
      return `${file.file_id}${replayed ? " (replayed)" : ""}`;
    },
  ],
];
for (const [name, call] of endpoints) await step(name, call);
if (results.some((r) => r.denied)) {
  console.log("A scope is missing (403 above); stopping before any paid job.");
  process.exit(1);
}

// -- paid flows ------------------------------------------------------------------------------

await step("quote, then read it back", async () => {
  const quote = await client.quote(IMAGE_MODEL, IMAGE_INPUT);
  expect(quote.object === "quote" && quote.max_charge_amount, "quote shape");
  const again = await client.getQuote(quote.id);
  expect(again.id === quote.id, "getQuote returns the same quote");
  return `${quote.id} quoted ${quote.quoted_amount}, max ${quote.max_charge_amount}`;
});

await step("image: submit and wait", async () => {
  image = await client.run(IMAGE_MODEL, IMAGE_INPUT, opts);
  charged.push(image.job.id);
  expect(image.job.status === "succeeded", `status ${image.job.status} ${JSON.stringify(image.job.error)}`);
  expect(image.job.output?.assets?.length > 0, "no output assets");
  return `${image.job.id} ${image.job.output.assets[0].url ?? "(no url)"}`;
});

await step("image: download the result from the asset host", async () => {
  expect(image, "needs the image job");
  const bytes = await client.downloadAsset(image.job.output.assets[0]);
  expect(bytes.byteLength > 0, "empty download");
  return `${bytes.byteLength} bytes`;
});

await step("image: same key replays the original job, nothing new bought", async () => {
  expect(image, "needs the image job");
  const again = await client.submit(IMAGE_MODEL, IMAGE_INPUT, { ...opts, idempotencyKey: image.idempotencyKey });
  expect(again.replayed === true && again.job.id === image.job.id, `replayed=${again.replayed} id=${again.job.id}`);
  return `replayed ${again.job.id}`;
});

await step("video: submit and wait", async () => {
  const video = await client.run(VIDEO_MODEL, VIDEO_INPUT, opts);
  charged.push(video.job.id);
  expect(video.job.status === "succeeded", `status ${video.job.status} ${JSON.stringify(video.job.error)}`);
  const asset = video.job.output?.assets?.[0];
  expect(asset, "no output assets");
  const bytes = await client.downloadAsset(asset);
  expect(bytes.byteLength > 0, "empty download");
  return `${video.job.id} ${asset.url ?? "(no url)"}, downloaded ${bytes.byteLength} bytes`;
});

await step("cancel: intent recorded, outcome read separately", async () => {
  const { job } = await client.submit(VIDEO_MODEL, VIDEO_INPUT, opts);
  charged.push(job.id);
  let intent;
  try {
    const canceled = await client.cancel(job.id);
    intent = `${canceled.status}${canceled.message ? ` "${canceled.message}"` : ""}`;
    expect(["cancel_requested", "canceled"].includes(canceled.status), `cancel returned ${canceled.status}`);
  } catch (error) {
    // The job may finish before the cancel lands; that is a valid outcome, not a failure.
    if (!(error instanceof sdk.JobNotCancelableError)) throw error;
    intent = "already final (409 job_not_cancelable)";
  }
  const final = await client.wait(job.id, opts);
  expect(sdk.TERMINAL_STATUSES.has(final.status), `not terminal: ${final.status}`);
  return `${job.id}: ${intent} -> ${final.status}, billing ${final.billing.state} charged ${final.billing.charged_amount}`;
});

await step("balance after: drop equals what the jobs charged, nothing left reserved", async () => {
  expect(before, "needs the balance before");
  let spent = 0n;
  for (const id of charged) {
    const job = await client.getJob(id);
    expect(job.billing.state !== "reserved", `${id} still reserved`);
    spent += micros(job.billing.charged_amount);
  }
  const after = await client.getBalance();
  const drop = micros(before.available_amount) - micros(after.available_amount);
  const reservedDelta = micros(after.reserved_amount) - micros(before.reserved_amount);
  // Another client spending from the same account at the same time breaks this check.
  expect(drop === spent, `available dropped ${usd(drop)} but jobs charged ${usd(spent)}`);
  expect(reservedDelta === 0n, `reserved changed by ${usd(reservedDelta)}`);
  return `spent ${usd(spent)} USD across ${charged.length} jobs; available ${after.available_amount}`;
});

const failed = results.filter((r) => r.outcome === "FAIL");
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
