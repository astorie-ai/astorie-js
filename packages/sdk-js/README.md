# @astorie/client

Official JavaScript/TypeScript client for the Astorie public API (`/v1`). ESM and CommonJS,
bundled types, no runtime dependencies (uses the global `fetch`).

> **Beta.** Built against the API v0.1 **draft** contract. Shapes can change before 1.0.

## Install

```bash
npm install @astorie/client
```

Current version: **0.9.2**.

**Base URL is required.** There is no default yet: pass `baseURL` or set
`ASTORIE_BASE_URL=https://astorie.ai/api/gateway` (the client appends `/v1/...`).

`yarn add`, `pnpm add` and `bun add` install the same package. Node.js 20+ (tested on 20, 22
and 24). Use it from server code only; never ship an API key to a browser.

## Quick start

Before you start: there is no starter credit. In the Astorie Gateway console, top up $5 in
Billing and create an API key with the `jobs:create` and `jobs:read` scopes.

Three commands, from a shell:

```bash
npm install --global @astorie/client@0.9.2
export ASTORIE_API_KEY=ast_gw_... ASTORIE_BASE_URL=https://astorie.ai/api/gateway
astorie submit google/nano-banana-2 --input '{"prompt":"A red chair on a white background","aspect_ratio":"1:1","resolution":"1K","output_format":"png"}' --max-charge 0.10 --wait
```

`--wait` prints the job ID and its final status; `astorie result <job_id>` prints the image URL.

From code:

```ts
import { Astorie } from "@astorie/client";

const client = new Astorie(); // reads ASTORIE_API_KEY and ASTORIE_BASE_URL

const { job } = await client.run(
  "google/nano-banana-2",
  { prompt: "A red chair on a white background", aspect_ratio: "1:1", resolution: "1K", output_format: "png" },
  { maxChargeAmount: "0.100000" }, // your spending ceiling, a decimal string
);

if (job.status === "succeeded") {
  console.log(job.output.assets.map((asset) => asset.url));
} else {
  console.log(job.status, job.error);
}
```

## Methods

| Method | `/v1` call |
|---|---|
| `listModels()` / `getModel(model)` | `GET /v1/models`, `GET /v1/capabilities?model=<model ID>` (the exact ID from `listModels()`, e.g. `google/nano-banana-2`) |
| `quote(model, input)` / `getQuote(id)` | `POST /v1/quotes` (optional price preview), `GET /v1/quotes/{id}` |
| `submit(model, input, { maxChargeAmount, idempotencyKey, quoteId, clientReferenceId, webhookUrl })` | `POST /v1/jobs` → `{ job, idempotencyKey, replayed }` |
| `getJob(id)` / `listJobs({ limit, cursor })` | `GET /v1/jobs/{id}`, `GET /v1/jobs` |
| `cancel(id)` | `POST /v1/jobs/{id}/cancel` → the job |
| `wait(id, { timeoutMs, pollIntervalMs })` | polls `getJob` until `succeeded` / `failed` / `canceled` |
| `run(model, input, options)` | `submit` then `wait`, same job and key |
| `getAccount()` / `getBalance()` / `listLedger({ afterSeq, limit })` | account reads |
| `getUsage({ start, end })` | charged spend per UTC day, model and API key (`YYYY-MM-DD`, `end` not included). **From 0.9.2** |
| `uploadFile(data, { filename, mimeType, idempotencyKey })` | `POST /v1/files`, then PUT the bytes to storage → `{ file, idempotencyKey, replayed }` |
| `createFile({ filename, mimeType, sizeBytes, idempotencyKey })` | `POST /v1/files` only (allocation; you PUT the bytes yourself) |
| `downloadAsset(asset \| url, { timeoutMs })` | GET a result asset's `url` → `Uint8Array` |

`getBalance()`, `listLedger()` and `getUsage()` need a key with the `wallet:read` scope. A console
key has it only if an owner turned on **May read balance and usage** when creating it. Any other key
gets `403 scope_denied`. You can also open Billing in the console.

## Input files

Inputs that take media accept either a public `https` URL or a `file_id` you uploaded:

```ts
import { readFile } from "node:fs/promises";

const { file } = await client.uploadFile(await readFile("chair.png"), {
  filename: "chair.png",
  mimeType: "image/png", // sent as given; the SDK never guesses it
});
await client.run(
  "google/nano-banana-2",
  {
    prompt: "The same chair in blue",
    aspect_ratio: "auto",
    resolution: "1K",
    output_format: "png",
    images: [{ file_id: file.file_id }],
  },
  { maxChargeAmount: "0.100000" },
);
```

`uploadFile()` allocates the file, then PUTs the bytes straight to object storage with exactly the
headers the server returned; your API key is never sent to storage. The upload is write-once:
to recover an uncertain upload, call `uploadFile()` again with the same `idempotencyKey` (the
allocation replays and an existing object counts as uploaded). Storage refusing the PUT (expired
URL, wrong size) throws `UploadError` with `status`, `fileId` and `idempotencyKey`. Uploaded
inputs are kept 7 days.

## Results

Each finished job lists its outputs in `job.output.assets`, each with a `url`.
`downloadAsset()` fetches the bytes; result URLs need no credentials, so your API key is never
sent to the asset host:

```ts
import { writeFile } from "node:fs/promises";

const job = await client.getJob("job_...");
await writeFile("result.png", await client.downloadAsset(job.output.assets[0]));
```

Network errors, 429 and 5xx are retried; an expired or missing result throws `DownloadError`
with `status`. Each attempt may take up to `uploadTimeoutMs`.

## Behaviour you can rely on

- **Pass-through.** Responses are returned as the server sent them; status and code types
  accept unknown strings so a new server value never breaks your build. The client never
  computes prices, re-maps states or decides billing. Money is always a six-decimal string;
  passing a number throws `TypeError`.
- **Spending authorization is yours.** `maxChargeAmount` is never defaulted. Omit it only if
  your account or key has a standing per-request limit; otherwise the server answers
  `400 spend_limit_required`.
- **Idempotent submit.** Every `submit()` sends an `Idempotency-Key` (generated unless you pass
  one), reuses it for every retry, returns it as `idempotencyKey` and puts it on every error.
  To recover an uncertain submit, call `submit()` again with that key: you get the original
  job, never a second purchase, and `replayed` is `true`. The SDK never creates a new job after
  a failure.
- **Retries.** Up to 3, with backoff and jitter, honouring `Retry-After`. The server's
  `error.retryable` flag decides; without one, network errors, timeouts, `429` and `5xx` retry.
  Invalid input, auth, payment and conflict errors are never retried.
- **`wait()`** resolves when execution is terminal — a `failed` job is a value, not a
  rejection. It ignores stale (lower `version`) responses. On local timeout it throws
  `WaitTimeoutError` with `jobId` and `job`: **the job was not cancelled** and may still be
  charged. `run()` also sets `idempotencyKey` on it.
- **`cancel()`** records intent. `cancel_requested` is not `canceled`: call `wait()` for the
  outcome. Cancelling a job that already succeeded or failed throws `JobNotCancelableError`.
  Cancel has no idempotency key, so on that 409 the client re-reads the job once: if an earlier
  attempt whose response was lost did record the cancel, you get the job back instead.

## Billing

You are charged only when a job succeeds. Failed, expired and lost jobs are refunded in full,
automatically. Cancelling a job before our gateway accepts it is free; once the gateway has
accepted it, the job is charged. A partial batch is charged for the outputs it delivered; a job
with no outcome an hour after it was sent fails and is refunded.

## Errors

All errors extend `AstorieError`. HTTP errors extend `APIStatusError` and carry `status`,
`code`, `message`, `retryable`, `details`, `requestId`, `jobId`, `retryAfterSeconds`, `body` and
`idempotencyKey`:

`InvalidRequestError` (400/413/415/422), `AuthenticationError` (401), `PaymentRequiredError`
(402) › `InsufficientFundsError`, `PermissionDeniedError` (403), `NotFoundError` (404),
`ConflictError` (409) › `IdempotencyKeyConflictError`, `JobNotCancelableError`, `GoneError`
(410), `RateLimitError` (429), `ServerError` (5xx). Transport failures throw
`APIConnectionError` / `APITimeoutError`; a refused storage upload throws `UploadError`;
a webhook that fails verification throws `WebhookVerificationError`.

## Verify webhooks

Jobs submitted with `webhook_url` get one signed POST when they finish (`job.completed`,
`job.failed` or `job.canceled`), signed with [Standard Webhooks](https://www.standardwebhooks.com).
Verify it against the **raw** body with the secret from the developer console:

```ts
import { verifyWebhook, WebhookVerificationError } from "@astorie/client";

const event = await verifyWebhook(rawBody, request.headers, process.env.ASTORIE_WEBHOOK_SECRET!);
```

It checks the HMAC-SHA256 signature in constant time, rejects timestamps more than
`toleranceSeconds` (default 300) away, and throws `WebhookVerificationError` otherwise. During a
secret rotation pass both secrets as an array. Delivery is at least once: dedupe on the
`webhook-id` header. Retries send the same body, so an old event can be out of date, for example
about billing. Read the job again with `getJob()`: the higher `version` is newer. Download files you
want to keep.

If `5xx` or retryable errors persist, check the [status page](https://astorie.instatus.com) for a
known incident before retrying further.

## CLI

The package installs an `astorie` command for the same flow from a shell:

```bash
export ASTORIE_API_KEY=ast_gw_...
export ASTORIE_BASE_URL=https://astorie.ai/api/gateway   # required; the client appends /v1/...
astorie models
astorie quote google/nano-banana-2 --input '{"prompt":"a red chair","aspect_ratio":"1:1","resolution":"1K","output_format":"png"}'   # or --input @input.json
astorie submit google/nano-banana-2 --input '{"prompt":"a red chair","aspect_ratio":"1:1","resolution":"1K","output_format":"png"}' --max-charge 0.100000 --wait
astorie status job_...          # or: astorie jobs get job_...
astorie result job_... --download ./out
astorie cancel job_...
astorie balance                 # needs wallet:read, see Methods
astorie usage --start 2026-12-01 --end 2027-01-01   # needs wallet:read; from 0.9.2
```

`submit` never defaults `--max-charge`; it prints the `Idempotency-Key` to stderr, and running it
again with `--idempotency-key <that key>` returns the same job without paying twice. `--json`
prints the raw API response, and `astorie --version` prints the CLI version. Exit codes: 0 ok, 1 API or network error (`code: message
(request_id ...)` on stderr), 2 usage error. From 0.9.2 the lines below the error name
each wrong field and what is allowed, and `astorie status` prints the reason of a failed job.

## Configuration

`new Astorie({ apiKey, baseURL, timeoutMs: 60_000, uploadTimeoutMs: 600_000, maxRetries: 3, auth, fetch })`.
`timeoutMs` bounds each API request. `uploadTimeoutMs` bounds each storage PUT of `uploadFile()`
including the body transfer; raise it, or pass `timeoutMs` to `uploadFile()`, for large files on
slow links. `auth` is a function returning request headers; it replaces API-key auth and is the
extension point for account authorization later.

## Development

```bash
pnpm --filter @astorie/client check   # tsc, vitest (shared contract cases + e2e vs the stub), tsup, publint, attw
```

The shared fixtures and stub live in `packages/sdk-fixtures/` (see its README).
`scripts/consumer-smoke.mjs` exercises the packed tarball from a clean project.
