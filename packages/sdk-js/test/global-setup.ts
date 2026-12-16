import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export default function buildOnce(): void {
  const dist = (file: string) => fileURLToPath(new URL(`../dist/${file}`, import.meta.url));
  if (existsSync(dist("index.js")) && existsSync(dist("cli.js"))) return;
  execFileSync("pnpm", ["build"], { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "inherit" });
}
