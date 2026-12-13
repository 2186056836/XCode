// Run from the repo root: node packages/desktop/scripts/dsh-pet-tray-smoke.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import electron from "electron";
import { build } from "esbuild";

const root = await mkdtemp(join(tmpdir(), "dsh-tray-smoke-"));
const main = join(root, "dist", "main", "fixture.cjs");
try {
  await build({
    entryPoints: [join(import.meta.dirname, "fixtures/dsh-pet-tray.mjs")],
    outfile: main,
    platform: "node",
    format: "cjs",
    bundle: true,
    external: ["electron"],
    define: { "import.meta.dirname": "__dirname" },
  });
  await mkdir(join(root, "build"));
  await copyFile(
    resolve(import.meta.dirname, "../build/dsh-pet-logo.png"),
    join(root, "build/dsh-pet-logo.png"),
  );
  await writeFile(join(root, "dist/main/preload.cjs"), "");

  let failures = 0;
  for (const scenario of ["reload", "startup", "set-config"]) {
    const profile = join(root, scenario);
    await mkdir(profile);
    const env = {
      ...process.env,
      APPDATA: profile,
      LOCALAPPDATA: profile,
      XDG_CONFIG_HOME: profile,
      XDG_CACHE_HOME: profile,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_RENDERER_URL;
    try {
      const { stdout } = await promisify(execFile)(
        electron,
        [`--user-data-dir=${profile}`, main, scenario],
        { cwd: root, env, timeout: 20_000 },
      );
      assert.ok(stdout.includes(`PASS ${scenario}`), `missing success marker: ${stdout}`);
      console.log(`PASS ${scenario}`);
    } catch (error) {
      console.error(`FAIL ${scenario}`, error.stderr || error.message);
      failures++;
    }
  }
  if (failures) process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
