// The built `astorie` bin (dist/cli.js; test/global-setup.ts builds it once when missing, so `pnpm test`
// works on a fresh checkout) against packages/sdk-fixtures/stub-server.mjs, spawned exactly as e2e.test.ts does.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { VERSION } from "../src/index";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const IMAGE = "demo/image-v1";
const INPUT = JSON.stringify({ prompt: "A red chair on a white background", size: "1024x1024" });

let stub: ChildProcess | undefined;
let baseURL: string;

beforeAll(async () => {
  const server = fileURLToPath(new URL("../../sdk-fixtures/stub-server.mjs", import.meta.url));
  stub = spawn(process.execPath, [server, "--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  const line: string = await new Promise((resolve) => createInterface({ input: stub!.stdout! }).once("line", resolve));
  expect(line).toMatch(/^listening on /);
  baseURL = line.replace("listening on ", "").trim();
});

afterAll(() => {
  stub?.kill();
});

function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { env: { PATH: process.env.PATH ?? "", ASTORIE_API_KEY: "test-key-not-real", ASTORIE_BASE_URL: baseURL, ...env } },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
    );
  });
}

describe("astorie CLI", { timeout: 30_000 }, () => {
  it("lists models and shows the balance", async () => {
    const models = await cli(["models"]);
    expect(models.code).toBe(0);
    expect(models.stdout).toContain(IMAGE);
    const balance = await cli(["balance", "--json"]);
    expect(balance.code).toBe(0);
    expect(JSON.parse(balance.stdout)).toMatchObject({ object: "balance" });
  });

  it("shows usage rows and the total, or the raw report with --json", async () => {
    const usage = await cli(["usage", "--start", "2026-10-27", "--end", "2026-10-29"]);
    expect(usage.code).toBe(0);
    expect(usage.stdout.trim().split("\n")).toEqual([
      "2026-10-27  demo/image-v1  production (...a1b2)  jobs 2  0.400000 USD",
      "2026-10-28  demo/video-v1  staging (...c3d4)  jobs 1  0.500000 USD",
      "total 0.900000 USD, jobs 3, 2026-10-27 to 2026-10-29 (end not included)",
    ]);
    const raw = await cli(["usage", "--json"]);
    expect(JSON.parse(raw.stdout)).toMatchObject({ object: "usage_report", total_spend: "0.900000" });
  });

  it("quotes with --input @file and puts the max charge first", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astorie-cli-"));
    const file = join(dir, "input.json");
    await writeFile(file, INPUT);
    const quote = await cli(["quote", IMAGE, "--input", `@${file}`]);
    expect(quote.code).toBe(0);
    expect(quote.stdout).toMatch(/^max charge \d+\.\d{6} USD/);
  });

  it("replays a submit with the same key, then reads, waits for and cancels jobs", async () => {
    const args = ["submit", IMAGE, "--input", INPUT, "--max-charge", "1.000000", "--idempotency-key", "cli-k1", "--json"];
    const first = await cli(args);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stderr).toContain("idempotency-key cli-k1");
    const second = await cli(args);
    expect(second.stderr).toContain("(replayed)");
    const a = JSON.parse(first.stdout) as { job: { id: string }; replayed: boolean };
    const b = JSON.parse(second.stdout) as { job: { id: string }; replayed: boolean };
    expect(b.job.id).toBe(a.job.id);
    expect([a.replayed, b.replayed]).toEqual([false, true]);

    const status = await cli(["status", a.job.id]);
    expect(status.stdout).toMatch(new RegExp(`^${a.job.id} `));
    const jobsGet = await cli(["jobs", "get", a.job.id]);
    expect(jobsGet.code, jobsGet.stderr).toBe(0);
    expect(jobsGet.stdout).toMatch(new RegExp(`^${a.job.id} `));

    const waited = await cli(["submit", IMAGE, "--input", INPUT, "--max-charge", "1.000000", "--wait"]);
    expect(waited.code, waited.stderr).toBe(0);
    const id = waited.stdout.split(" ")[0]!;
    expect(waited.stdout.trim()).toBe(`${id} succeeded`);
    const result = await cli(["result", id]);
    expect(result.stdout).toMatch(/https:\/\/files\.example\.invalid\//);

    const fresh = JSON.parse((await cli(["submit", IMAGE, "--input", INPUT, "--max-charge", "1.000000", "--json"])).stdout) as { job: { id: string } };
    const cancel = await cli(["cancel", fresh.job.id]);
    expect(cancel.code, cancel.stderr).toBe(0);
    expect(cancel.stdout).toMatch(/cancel/);
  });

  it("exits 1 with code: message (request_id) on API errors", async () => {
    const noCeiling = await cli(["submit", IMAGE, "--input", INPUT]);
    expect(noCeiling.code).toBe(1);
    expect(noCeiling.stderr).toMatch(/^spend_limit_required: .+ \(request_id /m);
    const unauthorized = await cli(["balance"], { ASTORIE_API_KEY: "not a key" });
    expect(unauthorized.code).toBe(1);
    expect(unauthorized.stderr).toMatch(/^unauthorized: /);
  });

  describe("reasons sent by the API", () => {
    const details = [
      { field: "input.resolution", reason: "invalid_value", message: "Must be one of the allowed values.", limit: { allowed: ["540p", "720p", "1080p"] } },
      { field: "input.duration", reason: "out_of_range", limit: { min: 1, max: 16 } },
    ];
    const job = (id: string, error: unknown) => ({ id, status: error ? "failed" : "succeeded", error, output: { assets: [] } });
    const jobs: Record<string, unknown> = {
      job_input: job("job_input", { code: "invalid_input", message: "Invalid input. See details, then submit a new job.", retryable: false, details }),
      job_plain: job("job_plain", { code: "generation_failed", message: "Generation failed. Submit a new job to retry.", retryable: true, details: [] }),
      job_ok: job("job_ok", null),
    };
    const api = createServer((req, res) => {
      const found = jobs[req.url!.split("/").pop()!];
      res.writeHead(req.method === "GET" && found ? 200 : 400, { "content-type": "application/json" });
      res.end(JSON.stringify(found && req.method === "GET" ? found : { error: { code: "invalid_input", message: "The model input is invalid.", retryable: false, details }, request_id: "req_1" }));
    });
    let env: Record<string, string>;
    beforeAll(async () => {
      await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
      env = { ASTORIE_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}` };
    });
    afterAll(() => {
      api.close();
    });
    const detailText = ["  input.resolution: Must be one of the allowed values. (allowed: 540p, 720p, 1080p)", "  input.duration: out_of_range (min: 1, max: 16)"];

    it("names each wrong field and what is allowed", async () => {
      const wrong = await cli(["submit", IMAGE, "--input", INPUT, "--max-charge", "1.000000", "--idempotency-key", "k"], env);
      expect(wrong.code).toBe(1);
      expect(wrong.stderr.trimEnd().split("\n").slice(1)).toEqual(["invalid_input: The model input is invalid. (request_id req_1)", ...detailText]);
    });

    it("shows why a job failed, and leaves other jobs and --json as they were", async () => {
      expect((await cli(["status", "job_input"], env)).stdout.trimEnd().split("\n")).toEqual([
        "job_input failed",
        "invalid_input: Invalid input. See details, then submit a new job.",
        ...detailText,
      ]);
      expect((await cli(["status", "job_plain"], env)).stdout).toBe("job_plain failed\ngeneration_failed: Generation failed. Submit a new job to retry.\n");
      expect((await cli(["status", "job_ok"], env)).stdout).toBe("job_ok succeeded\n");
      expect(JSON.parse((await cli(["status", "job_input", "--json"], env)).stdout)).toEqual(jobs.job_input);
    });
  });

  it("prints the idempotency key when a submit fails after retries, so the job can be recovered", async () => {
    // __unavailable__ makes the stub answer 503 on every attempt; the client retries, then throws.
    const failed = await cli(["submit", IMAGE, "--input", JSON.stringify({ prompt: "__unavailable__" }), "--max-charge", "1.000000", "--idempotency-key", "recover-me"]);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toMatch(/^idempotency-key recover-me \(re-run with --idempotency-key recover-me/m);
    expect(failed.stderr).toMatch(/^service_unavailable: /m);
  });

  it("never echoes the input on a JSON parse failure", async () => {
    const sentinel = "SECRET_SENTINEL_8f3a";
    const inline = await cli(["quote", IMAGE, "--input", sentinel]);
    expect(inline.code).toBe(2);
    expect(inline.stderr).not.toContain(sentinel);
    const dir = await mkdtemp(join(tmpdir(), "astorie-cli-"));
    const file = join(dir, "input.json");
    await writeFile(file, `{${sentinel}`);
    const fromFile = await cli(["quote", IMAGE, "--input", `@${file}`]);
    expect(fromFile.code).toBe(2);
    expect(fromFile.stderr).not.toContain(sentinel);
  });

  it("prints the package version for --version and exits 0 without a key", async () => {
    const result = await cli(["--version"], { ASTORIE_API_KEY: "", ASTORIE_BASE_URL: "" });
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(VERSION);
  });

  it("exits 2 on usage errors", async () => {
    for (const args of [["quote", IMAGE, "--input", "[1]"], ["quote", IMAGE, "--input", "{"], ["frobnicate"], [], ["status"], ["jobs"], ["jobs", "get"], ["balance", "--nope"], ["usage", "2026-10-27"]]) {
      expect((await cli(args)).code, args.join(" ")).toBe(2);
    }
    const noKey = await cli(["balance"], { ASTORIE_API_KEY: "" });
    expect(noKey.code).toBe(2);
    expect(noKey.stderr).toContain("ASTORIE_API_KEY");
  });
});
