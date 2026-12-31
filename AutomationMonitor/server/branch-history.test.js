import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { branchHistory, analyzeCommit } from "./branch-history.js";

test("history follows HEAD and analysis uses only a recent commit and the pinned model", async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "monitor-history-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Monitor", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { cwd, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "test-history");
  assert.deepEqual(await branchHistory(cwd), { branch: "test-history", commits: [] });
  git("commit", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  await writeFile(path.join(cwd, "example.txt"), "example content\n");
  git("add", "example.txt");
  git("commit", "-m", "변경", "-m", "first\nsecond");
  const { commits } = await branchHistory(cwd);
  assert.equal(commits.length, 2);
  assert.equal(commits[0].body, "first\nsecond");
  assert.equal(commits[1].hash, base);
  const hash = commits[0].hash;
  const result = await analyzeCommit(cwd, hash, "", cfg => ({
    async diagnose(prompt) {
      assert.equal(cfg.model, "gpt-6.3-astra");
      assert.ok(cfg.flags.includes("read-only"));
      assert.match(prompt, /\+example content/);
      return { ok: true, text: "분석 결과" };
    }
  }));
  assert.equal(result.text, "분석 결과");
  git("checkout", "-q", "--detach", base);
  assert.equal((await branchHistory(cwd)).branch, "Detached HEAD");
  await assert.rejects(analyzeCommit(cwd, hash), /100개/);
  await assert.rejects(analyzeCommit(cwd, "--all"), /해시/);
});
