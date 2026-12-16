// Loads the shared fixtures (packages/sdk-fixtures) and the contract (docs/api-platform) and
// turns a case's scripted responses into a fetch implementation. packages/sdk-python reads the
// same files.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const readJson = (url: URL) => JSON.parse(readFileSync(fileURLToPath(url), "utf8"));
const read = (path: string) => readJson(new URL(`../../sdk-fixtures/${path}`, import.meta.url));
const readContract = (file: string) => readJson(new URL(`../../../docs/api-platform/${file}`, import.meta.url));

interface ContractExample {
  id: string;
  response: { status: number; headers?: Record<string, string>; example: { value: unknown } };
}

export const EXAMPLES = new Map<string, ContractExample>(
  (readContract("API_V0_1_EXAMPLES.json").cases as ContractExample[]).map((c) => [c.id, c]),
);
export const OPENAPI = readContract("API_V0_1_OPENAPI.json") as {
  components: { schemas: Record<string, { properties: Record<string, { enum?: string[] }> }> };
  paths: Record<string, Record<string, { responses?: Record<string, unknown> }>>;
};

export interface ResponseSpec {
  example?: string;
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  patch?: Record<string, unknown>;
  raw_body?: string;
  network_error?: boolean;
}

export interface Case {
  id: string;
  client?: { max_retries?: number };
  call: Record<string, unknown> & { op: string };
  responses: ResponseSpec[];
  repeat_last?: boolean;
  expect: Record<string, unknown> & {
    error?: Record<string, unknown> & { type: string; base_types?: string[] };
  };
}

export const CASES = read("cases.json").cases as Case[];

export interface Seen {
  method: string;
  host: string;
  rawPath: string;
  query: Record<string, string>;
  headers: Headers;
  body: string | undefined;
  bodyBytes: number;
}

function byteLength(body: RequestInit["body"]): number {
  if (body === undefined || body === null) return 0;
  if (typeof body === "string") return new TextEncoder().encode(body).byteLength;
  if (body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
  throw new Error("unexpected request body type");
}

export class Script {
  readonly seen: Seen[] = [];
  readonly sleepsMs: number[] = [];

  constructor(
    private readonly responses: ResponseSpec[],
    private readonly repeatLast: boolean,
  ) {}

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const index = this.seen.length;
    this.seen.push({
      method: init?.method ?? "GET",
      host: url.host,
      rawPath: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
      bodyBytes: byteLength(init?.body),
    });
    let spec = this.responses[index];
    if (!spec) {
      if (!this.repeatLast) throw new Error(`unexpected extra request #${index + 1}: ${init?.method} ${url.pathname}`);
      spec = this.responses[this.responses.length - 1]!;
    }
    return build(spec);
  };

  /** Records the requested delay but never waits more than 20 ms. */
  readonly sleep = async (ms: number): Promise<void> => {
    this.sleepsMs.push(Math.round(ms));
    await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20)));
  };
}

function build(spec: ResponseSpec): Response {
  if (spec.network_error) throw new TypeError("fetch failed");
  const headers = new Headers();
  let body = spec.body;
  let status = spec.status;
  if (spec.example) {
    const example = EXAMPLES.get(spec.example);
    if (!example) throw new Error(`unknown contract example ${spec.example}`);
    for (const [k, v] of Object.entries(example.response.headers ?? {})) headers.set(k, v);
    body = structuredClone(example.response.example.value);
    status ??= example.response.status;
  }
  if (spec.patch) Object.assign(body as Record<string, unknown>, spec.patch);
  for (const [k, v] of Object.entries(spec.headers ?? {})) headers.set(k, v);
  if (spec.raw_body !== undefined) return new Response(spec.raw_body, { status: status ?? 200, headers });
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify(body), { status: status ?? 200, headers });
}
