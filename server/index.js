#!/usr/bin/env node
// Compatibility entrypoint. The canonical browser launcher is `pnpm dev:web`.
// Agent requests and FS access are implemented by the actual FastAPI gateway.
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "..");
const python = path.join(repoRoot, ".venv", "bin", "python");
const useVenv = existsSync(python);
const command = useVenv ? python : "uv";
const args = useVenv
  ? ["-m", "zocai_gateway.scripts.launch_web"]
  : ["run", "--package", "zocai-gateway", "python", "-m", "zocai_gateway.scripts.launch_web"];
const child = spawn(command, [...args, ...process.argv.slice(2)], {
  cwd: repoRoot,
  env: { ...process.env, ZOC_STUDIO_WORKSPACE: process.env.ZOC_STUDIO_WORKSPACE || process.cwd() },
  stdio: "inherit",
});
child.on("error", (error) => {
  console.error(`Gateway could not start: ${error.message}. Run uv sync --all-extras.`);
  process.exitCode = 1;
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
