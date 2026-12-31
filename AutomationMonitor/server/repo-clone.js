import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

export const DEFAULT_CLONE_URL = "https://github.com/EpicGames/UnrealEngine.git";
export const DEFAULT_CLONE_BRANCH = "ue6-main";

// Direct single-branch UE clones created by the monitor. The clone job registers and
// activates the repo on success; syncClones keeps every such clone rebased onto its
// remote branch so the build always starts from current Epic source plus local patches.
export function createCloneManager({ appRoot, registry, activateRepo, isBusy, log,
  intervalMs = 5 * 60 * 1000, now = Date.now,
  spawnProcess = spawn,
  killTree = (pid) => execute("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }),
  runGit = (args, cwd) => execute("git", args, { cwd, windowsHide: true, timeout: 10 * 60 * 1000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" } })
}) {
  let active = null;
  let last = null;
  let activeChild = null;
  let cancelled = false;
  const attempts = new Map();
  const git = async (args, cwd) => (await runGit(args, cwd)).stdout.trim();

  async function startClone({ path: targetPath, url, branch, name } = {}) {
    if (active) return { ok: false, error: `클론이 이미 진행 중입니다 (PID ${active.pid}).` };
    const rawPath = String(targetPath || "").trim();
    if (!rawPath || !path.isAbsolute(rawPath)) return { ok: false, error: "클론 경로를 절대 경로로 입력하세요." };
    const resolved = path.resolve(rawPath);
    const cloneUrl = String(url || "").trim() || DEFAULT_CLONE_URL;
    const cloneBranch = String(branch || "").trim() || DEFAULT_CLONE_BRANCH;
    if (!/^(https:\/\/|git@)[\w.@:/~-]+$/.test(cloneUrl)) return { ok: false, error: "클론 URL은 https:// 또는 git@ 형식이어야 합니다." };
    if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(cloneBranch)) return { ok: false, error: "브랜치 이름이 올바르지 않습니다." };
    if (fssync.existsSync(path.join(resolved, ".git"))) {
      return { ok: false, error: "이미 git 저장소가 있는 경로입니다. 아래 저장소 추가로 등록하세요." };
    }
    if (fssync.existsSync(resolved)) {
      try {
        if ((await fs.readdir(resolved)).length) return { ok: false, error: "비어 있지 않은 경로입니다. 빈 폴더 또는 새 경로를 지정하세요." };
      } catch (error) {
        return { ok: false, error: `클론 경로 접근 실패: ${error.message}` };
      }
    }
    const preExisted = fssync.existsSync(resolved);
    try {
      await fs.mkdir(path.dirname(resolved), { recursive: true });
    } catch (error) {
      return { ok: false, error: `클론 경로 생성 실패: ${error.message}` };
    }

    const logPath = path.join(appRoot, `clone-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
    const args = ["-c", "http.version=HTTP/1.1", "clone", "--single-branch", "--branch", cloneBranch, "--no-tags", "--progress", cloneUrl, resolved];
    const child = spawnProcess("git", args, { windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" } });
    const startedAt = new Date().toISOString();
    activeChild = child;
    cancelled = false;
    active = { phase: "cloning", pid: child.pid, path: resolved, url: cloneUrl, branch: cloneBranch, startedAt, logPath, progress: null, preExisted };
    const appendLog = (data) => {
      const text = data.toString();
      const percent = /(\d+)%/.exec(text);
      if (percent && active) active.progress = Number(percent[1]);
      fs.appendFile(logPath, text, "utf8").catch(() => {});
    };
    child.stdout?.on("data", appendLog);
    let stderrTail = "";
    child.stderr?.on("data", (data) => {
      stderrTail = (stderrTail + data.toString()).slice(-4096);
      appendLog(data);
    });
    let spawnError = null;
    child.on("error", (error) => {
      if (error.code === "ENOENT") error.message = "git을 찾을 수 없습니다. Git 설치 후 다시 시도하세요.";
      spawnError = error;
      appendLog(error.message);
    });
    child.on("close", async (code) => {
      activeChild = null;
      if (cancelled) return;
      const ok = code === 0 && !spawnError;
      let failure = spawnError?.message || (ok ? null : `git clone code ${code}`);
      if (!ok && !spawnError) {
        if (/invalid username or token|authentication failed/i.test(stderrTail)) {
          failure += " — 인증이 거부되었습니다. Git 인증에서 계정과 토큰을 확인하고 다시 인증하세요.";
        } else if (/could not read (username|password)/i.test(stderrTail)) {
          failure += " — 인증 정보를 읽을 수 없습니다. Git 인증에서 해당 호스트에 로그인하세요.";
        }
      }
      if (ok) {
        const added = await registry.add(name, resolved, { url: cloneUrl, branch: cloneBranch });
        if (added.ok) {
          await registry.setActive(added.repo.id);
          await activateRepo(resolved);
          await log(`Repository cloned: ${added.repo.name} (${resolved}) — ${cloneUrl} [${cloneBranch}]`);
          last = { ok: true, path: resolved, at: new Date().toISOString() };
        } else {
          last = { ok: false, error: added.error, path: resolved, at: new Date().toISOString() };
        }
      } else {
        // A failed clone leaves a partial directory — remove it only when we created it.
        if (!preExisted) await fs.rm(resolved, { recursive: true, force: true }).catch(() => {});
        await log(`Repository clone failed: ${resolved} — ${failure}`);
        last = { ok: false, error: failure, path: resolved, at: new Date().toISOString() };
      }
      active = null;
    });
    await log(`Repository clone started: ${cloneUrl} [${cloneBranch}] -> ${resolved} (git PID ${child.pid})`).catch(() => {});
    return { ok: true, pid: child.pid, message: `클론 시작: ${cloneUrl} [${cloneBranch}] → ${resolved}` };
  }

  async function cancelClone() {
    if (!active) return { ok: false, error: "진행 중인 클론이 없습니다." };
    const target = active;
    cancelled = true;
    try { await killTree(target.pid); } catch {}
    if (!target.preExisted) await fs.rm(target.path, { recursive: true, force: true }).catch(() => {});
    await log(`Repository clone cancelled: ${target.path}`);
    last = { ok: false, error: "클론이 취소되었습니다.", path: target.path, at: new Date().toISOString() };
    active = null;
    activeChild = null;
    return { ok: true };
  }

  async function syncRepo(repo) {
    const branch = repo.clone.branch;
    const cwd = repo.path;
    const headBranch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd).catch(() => "");
    if (headBranch !== branch) {
      await log(`Rebase sync skipped for ${repo.name}: checked-out branch is '${headBranch || "detached"}', expected '${branch}'.`);
      return;
    }
    if (await git(["status", "--porcelain", "--untracked-files=no"], cwd)) {
      await log(`Rebase sync skipped for ${repo.name}: tracked local changes exist. Commit or stash them first.`);
      return;
    }
    for (const state of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
      const statePath = await git(["rev-parse", "--git-path", state], cwd);
      if (fssync.existsSync(path.resolve(cwd, statePath))) {
        await log(`Rebase sync skipped for ${repo.name}: unfinished Git operation (${state}).`);
        return;
      }
    }
    await git(["-c", "http.version=HTTP/1.1", "fetch", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], cwd);
    const local = await git(["rev-parse", "HEAD"], cwd);
    const remote = await git(["rev-parse", `refs/remotes/origin/${branch}`], cwd);
    if (local === remote) return;
    try {
      await git(["-c", "rebase.autoStash=false", "rebase", "--rebase-merges", `refs/remotes/origin/${branch}`], cwd);
      await log(`Rebase sync completed: ${repo.name} ${branch} -> ${remote.slice(0, 12)}`);
    } catch (error) {
      await git(["rebase", "--abort"], cwd).catch(() => {});
      await log(`Rebase sync failed for ${repo.name}: conflict — aborted, previous state kept. Resolve manually. ${error.message}`);
    }
  }

  async function syncClones() {
    if (active || await isBusy()) return;
    const { repos } = await registry.load();
    for (const repo of repos) {
      if (!repo.clone) continue;
      if (attempts.has(repo.path) && now() - attempts.get(repo.path) < intervalMs) continue;
      attempts.set(repo.path, now());
      try {
        await syncRepo(repo);
      } catch (error) {
        await log(`Rebase sync failed for ${repo.name}: ${error.stderr || error.message}`);
      }
    }
  }

  return { startClone, cancelClone, syncClones, getActive: () => active, getLast: () => last };
}
