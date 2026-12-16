import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: ["src/index.ts"],
    format: ["esm", "cjs"],
    // tsup 8 passes `baseUrl` to its declaration build, which TypeScript 6 rejects as deprecated.
    // Scoped to the dts step only; drop it when tsup stops injecting the option.
    dts: { compilerOptions: { ignoreDeprecations: "6.0" } },
    // tsup builds array entries with Promise.all, so neither may clean: `clean: true` here
    // could delete dist/cli.js mid-build. The `build` script empties dist first instead.
    clean: false,
    sourcemap: true,
    target: "node20",
  },
  {
    // The `astorie` bin, ESM only.
    entry: { cli: "src/cli.ts" },
    format: ["esm"],
    banner: { js: "#!/usr/bin/env node" },
    clean: false,
    sourcemap: true,
    target: "node20",
  },
]);
