// The built `astorie` bin (dist/cli.js; test/global-setup.ts builds it once when missing, so `pnpm test`
// works on a fresh checkout) against packages/sdk-fixtures/stub-server.mjs, spawned exactly as e2e.test.ts does.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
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
    for (const args of [["quote", IMAGE, "--input", "[1]"], ["quote", IMAGE, "--input", "{"], ["frobnicate"], [], ["status"], ["jobs"], ["jobs", "get"], ["balance", "--nope"]]) {
      expect((await cli(args)).code, args.join(" ")).toBe(2);
    }
    const noKey = await cli(["balance"], { ASTORIE_API_KEY: "" });
    expect(noKey.code).toBe(2);
    expect(noKey.stderr).toContain("ASTORIE_API_KEY");
  });
});
