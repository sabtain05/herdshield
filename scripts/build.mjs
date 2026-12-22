import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const currentDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(currentDir, "..");
const tscBin = resolve(rootDir, "node_modules", "typescript", "bin", "tsc");
const checkOnly = process.argv.includes("--check");

function runTsc(args) {
  execFileSync(process.execPath, [tscBin, ...args], {
    cwd: rootDir,
    stdio: "inherit"
  });
}

if (checkOnly) {
  runTsc(["-p", "tsconfig.esm.json", "--noEmit"]);
  process.exit(0);
}

rmSync(resolve(rootDir, "dist"), { recursive: true, force: true });

runTsc(["-p", "tsconfig.esm.json"]);
runTsc(["-p", "tsconfig.cjs.json"]);

mkdirSync(resolve(rootDir, "dist", "cjs"), { recursive: true });
writeFileSync(
  resolve(rootDir, "dist", "cjs", "package.json"),
  JSON.stringify({ type: "commonjs" }, null, 2) + "\n",
  "utf8"
);
