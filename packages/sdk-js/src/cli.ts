// `astorie` CLI: the core pay-as-you-go flow on one API key, over the same
// `Astorie` client (retries, idempotency-key reuse). It never defaults a spending ceiling.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { parseArgs } from "node:util";

import { Astorie } from "./client";
import { APIConnectionError, APIStatusError, AstorieError } from "./errors";
import type { ErrorDetail, Job } from "./types";
import { VERSION } from "./version";

const USAGE = `Usage: astorie <command> [options]

Commands:
  models                                   List models
  quote <model> --input <json|@file>       Price a job (spends nothing)
  submit <model> --input <json|@file> --max-charge <usd> [--idempotency-key <key>] [--wait]
                                           Start a paid job; reuse the printed key to retry safely
  status <job_id>, jobs get <job_id>       Show a job
  result <job_id> [--download <dir>]       Show a job's output URLs, optionally saving the files
  cancel <job_id>                          Cancel a job (after dispatch it may still be charged)
  balance                                  Show the wallet balance
  usage [--start <date>] [--end <date>]    Show charged spend per UTC day, model and key
                                           (YYYY-MM-DD, --end not included; default last 30 days)

Options: --json prints the raw API response. --version prints the CLI version.
Environment: ASTORIE_API_KEY, ASTORIE_BASE_URL (e.g. https://astorie.ai/api/gateway).
Exit codes: 0 ok, 1 API or network error, 2 usage error.`;

class UsageError extends Error {}

// A failed submit may still have been accepted server-side; the key is the only way to
// recover that job instead of buying a second one, so it is printed before the error.
function printIdempotencyKey(error: unknown): void {
  const key = error instanceof APIStatusError || error instanceof APIConnectionError ? error.idempotencyKey : undefined;
  if (key) console.error(`idempotency-key ${key} (re-run with --idempotency-key ${key} to recover the same job)`);
}

async function readInput(value: string | undefined): Promise<Record<string, unknown>> {
  if (value === undefined) throw new UsageError("--input is required");
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.startsWith("@") ? await readFile(value.slice(1), "utf8") : value);
  } catch {
    // A fixed message: the parser's own text quotes the input, which may hold secrets.
    throw new UsageError(value.startsWith("@") ? `--input: ${value.slice(1)} is not readable JSON` : "--input is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new UsageError("--input must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function allowedText(limit: unknown): string {
  if (typeof limit !== "object" || limit === null) return "";
  const { allowed, min, max } = limit as { allowed?: unknown; min?: unknown; max?: unknown };
  const parts = [
    ...(Array.isArray(allowed) && allowed.length > 0 ? [`allowed: ${allowed.map(String).join(", ")}`] : []),
    ...(typeof min === "number" ? [`min: ${min}`] : []),
    ...(typeof max === "number" ? [`max: ${max}`] : []),
  ];
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

function detailLines(details: ErrorDetail[] | undefined): string[] {
  return (details ?? []).map(({ field, reason, message, limit }) => {
    const text = typeof message === "string" && message ? message : reason;
    return `  ${[field, text].filter(Boolean).join(": ")}${allowedText(limit)}`;
  });
}

function jobLine(job: Job): string {
  const line = `${job.id} ${job.status}`;
  return job.error ? [line, `${job.error.code}: ${job.error.message}`, ...detailLines(job.error.details)].join("\n") : line;
}

async function download(job: Job, dir: string): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const saved: string[] = [];
  for (const asset of job.output.assets) {
    if (!asset.url) continue;
    const response = await fetch(asset.url);
    if (!response.ok) throw new AstorieError(`Download of ${asset.id} failed with HTTP ${response.status}`);
    // The id names a file under --download: never a path component from the server.
    const name = basename(asset.id);
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === "..") throw new AstorieError(`Refusing to save asset with unsafe id ${JSON.stringify(asset.id)}`);
    const path = join(dir, name + extname(new URL(asset.url).pathname));
    await writeFile(path, new Uint8Array(await response.arrayBuffer()));
    saved.push(path);
  }
  return saved;
}

async function run(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      input: { type: "string" },
      "max-charge": { type: "string" },
      "idempotency-key": { type: "string" },
      wait: { type: "boolean" },
      download: { type: "string" },
      start: { type: "string" },
      end: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
    },
  });
  const [command, arg, ...extra] = positionals[0] === "jobs" && positionals[1] === "get" ? ["status", ...positionals.slice(2)] : positionals;
  if (values.version) return void console.log(VERSION);
  if (values.help || command === undefined) throw new UsageError("");
  const needsArg = ["quote", "submit", "status", "result", "cancel"].includes(command);
  if (!["models", "balance", "usage"].includes(command) && !needsArg) throw new UsageError(`unknown command: ${command}`);
  if (needsArg ? arg === undefined || extra.length > 0 : arg !== undefined) {
    throw new UsageError(`wrong number of arguments for ${command}`);
  }
  if (!process.env.ASTORIE_API_KEY) throw new UsageError("set ASTORIE_API_KEY");
  if (!process.env.ASTORIE_BASE_URL) throw new UsageError("set ASTORIE_BASE_URL");
  const client = new Astorie({ userAgent: `astorie-cli/${VERSION}` });
  const target = arg ?? "";
  const print = (raw: unknown, human: string) => console.log(values.json ? JSON.stringify(raw, null, 2) : human);

  switch (command) {
    case "models": {
      const list = await client.listModels();
      return print(list, list.data.map((m) => `${m.id}${m.price ? `  ${m.price.amount} ${m.price.currency}/${m.price.unit}` : ""}`).join("\n"));
    }
    case "quote": {
      const quote = await client.quote(target, await readInput(values.input));
      return print(quote, `max charge ${quote.max_charge_amount} ${quote.currency} (quoted ${quote.quoted_amount})\nquote ${quote.id} expires ${quote.expires_at}`);
    }
    case "submit": {
      const input = await readInput(values.input);
      const submission = await client.submit(target, input, {
        ...(values["max-charge"] !== undefined && { maxChargeAmount: values["max-charge"] }),
        ...(values["idempotency-key"] !== undefined && { idempotencyKey: values["idempotency-key"] }),
      });
      // The key goes to stderr first, so it survives a later wait failure.
      console.error(`idempotency-key ${submission.idempotencyKey}${submission.replayed ? " (replayed)" : ""}`);
      const job = values.wait ? await client.wait(submission.job.id) : submission.job;
      return print({ ...submission, job }, jobLine(job));
    }
    case "status": {
      const job = await client.getJob(target);
      return print(job, jobLine(job));
    }
    case "result": {
      const job = await client.getJob(target);
      const lines = [jobLine(job), ...job.output.assets.map((a) => a.url ?? `${a.id} (no url)`)];
      if (values.download !== undefined) lines.push(...(await download(job, values.download)).map((p) => `saved ${p}`));
      return print(job, lines.join("\n"));
    }
    case "cancel": {
      const job = await client.cancel(target);
      return print(job, `${jobLine(job)}${typeof job.message === "string" ? `\n${job.message}` : ""}`);
    }
    case "balance": {
      const balance = await client.getBalance();
      return print(balance, `available ${balance.available_amount} ${balance.currency}, reserved ${balance.reserved_amount}, debt ${balance.debt_amount}`);
    }
    case "usage": {
      const usage = await client.getUsage({
        ...(values.start !== undefined && { start: values.start }),
        ...(values.end !== undefined && { end: values.end }),
      });
      const rows = usage.data.map((r) => `${r.date}  ${r.model}  ${r.api_key_name} (...${r.api_key_last_four})  jobs ${r.jobs}  ${r.spend} ${usage.currency}`);
      return print(usage, [...rows, `total ${usage.total_spend} ${usage.currency}, jobs ${usage.total_jobs}, ${usage.start} to ${usage.end} (end not included)`].join("\n"));
    }
  }
}

run(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof UsageError || (error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"))) {
    if (error.message) console.error(`astorie: ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
  } else if (error instanceof APIStatusError) {
    printIdempotencyKey(error);
    console.error(`${error.code ?? `http_${error.status}`}: ${error.message}${error.requestId === undefined ? " (request_id none)" : ""}`);
    for (const line of detailLines(error.details)) console.error(line);
    process.exitCode = 1;
  } else {
    printIdempotencyKey(error);
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
});
