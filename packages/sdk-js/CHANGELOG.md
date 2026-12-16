# Changelog

## 0.9.1 — unreleased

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
