import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fssync from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createCloneManager, DEFAULT_CLONE_URL, DEFAULT_CLONE_BRANCH } from "./repo-clone.js";
import { createRepoRegistry } from "./repos.js";

async function fixture(t, { cloneFails = false, busy = false, gitOverrides = {} } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ue-clone-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const appRoot = path.join(root, "tool");
  await fs.mkdir(appRoot);
  const registry = createRepoRegistry(path.join(appRoot, "repos.json"));
  const cloneTarget = path.join(root, "clones", "ue6-main");
  const activated = [];
  const logs = [];
  const calls = [];
  const gitCalls = [];
  const manager = createCloneManager({
    appRoot, registry,
    activateRepo: async (repoPath) => { activated.push(repoPath); },
    isBusy: async () => busy,
    log: async (message) => { logs.push(message); },
    intervalMs: 5 * 60 * 1000,
    killTree: async () => {},
    spawnProcess(command, args) {
      calls.push({ command, args });
      const child = new EventEmitter();
      child.pid = calls.length;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setTimeout(async () => {
        if (!cloneFails) {
          await fs.mkdir(path.join(cloneTarget, ".git"), { recursive: true });
          await fs.writeFile(path.join(cloneTarget, ".git", "HEAD"), "ref: refs/heads/ue6-main\n");
        } else {
          await fs.mkdir(cloneTarget, { recursive: true });
          await fs.writeFile(path.join(cloneTarget, "partial"), "x");
        }
        child.stderr.emit("data", Buffer.from("Receiving objects:  45% (1/2)\n"));
        if (typeof cloneFails === "string") {
          child.stderr.emit("data", Buffer.from(cloneFails.slice(0, 12)));
          child.stderr.emit("data", Buffer.from(cloneFails.slice(12)));
        }
        child.emit("close", cloneFails ? 128 : 0);
      }, 10);
      return child;
    },
    runGit: async (args, cwd) => {
      gitCalls.push({ args, cwd });
      const key = args.join(" ");
      const override = Object.entries(gitOverrides).find(([pattern]) => key.includes(pattern));
      if (override) {
        const value = override[1];
        if (value instanceof Error) throw value;
        return { stdout: value };
      }
      if (args[0] === "symbolic-ref") return { stdout: "ue6-main\n" };
      if (args[0] === "status") return { stdout: "" };
      if (args[0] === "rev-parse" && args[1] === "--git-path") return { stdout: path.join(cwd, ".git", args[2]) + "\n" };
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: "localcommit\n" };
      if (args[0] === "rev-parse") return { stdout: "remotecommit\n" };
      return { stdout: "" };
    }
  });
  const wait = async () => {
    for (let attempt = 0; attempt < 200 && manager.getActive(); attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(manager.getActive(), null);
  };
  const seedCloneRepo = async () => {
    await fs.mkdir(path.join(cloneTarget, ".git"), { recursive: true });
    const added = await registry.add("ue6-main", cloneTarget, { url: DEFAULT_CLONE_URL, branch: DEFAULT_CLONE_BRANCH });
    assert.equal(added.ok, true);
    return added.repo;
  };
  return { manager, registry, cloneTarget, activated, logs, calls, gitCalls, wait, seedCloneRepo, root };
}

test("clone uses single-branch ue6-main, registers, activates and records progress", async (t) => {
  const f = await fixture(t);
  const result = await f.manager.startClone({ path: f.cloneTarget });
  assert.equal(result.ok, true);
  assert.equal(f.manager.getActive().progress, null);
  await f.wait();
  const args = f.calls[0].args;
  assert.equal(f.calls[0].command, "git");
  assert.ok(args.includes("--single-branch"));
  assert.equal(args[args.indexOf("--branch") + 1], "ue6-main");
  assert.ok(args.includes("--no-tags"));
  assert.equal(args.at(-2), DEFAULT_CLONE_URL);
  assert.equal(args.at(-1), f.cloneTarget);
  const data = await f.registry.load();
  assert.equal(data.repos.length, 1);
  assert.deepEqual(data.repos[0].clone, { url: DEFAULT_CLONE_URL, branch: DEFAULT_CLONE_BRANCH });
  assert.equal(data.activeId, data.repos[0].id);
  assert.deepEqual(f.activated, [f.cloneTarget]);
  assert.equal(f.manager.getLast().ok, true);
});

test("relative clone path and existing repository are rejected before spawning", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.manager.startClone({ path: "relative\\path" })).ok, false);
  await fs.mkdir(path.join(f.cloneTarget, ".git"), { recursive: true });
  const existing = await f.manager.startClone({ path: f.cloneTarget });
  assert.equal(existing.ok, false);
  assert.match(existing.error, /이미 git 저장소/);
  assert.equal(f.calls.length, 0);
});

test("non-empty target directory is rejected", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.cloneTarget, { recursive: true });
  await fs.writeFile(path.join(f.cloneTarget, "file.txt"), "x");
  const result = await f.manager.startClone({ path: f.cloneTarget });
  assert.equal(result.ok, false);
  assert.match(result.error, /비어 있지 않은/);
  assert.equal(f.calls.length, 0);
});

for (const [message, hint] of [
  ["remote: Invalid username or token. sensitive", /인증이 거부/],
  ["fatal: could not read Username for sensitive", /인증 정보를 읽을 수 없습니다/],
]) {
  test(`clone explains authentication errors without echoing stderr (${hint})`, async (t) => {
    const f = await fixture(t, { cloneFails: message });
    await f.manager.startClone({ path: f.cloneTarget });
    await f.wait();
    assert.match(f.manager.getLast().error, hint);
    assert.doesNotMatch(f.manager.getLast().error, /sensitive/);
  });
}

test("failed clone removes the partial directory and records the error", async (t) => {
  const f = await fixture(t, { cloneFails: true });
  assert.equal((await f.manager.startClone({ path: f.cloneTarget })).ok, true);
  await f.wait();
  assert.equal(f.manager.getLast().ok, false);
  assert.match(f.manager.getLast().error, /git clone code 128/);
  assert.equal(fssync.existsSync(f.cloneTarget), false);
  assert.equal((await f.registry.load()).repos.length, 0);
  assert.equal(f.activated.length, 0);
});

test("cancel stops the clone, removes the partial directory and ignores the late close", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.manager.startClone({ path: f.cloneTarget })).ok, true);
  assert.equal((await f.manager.cancelClone()).ok, true);
  assert.equal(f.manager.getActive(), null);
  assert.match(f.manager.getLast().error, /취소/);
  assert.equal(fssync.existsSync(f.cloneTarget), false);
  assert.equal((await f.registry.load()).repos.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(f.manager.getLast().error, "클론이 취소되었습니다.");
  assert.equal((await f.manager.cancelClone()).ok, false);
});

test("sync rebases a clean clone onto the fetched remote branch", async (t) => {
  const f = await fixture(t);
  await f.seedCloneRepo();
  await f.manager.syncClones();
  const rebase = f.gitCalls.find((call) => call.args.includes("rebase") && !call.args.includes("--abort"));
  assert.ok(rebase);
  assert.equal(rebase.args.at(-1), "refs/remotes/origin/ue6-main");
  assert.ok(rebase.args.includes("--rebase-merges"));
  assert.ok(f.gitCalls.some((call) => call.args[0] === "fetch" || call.args.includes("fetch")));
  assert.ok(f.logs.some((message) => message.includes("Rebase sync completed")));
});

test("sync skips dirty working trees and unfinished git operations", async (t) => {
  const dirty = await fixture(t, { gitOverrides: { "status --porcelain": " M Engine/Source/file.cpp\n" } });
  await dirty.seedCloneRepo();
  await dirty.manager.syncClones();
  assert.equal(dirty.gitCalls.some((call) => call.args.includes("rebase")), false);
  assert.ok(dirty.logs.some((message) => message.includes("tracked local changes")));

  const midRebase = await fixture(t, {});
  const repo = await midRebase.seedCloneRepo();
  await fs.mkdir(path.join(repo.path, ".git", "rebase-merge"), { recursive: true });
  await midRebase.manager.syncClones();
  assert.equal(midRebase.gitCalls.some((call) => call.args.includes("rebase")), false);
  assert.ok(midRebase.logs.some((message) => message.includes("unfinished Git operation")));
});

test("rebase conflict aborts and keeps the previous state", async (t) => {
  const f = await fixture(t, { gitOverrides: { "rebase --rebase-merges": new Error("CONFLICT (content): Merge conflict") } });
  await f.seedCloneRepo();
  await f.manager.syncClones();
  assert.ok(f.gitCalls.some((call) => call.args.join(" ") === "rebase --abort"));
  assert.ok(f.logs.some((message) => message.includes("aborted, previous state kept")));
});

test("sync skips while busy and throttles repeat attempts", async (t) => {
  const busy = await fixture(t, { busy: true });
  await busy.seedCloneRepo();
  await busy.manager.syncClones();
  assert.equal(busy.gitCalls.length, 0);

  const f = await fixture(t);
  await f.seedCloneRepo();
  await f.manager.syncClones();
  const firstCount = f.gitCalls.length;
  assert.ok(firstCount > 0);
  await f.manager.syncClones();
  assert.equal(f.gitCalls.length, firstCount);
});

test("up-to-date clone does not rebase", async (t) => {
  const f = await fixture(t, { gitOverrides: { "rev-parse HEAD": "samecommit\n", "rev-parse refs/remotes/origin/ue6-main": "samecommit\n" } });
  await f.seedCloneRepo();
  await f.manager.syncClones();
  assert.equal(f.gitCalls.some((call) => call.args.includes("rebase")), false);
});
