import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveInstalledRoot } from "./installed-root.js";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "installed-root-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const mark = async (dir) => { await fs.mkdir(path.join(dir, "Engine", "Build"), { recursive: true }); await fs.writeFile(path.join(dir, "Engine", "Build", "InstalledBuild.txt"), "fixture"); };
  return { root, mark, resolve: (summaryOutput) => resolveInstalledRoot({ repoRoot: root, outputDirectory: root, summaryOutput }) };
}
test("deployment selects platform root and excludes previous flattened build", async (t) => {
  const f = await fixture(t);
  await f.mark(f.root);
  await f.mark(path.join(f.root, "Windows"));
  assert.equal(f.resolve(), path.join(f.root, "Windows"));
  assert.equal(f.resolve(path.join(f.root, "Windows")), path.join(f.root, "Windows"));
});
test("legacy Engine summary paths remain supported", async (t) => {
  const f = await fixture(t);
  await f.mark(f.root);
  assert.equal(f.resolve(path.join(f.root, "Engine")), f.root);
});
test("missing recorded output or incomplete Windows cannot select an older build", async (t) => {
  const f = await fixture(t);
  await f.mark(f.root);
  assert.equal(f.resolve(path.join(f.root, "missing")), null);
  await fs.mkdir(path.join(f.root, "Windows"));
  assert.equal(f.resolve(), null);
});
