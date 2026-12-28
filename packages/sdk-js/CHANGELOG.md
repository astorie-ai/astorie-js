# Changelog

## 0.9.2 — 2026-12-28

- `Quote` and `JobBilling` carry `list_amount` and `discount_percent`: the price before the
  account's discount, and the discount itself.
- `getUsage({ start, end })` and `astorie usage`: charged spend per UTC day, model and API key
  (`GET /v1/usage`). `UsageReport` and `UsageRow` types.
- The `astorie` CLI says what is wrong: an API error lists each field and what is allowed, and
  `status`, `result`, `cancel` and `submit --wait` print the reason of a failed job.
- `ModelProvider` type and the optional `providers` list on `Model` and `CatalogModel`.

## 0.9.1

First public release, against the API v0.1 draft contract (revision `0.1.6-draft`).
Base URL is required: pass it or set `ASTORIE_BASE_URL` (today
`https://astorie.ai/api/gateway`). There is no default until the public `/v1` host serves.
Published from https://github.com/astorie-ai/astorie-js with npm provenance. Version 0.9.0
was never published to npm.

- `Astorie` client covering models, quotes, jobs (submit, get, list, cancel, wait, run),
  account, balance and ledger. ESM + CJS, bundled types, no runtime dependencies.
- Idempotent submit: generated or caller-supplied `Idempotency-Key`, reused across retries,
  returned as `idempotencyKey` and carried on every error; `replayed` reports a server replay.
- Bounded retries driven by the server's `error.retryable` flag and `Retry-After`.
- `uploadFile()` / `createFile()` for input files (`POST /v1/files`, then a presigned PUT that
  never carries the API key); write-once aware recovery with the same key; `UploadError`.
- `downloadAsset()` fetches a result asset's bytes without sending the API key; `DownloadError`.
- Typed errors per HTTP status, plus `InsufficientFundsError`, `IdempotencyKeyConflictError`
  and `JobNotCancelableError`.
- `verifyWebhook()` verifies signed job webhooks (Standard Webhooks, WebCrypto HMAC-SHA256,
  secret rotation, timestamp tolerance) and returns a typed `WebhookEvent`;
  `WebhookVerificationError`.
- `astorie` CLI (`bin`): `models`, `quote`, `submit` (`--max-charge` required by the server,
  `--idempotency-key`, `--wait`), `status`, `result [--download]`, `cancel`, `balance`, `--json`;
  `jobs get` is an alias of `status`; exit codes 0 / 1 (API error) / 2 (usage).
