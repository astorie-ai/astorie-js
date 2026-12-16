import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/real-api-smoke.mjs", import.meta.url));
const MOCK = fileURLToPath(new URL("../../api-mock/src/server.mjs", import.meta.url));
const PORT = String(20_000 + Math.floor(Math.random() * 20_000));

let mock: ChildProcess | undefined;

beforeAll(async () => {
  mock = spawn(process.execPath, [MOCK], {
    env: { ...process.env, PORT, MOCK_STEP_MS: "20", MOCK_BALANCE: "100.000000", MOCK_PER_REQUEST_SPEND_LIMIT: "none" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve) => createInterface({ input: mock!.stdout! }).on("line", (line) => line.includes("listening") && resolve(line)));
});

afterAll(() => {
  mock?.kill();
});

function smoke(): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, "--yes"],
      {
        cwd: ROOT,
        env: {
          PATH: process.env.PATH ?? "",
          ASTORIE_BASE_URL: `http://127.0.0.1:${PORT}`,
          ASTORIE_API_KEY: "sk_test_mock",
          ASTORIE_SMOKE_IMAGE_MODEL: "demo/image-v1",
          ASTORIE_SMOKE_IMAGE_INPUT: JSON.stringify({ prompt: "A red chair", size: "1024x1024" }),
          ASTORIE_SMOKE_VIDEO_MODEL: "demo/video-v1",
          ASTORIE_SMOKE_VIDEO_INPUT: JSON.stringify({ prompt: "Waves at night", duration_seconds: 5, aspect_ratio: "16:9" }),
          ASTORIE_SMOKE_MAX_CHARGE: "1.000000",
        },
      },
      (_error, stdout) => resolve(stdout),
    );
  });
}

describe("real-api-smoke.mjs", { timeout: 120_000 }, () => {
  it("allocates one probe file per account across runs", async () => {
    const lines = [await smoke(), await smoke()].map((out) => out.split("\n").find((line) => line.includes("file allocation")) ?? "");
    const [first, second] = lines.map((line) => /PASS .* (file_[\w-]+)/.exec(line)?.[1]);
    expect(first, lines[0]).toBeDefined();
    expect(second).toBe(first);
    expect(lines[1]).toContain("(replayed)");
  });
});
