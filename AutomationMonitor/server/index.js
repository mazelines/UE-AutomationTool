import { getRecipient, setRecipient, notifyDrive } from "./deploy-mail.js";
import { openQwen } from "./ai/qwen-terminal.js";
import { analyzeCommit, branchHistory } from "./branch-history.js";
import http from "node:http";
import { createPiManager } from "./ai/pi.js";
import { mergeProviderConfig } from "./ai/config.js";
import { createArtifactNotesManager } from "./artifact-notes.js";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import fssync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPipelineStatus } from "./pipeline.js";
import { computeAlerts } from "./alerts.js";
import { createStore } from "./store.js";
import { createDeployManager } from "./deploy.js";
import { createWorkspace, DEFAULT_RUN_OPTIONS, DEFAULT_BUILD_CONFIG, DEFAULT_AI_PROVIDERS, DEFAULT_AI_CONFIG } from "./workspace.js";
import { createRepoRegistry } from "./repos.js";
import { createCloneManager } from "./repo-clone.js";
import { createGitAuth } from "./git-auth.js";
import { createGitOAuth } from "./git-oauth.js";
import { diagnoseRun } from "./ai/index.js";
import { ensureDebuggingTools } from "./debugging-tools.js";
import { ensureSevenZip } from "./seven-zip.js";
import { ensureRclone } from "./rclone.js";
import { requireAdministrator } from "./administrator.js";
import { createUpstreamFetcher } from "./upstream-fetch.js";

// Guard every entry point, including direct node/npm and scheduled launches.
try { await requireAdministrator(); }
catch (error) { console.error(`[admin] ${error.message}`); process.exit(1); }

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const toolRoot = path.resolve(appRoot, "..");
// SyncAndBuildInstalled.ps1 and its InstallBuild bat hooks ship with the tool itself,
// not with whichever UE clone is selected as the build target.
const automationRoot = path.join(toolRoot, "Automation");
const distRoot = path.join(appRoot, "dist");
const taskName = "UE6 Nightly Upstream Sync And Installed Build";
const port = Number(process.env.UE6_MONITOR_PORT || 4174);
const host = process.env.UE6_MONITOR_HOST || "0.0.0.0";
const isDev = process.argv.includes("--dev");

// The target UE clone is chosen at runtime from the registry below (repos.json) —
// the monitor used to live inside that clone; now it runs from its own directory.
const repoRegistry = createRepoRegistry(path.join(appRoot, "repos.json"));
let repoRoot = null;
let logRoot = null;
let monitorLogRoot = null;
let installConfigPath = null;
let workspace = null;
let stateStore = null;
let deployManager = null;

let activeRun = null;
// Timestamp of the last user-requested Stop Run. Lets pipeline status flip the
// interrupted run to "aborted" immediately instead of waiting out the 3-minute
// "log recently touched" grace window. Cleared when a new run starts.
let lastStopRequestAt = null;
// Cache for the latest pipeline status so AI auto-diagnosis can react to failures.
let lastPipelineStatus = { pipeline: null, runs: [] };
let analyzingCommit = false;

const piManager = createPiManager({
  getContext: async (logName) => {
    if (!repoRoot) return null;
    await getStatus();
    const run = logName ? lastPipelineStatus.runs.find((item) => item.logName === logName) : lastPipelineStatus.runs[0];
    if (logName && !run) throw new Error("선택한 실행 기록을 찾을 수 없습니다.");
    const config = await getAiConfig();
    const evidence = run ? JSON.stringify({ run, diagnosis: config.diagnostics?.[run.logName],
      wrapperLog: await tailFile(run.logName, 180), buildLog: run.buildLogName ? await tailFile(run.buildLogName, 180) : "" }) : "실행 기록 없음";
    return { repoRoot, config, logName: run?.logName || null, evidence: evidence.slice(-60000) };
  },
  isBusy: async () => Boolean(activeRun || releaseNotesManager.isActive() || deployManager?.getActive() || upstreamFetcher.isActive() || (await getTaskSummary()).state === "Running")
});

const releaseNotesManager = createArtifactNotesManager({
  getContext: async () => repoRoot ? { repoRoot, artifacts: await deployManager.listArtifacts() } : null,
  isBusy: async () => Boolean(activeRun || piManager.isActive() || deployManager?.getActive() || upstreamFetcher.isActive() || (await getTaskSummary()).state === "Running")
});

const pkg = JSON.parse(fssync.readFileSync(path.join(appRoot, "package.json"), "utf8"));
const machineInfo = {
  host: os.hostname(),
  user: `${os.hostname()}\\${os.userInfo().username}`,
  os: Number(os.release().split(".")[2]) >= 22000 ? "Win 11" : `Windows ${os.release()}`,
  monitorVersion: pkg.version
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(body);
}

async function appendMonitorLog(message) {
  if (!monitorLogRoot) return;
  await fs.mkdir(monitorLogRoot, { recursive: true });
  const line = `[${new Date().toISOString()}] ${message}\n`;
  await fs.appendFile(path.join(monitorLogRoot, "monitor.log"), line, "utf8");
}

function sendText(res, status, text) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Resolve Windows PowerShell by absolute path: the server inherits whatever PATH its
// launcher had, and a stripped PATH (missing System32\WindowsPowerShell\v1.0) silently
// breaks every PowerShell-dependent feature (task status, Stop Run, disk info, ...).
const powershellExe = (() => {
  const full = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return fssync.existsSync(full) ? full : "powershell.exe";
})();
// Same PATH-robustness reasoning as powershellExe — taskkill lives in System32.
const taskkillExe = (() => {
  const full = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
  return fssync.existsSync(full) ? full : "taskkill";
})();

function runPowerShell(args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(powershellExe, ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], {
      cwd: repoRoot || toolRoot,
      windowsHide: true,
      ...options
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (data) => { stdout += data.toString(); });
    child.stderr?.on("data", (data) => { stderr += data.toString(); });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.on("error", (error) => resolve({ code: -1, stdout, stderr: String(error) }));
  });
}

function boolArg(enabled, name) {
  return enabled ? [name] : [];
}

// git.exe direct spawn — a powershell.exe wrapper per git call costs seconds when UBA saturates the CPU.
// No cwd fallback here (unlike runPowerShell): running git with no active repo must return
// nothing rather than silently report the tool's own repo state.
function runGit(args) {
  if (!repoRoot) return Promise.resolve("");
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd: repoRoot, windowsHide: true });
    let stdout = "";
    child.stdout?.on("data", (data) => { stdout += data.toString(); });
    child.on("close", () => resolve(stdout));
    child.on("error", () => resolve(""));
  });
}

// Like runGit but surfaces exit code + stderr — used by write operations (remote add, fetch) that must report failure.
function runGitChecked(args) {
  if (!repoRoot) return Promise.resolve({ code: -1, stdout: "", stderr: "저장소가 선택되지 않았습니다." });
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd: repoRoot, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (data) => { stdout += data.toString(); });
    child.stderr?.on("data", (data) => { stderr += data.toString(); });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.on("error", (error) => resolve({ code: -1, stdout, stderr: String(error) }));
  });
}

// "Add & Fetch Upstream" — register/update the upstream remote and fetch its branch on demand,
// so the branch picker and ahead count populate without waiting for a full build run.
async function registerUpstream(input = {}) {
  if (!repoRoot) return { ok: false, error: "저장소를 먼저 선택하세요." };
  const cfg = (await workspace.load()).build || {};
  const remote = (input.remote || cfg.Run?.UpstreamRemote || "upstream").trim();
  const url = (input.url || cfg.Run?.UpstreamUrl || "https://github.com/EpicGames/UnrealEngine.git").trim();
  const branch = (input.branch || cfg.Run?.UpstreamBranch || "ue6-main").trim();
  if (!remote || !url) return { ok: false, error: "Upstream remote 이름과 URL이 필요합니다." };

  const remotes = (await runGitChecked(["remote"])).stdout.split(/\r?\n/).map((s) => s.trim());
  const exists = remotes.includes(remote);
  const setRemote = exists
    ? await runGitChecked(["remote", "set-url", remote, url])
    : await runGitChecked(["remote", "add", remote, url]);
  if (setRemote.code !== 0) {
    return { ok: false, error: `git remote ${exists ? "set-url" : "add"} 실패: ${setRemote.stderr.trim()}` };
  }

  // Fetch only the configured branch — a full remote fetch on Epic's repo would pull tens of GB.
  // -c http.version=HTTP/1.1: git's HTTP/2 multiplexing corrupts large packfiles on Windows
  // ("inflate: data stream error"); force HTTP/1.1 so the fetch survives regardless of repo config.
  const fetched = await runGitChecked(["-c", "http.version=HTTP/1.1", "fetch", "--prune", remote, branch]);
  if (fetched.code !== 0) {
    return { ok: false, error: `git fetch ${remote} ${branch} 실패: ${fetched.stderr.trim()}` };
  }

  // Enumerate the remote's heads (refs only, no object download) to fill the branch picker.
  const ls = await runGitChecked(["ls-remote", "--heads", remote]);
  const branches = ls.code === 0
    ? ls.stdout.split(/\r?\n/).map((line) => line.split("\t")[1]).filter(Boolean)
        .map((ref) => ref.replace(/^refs\/heads\//, "")).sort()
    : [];

  ttlCache.delete("gitSummary");
  ttlCache.delete("branches");
  await appendMonitorLog(`Upstream registered: ${remote} -> ${url} (fetched ${branch})`);
  return { ok: true, remote, url, branch, branches, message: `Upstream '${remote}' 등록 및 ${branch} fetch 완료 (${branches.length} branches)` };
}

// Build settings now live in workspace.json (migrated from install_build_config.ini).
async function getInstallConfig() {
  if (!workspace) return {};
  const build = (await workspace.load()).build || {};
  // Safety net in case load() normalization was bypassed — seed empty user-facing fields.
  for (const [section, keys] of Object.entries(DEFAULT_BUILD_CONFIG)) {
    build[section] = { ...build[section] };
    for (const [key, value] of Object.entries(keys)) {
      if (build[section][key] === undefined || build[section][key] === "") build[section][key] = value;
    }
  }
  return build;
}

async function updateInstallConfig(patch) {
  if (!workspace) return {};
  const ws = await workspace.load();
  ws.build = ws.build || {};
  for (const [section, keys] of Object.entries(patch || {})) {
    ws.build[section] = { ...ws.build[section], ...keys };
  }
  await workspace.save();
  return ws.build;
}

async function resolveBranch(input = {}) {
  // Branch used to come from install_build_config.ini; that migrated to workspace.json. Resolve it
  // here so the ps1 never falls back to its stale hardcoded default (which no longer exists on origin).
  if (input.branch) return input.branch;
  const config = await getInstallConfig();
  if (config.Run?.Branch) return config.Run.Branch;
  return (await runGit(["rev-parse", "--abbrev-ref", "HEAD"])).trim(); // the checked-out branch always exists locally
}

async function buildAutomationArgs(input = {}) {
  const branch = await resolveBranch(input);
  const args = ["-File", path.join(automationRoot, "SyncAndBuildInstalled.ps1"), "-RepoRoot", repoRoot];
  if (branch) args.push("-Branch", branch);
  if (input.builtDirectory) args.push("-BuiltDirectory", input.builtDirectory);
  args.push(...boolArg(input.skipSetup, "-SkipSetup"));
  args.push(...boolArg(input.skipGenerateProjectFiles, "-SkipGenerateProjectFiles"));
  args.push(...boolArg(input.noClean, "-NoClean"));
  args.push(...boolArg(input.skipUpstreamSync, "-SkipUpstreamSync"));
  args.push(...boolArg(input.skipPushOrigin, "-SkipPushOrigin"));
  args.push(...boolArg(input.directEpic, "-DirectEpic"));
  args.push(...boolArg(input.allowMergeCommit, "-AllowMergeCommit"));
  if (input.noDdc) args.push("-NoDDC");
  return args;
}

function getBranches() {
  if (!repoRoot) return Promise.resolve([]);
  return cached("branches", 30000, getBranchesUncached);
}

async function getBranchesUncached() {
  const [refsOut, remotesOut] = await Promise.all([
    runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"]),
    runGit(["remote"])
  ]);
  const remoteNames = new Set(remotesOut.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
  const seen = new Map();

  for (const line of refsOut.split(/\r?\n/)) {
    const raw = line.trim().replace(/^'|'$/g, "");
    if (!raw || raw.endsWith("/HEAD") || remoteNames.has(raw)) continue;

    const slashIndex = raw.indexOf("/");
    const possibleRemote = slashIndex >= 0 ? raw.slice(0, slashIndex) : "";
    const isRemote = remoteNames.has(possibleRemote);
    const remote = isRemote ? possibleRemote : "local";
    const name = isRemote ? raw.slice(slashIndex + 1) : raw;
    if (!name) continue;

    const existing = seen.get(name) || { name, remotes: [], hasLocal: false };
    if (isRemote) existing.remotes.push(remote);
    else existing.hasLocal = true;
    seen.set(name, existing);
  }

  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}
// Small TTL cache to keep the 5s status poll from respawning PowerShell for slow-changing data.
const ttlCache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = ttlCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  ttlCache.set(key, { at: Date.now(), value });
  return value;
}

function getGitSummary() {
  if (!repoRoot) return Promise.resolve(null);
  return cached("gitSummary", 10000, async () => {
    // Upstream remote/branch are configurable (workspace.json build.Run.*); fall back to the fork's origin.
    const cfg = (await workspace.load()).build || {};
    const upstreamRemote = cfg.Run?.UpstreamRemote || "upstream";
    const upstreamBranch = cfg.Run?.UpstreamBranch || "ue6-main";
    const upstreamSyncDisabled = String(cfg.Run?.SkipUpstreamSync || "").toLowerCase() === "true";
    const upstreamRef = `${upstreamRemote}/${upstreamBranch}`;
    const [branch, head, remotes, ahead] = await Promise.all([
      runGit(["branch", "--show-current"]),
      runGit(["log", "-1", "--pretty=format:%h %cs %s"]),
      runGit(["remote", "-v"]),
      // rev-list returns "" when the upstream ref is absent (skip-sync branches, unfetched upstream) → null below.
      upstreamSyncDisabled ? Promise.resolve("") : runGit(["rev-list", "--count", `HEAD..${upstreamRef}`])
    ]);
    const aheadCount = Number(ahead.trim());
    return {
      branch: branch.trim(),
      head: head.trim(),
      remotes: remotes.trim().split(/\r?\n/).filter(Boolean),
      upstreamRef,
      upstreamSyncDisabled,
      upstreamAhead: Number.isFinite(aheadCount) && ahead.trim() !== "" ? aheadCount : null
    };
  });
}

function getDisk() {
  if (!repoRoot) return Promise.resolve({ drive: null, freeBytes: null, totalBytes: null });
  return cached("disk", 60000, async () => {
    const drive = repoRoot.slice(0, 2);
    const result = await runPowerShell(["-Command",
      `Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${drive}'" | Select-Object FreeSpace,Size | ConvertTo-Json -Compress`]);
    try {
      const parsed = JSON.parse(result.stdout);
      return { drive, freeBytes: Number(parsed.FreeSpace), totalBytes: Number(parsed.Size) };
    } catch {
      return { drive, freeBytes: null, totalBytes: null };
    }
  });
}

// Output directory size is expensive to walk (200+ GB), so refresh it in the background.
let outputSize = { bytes: null, updatedAt: null };
async function refreshOutputSize() {
  if (!repoRoot) return;
  try {
    const artifact = (await deployManager?.listArtifacts())?.find((item) => item.current);
    if (!artifact?.path) { outputSize = { bytes: null, updatedAt: null }; return; }
    const dir = artifact.path;
    const escaped = dir.replaceAll("'", "''");
    const result = await runPowerShell(["-Command",
      `if (Test-Path -LiteralPath '${escaped}') { (Get-ChildItem -LiteralPath '${escaped}' -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum } else { 0 }`]);
    const bytes = Number(result.stdout.trim());
    if (Number.isFinite(bytes)) outputSize = { bytes, updatedAt: new Date().toISOString() };
  } catch {}
}
setInterval(refreshOutputSize, 30 * 60 * 1000);

// Auto-deploy watcher — a new successful build_summary appears once per finished build,
// regardless of whether the run came from the monitor or the scheduled task.
setInterval(() => { if (piManager.isActive() || releaseNotesManager.isActive()) return; deployManager?.checkAutoDeploy().catch(() => {}); }, 60 * 1000);

const gitAuth = createGitAuth();

const gitOAuthConfigPath = path.join(appRoot, "git-oauth.json");
const gitOAuth = createGitOAuth({
  port,
  loadConfig: async () => { try { return JSON.parse(await fs.readFile(gitOAuthConfigPath, "utf8")); } catch { return {}; } },
  saveConfig: async (config) => { await fs.writeFile(gitOAuthConfigPath, JSON.stringify(config, null, 2), "utf8"); },
  storeCredential: (input) => gitAuth.store(input),
  log: appendMonitorLog
});

const upstreamFetcher = createUpstreamFetcher({
  getContext: async () => {
    const root = repoRoot;
    const currentWorkspace = workspace;
    if (!root || !currentWorkspace) return null;
    const cfg = (await currentWorkspace.load()).build?.Run || {};
    return { root, remote: cfg.UpstreamRemote || "upstream", branch: cfg.UpstreamBranch || "ue6-main",
      disabled: String(cfg.SkipUpstreamSync).toLowerCase() === "true" };
  },
  isBusy: async () => Boolean(activeRun || piManager.isActive() || releaseNotesManager.isActive() || (await getTaskSummary()).state === "Running"),
  onUpdated: async ({ root }) => { if (repoRoot === root) ttlCache.delete("gitSummary"); },
  log: appendMonitorLog
});
setInterval(() => upstreamFetcher.check().catch((error) => console.error(error)), 60 * 1000);

// Direct UE clones (single-branch ue6-main) stay rebased onto their remote between builds.
const cloneManager = createCloneManager({
  appRoot,
  registry: repoRegistry,
  activateRepo,
  isBusy: async () => Boolean(activeRun || piManager.isActive() || releaseNotesManager.isActive() || deployManager?.getActive() || (await getTaskSummary()).state === "Running"),
  log: appendMonitorLog
});
setInterval(() => cloneManager.syncClones().catch((error) => console.error(error)), 60 * 1000);

// Point every repo-scoped path/store at the selected UE clone. monitor-state.json and
// workspace.json now live under that clone's own LocalBuilds/AutomationMonitor/ — each
// registered repo keeps its own build config, run options, deploy targets and alert state.
async function activateRepo(targetPath) {
  await piManager.reset();
  repoRoot = targetPath;
  logRoot = path.join(repoRoot, "LocalBuilds", "AutomationLogs");
  monitorLogRoot = path.join(repoRoot, "LocalBuilds", "AutomationMonitor");
  installConfigPath = path.join(repoRoot, "install_build_config.ini");
  stateStore = createStore(path.join(monitorLogRoot, "monitor-state.json"), { acked: {}, deployHistory: [] });
  workspace = createWorkspace({
    filePath: path.join(monitorLogRoot, "workspace.json"),
    iniPath: installConfigPath,
    statePath: path.join(monitorLogRoot, "monitor-state.json"),
    hostname: machineInfo.host
  });
  deployManager = createDeployManager({
    notify: notifyDrive,
    repoRoot,
    monitorLogRoot,
    store: stateStore,
    getTargets: async () => (await workspace.load()).deploy?.targets || [],
    getAutoDeploy: async () => (await workspace.load()).deploy?.auto,
    getFormat: async () => (await workspace.load()).deploy?.format || "7z",
    getInstallConfig,
    appendMonitorLog,
    machineUser: machineInfo.user,
    getOutputBytes: () => outputSize.bytes
  });
  ttlCache.clear();
  outputSize = { bytes: null, updatedAt: null };
  refreshOutputSize();
  upstreamFetcher.check().catch((error) => console.error(error));
}

function deactivateRepo() {
  void piManager.reset();
  repoRoot = null;
  logRoot = null;
  monitorLogRoot = null;
  installConfigPath = null;
  workspace = null;
  stateStore = null;
  deployManager = null;
  ttlCache.clear();
  outputSize = { bytes: null, updatedAt: null };
}

function getTaskSummary() {
  return cached("taskSummary", 5000, getTaskSummaryUncached);
}

async function getTaskSummaryUncached() {
  const script = `$name = '${taskName.replaceAll("'", "''")}'; ` +
    `$task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue; ` +
    `if ($null -eq $task) { @{ exists = $false } | ConvertTo-Json -Compress; exit 0 }; ` +
    `$info = Get-ScheduledTaskInfo -TaskName $name; ` +
    `$last = if ($info.LastTaskResult -eq 267011 -or $info.LastRunTime.Year -lt 2000) { $null } else { $info.LastRunTime.ToString('o') }; ` +
    `$next = if ($info.NextRunTime.Year -lt 2000) { $null } else { $info.NextRunTime.ToString('o') }; ` +
    `$schedule = if ($task.Triggers.Count -gt 0) { ([datetime]$task.Triggers[0].StartBoundary).ToString('HH:mm') } else { $null }; ` +
    `@{ exists = $true; name = $name; schedule = $schedule; state = $task.State.ToString(); lastRunTime = $last; nextRunTime = $next; lastTaskResult = $info.LastTaskResult } | ConvertTo-Json -Compress`;
  const result = await runPowerShell(["-Command", script]);
  try {
    return JSON.parse(result.stdout || "{}");
  } catch {
    return { exists: false, error: result.stderr || result.stdout };
  }
}

async function listLogs() {
  try {
    const entries = await fs.readdir(logRoot, { withFileTypes: true });
    const logs = await Promise.all(entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".log"))
      .map(async (entry) => {
        const fullPath = path.join(logRoot, entry.name);
        const stat = await fs.stat(fullPath);
        return { name: entry.name, size: stat.size, modifiedAt: stat.mtime.toISOString() };
      }));
    try {
      const stat = await fs.stat(path.join(monitorLogRoot, "monitor.log"));
      logs.push({ name: "monitor.log", size: stat.size, modifiedAt: stat.mtime.toISOString() });
    } catch {}
    return logs.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  } catch {
    return [];
  }
}

// monitor.log lives under monitorLogRoot; every other served log is in logRoot.
function logFileRoot(name) {
  return name === "monitor.log" ? monitorLogRoot : logRoot;
}

// ponytail: read backward from the end in 64KB chunks — build logs grow to hundreds of MB and the UI polls every 5s, so a full readFile per poll is not acceptable.
async function tailFile(fileName, lineCount = 250) {
  if (!fileName) return "";
  const safeName = path.basename(fileName);
  const fullPath = path.join(logFileRoot(safeName), safeName);
  const handle = await fs.open(fullPath, "r");
  try {
    const { size } = await handle.stat();
    const chunkSize = 64 * 1024;
    const chunks = [];
    let pos = size;
    let newlines = 0;
    while (pos > 0 && newlines <= lineCount) {
      const readSize = Math.min(chunkSize, pos);
      pos -= readSize;
      const buffer = Buffer.alloc(readSize);
      await handle.read(buffer, 0, readSize, pos);
      chunks.unshift(buffer);
      for (const byte of buffer) if (byte === 10) newlines += 1;
    }
    const lines = Buffer.concat(chunks).toString("utf8").split(/\r?\n/);
    if (pos > 0) lines.shift();
    return lines.slice(-lineCount).join("\n");
  } finally {
    await handle.close();
  }
}

async function getMonitorLog() {
  try {
    const text = await fs.readFile(path.join(monitorLogRoot, "monitor.log"), "utf8");
    return text.split(/\r?\n/).slice(-120).join("\n");
  } catch {
    return "";
  }
}

// Server-side directory browser for the deploy-path picker. Lists fixed drives
// when no path is given, otherwise the immediate subdirectories of `input`.
async function browseDirs(input) {
  if (!input) {
    const result = await runPowerShell(["-Command",
      "Get-PSDrive -PSProvider FileSystem | Select-Object -ExpandProperty Root | ConvertTo-Json -Compress"]);
    try {
      const roots = JSON.parse(result.stdout || "[]");
      const list = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
      return { current: "", parent: null, entries: list.map((root) => ({ name: root, path: root })) };
    } catch {
      return { current: "", parent: null, entries: [] };
    }
  }
  // Normalize a bare drive letter ("D:") to its root ("D:\") before resolve.
  let dir = path.resolve(/^[A-Za-z]:$/.test(input) ? `${input}\\` : input);
  // Clone targets often do not exist yet — fall back to the nearest existing ancestor
  // instead of showing a misleading "access denied" for a plain ENOENT.
  let probe = dir;
  while (!fssync.existsSync(probe)) {
    const up = path.dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  dir = probe;
  try {
    const entries = (await fs.readdir(dir, { withFileTypes: true }))
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => ({ name: dirent.name, path: path.join(dir, dirent.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const parent = path.dirname(dir);
    return { current: dir, parent: parent && parent !== dir ? parent : null, entries };
  } catch (error) {
    return { current: dir, parent: null, entries: [], error: error.message };
  }
}

async function getAiConfig() {
  if (!workspace) return { ...DEFAULT_AI_CONFIG, providers: DEFAULT_AI_PROVIDERS };
  const ws = await workspace.load();
  return ws.ai || { ...DEFAULT_AI_CONFIG, providers: DEFAULT_AI_PROVIDERS };
}

function sanitizeAiConfig(ai) {
  const out = { ...ai, providers: {} };
  for (const id of Object.keys(DEFAULT_AI_PROVIDERS)) {
    const p = ai.providers?.[id] || DEFAULT_AI_PROVIDERS[id];
    out.providers[id] = {
      id: p.id,
      name: p.name,
      kind: p.kind,
      enabled: id === "codex" ? true : Boolean(p.enabled),
      baseUrl: p.baseUrl || "",
      model: p.model || "",
      modelHint: p.modelHint || "",
      cliPath: p.cliPath || "",
      flags: p.flags || [],
      // Never expose the API key back to the browser.
      apiKey: p.apiKey ? "[REDACTED]" : ""
    };
  }
  return out;
}

let autoDiagnoseInProgress = new Set();

async function maybeAutoDiagnose(pipelineStatus) {
  if (!workspace || !logRoot) return;
  try {
    const aiConfig = await getAiConfig();
    if (!aiConfig.autoDiagnose) return;

    const failedRuns = (pipelineStatus.runs || []).filter((run) =>
      run.result === "failed" && !aiConfig.diagnostics?.[run.logName]
    );
    if (!failedRuns.length) return;

    for (const run of failedRuns) {
      if (autoDiagnoseInProgress.has(run.logName)) continue;
      autoDiagnoseInProgress.add(run.logName);
      try {
        await performDiagnosis(run.logName, aiConfig);
      } catch (error) {
        await appendMonitorLog(`Auto-diagnosis failed for ${run.logName}: ${error.message || error}`);
      } finally {
        autoDiagnoseInProgress.delete(run.logName);
      }
    }
  } catch (error) {
    await appendMonitorLog(`AI auto-diagnosis check error: ${error.message || error}`);
  }
}

async function performDiagnosis(logName, aiConfig) {
  const run = (lastPipelineStatus.runs || []).find((r) => r.logName === logName);
  if (!run) return { ok: false, error: "Run not found" };

  const ws = await workspace.load();
  const cfg = aiConfig || ws.ai || { ...DEFAULT_AI_CONFIG, providers: DEFAULT_AI_PROVIDERS };
  const git = await getGitSummary();
  const repoInfo = {
    branch: git?.branch,
    head: git?.head,
    upstreamRef: git?.upstreamRef
  };

  const result = await diagnoseRun({ logRoot, run, repoInfo, aiConfig: cfg, tailFile });

  // Save the diagnosis keyed by wrapper log name.
  ws.ai = ws.ai || { ...DEFAULT_AI_CONFIG, providers: structuredClone(DEFAULT_AI_PROVIDERS) };
  ws.ai.diagnostics = ws.ai.diagnostics || {};
  ws.ai.diagnostics[run.logName] = { ...result, ...result.diagnosis };
  await workspace.save();

  await appendMonitorLog(
    result.ok
      ? `AI diagnosis completed for ${run.logName} using ${result.providerName || result.providerId}`
      : `AI diagnosis failed for ${run.logName}: ${result.error}`
  );
  return result;
}

// Resolve the effective provider config: stored values with the current form state
// (`overrides`) layered on top, so unsaved edits work for tests and model listings.
// A "[REDACTED]" apiKey from the browser means "keep the stored key".
async function resolveAiProviderConfig(providerId, overrides) {
  const aiConfig = await getAiConfig();
  const saved = aiConfig.providers?.[providerId];
  if (!saved) return null;
  const cfg = { ...saved };
  if (overrides && typeof overrides === "object") {
    if (typeof overrides.baseUrl === "string") cfg.baseUrl = overrides.baseUrl;
    if (typeof overrides.model === "string") cfg.model = overrides.model;
    if (typeof overrides.cliPath === "string") cfg.cliPath = overrides.cliPath;
    if (typeof overrides.apiKey === "string" && overrides.apiKey !== "[REDACTED]") cfg.apiKey = overrides.apiKey;
  }
  return cfg;
}

// Fetch the provider's model list so the UI can offer a dropdown. Returns an empty
// list (never throws) when the provider is not OpenAI-compatible or /models fails.
async function listAiProviderModels(providerId, overrides) {
  const cfg = await resolveAiProviderConfig(providerId, overrides);
  if (!cfg) return { ok: false, error: `Provider ${providerId} not found` };
  if (cfg.kind !== "openai-compatible") return { ok: true, models: [] };
  if (!cfg.baseUrl || !cfg.apiKey) return { ok: true, models: [] };
  const { listModels } = await import("./ai/openai-compatible.js");
  return { ok: true, models: await listModels(cfg) };
}

// Connection-test a provider. The form may hold values the user has not saved yet, so
// `overrides` (the current form state) wins over the stored config — otherwise testing a
// freshly typed API key always fails with "not enabled or misconfigured".
async function testAiProvider(providerId, overrides) {
  const cfg = await resolveAiProviderConfig(providerId, overrides);
  if (!cfg) return { ok: false, error: `Provider ${providerId} not found` };
  const { createProvider } = await import("./ai/providers.js");
  let models = [];
  if (cfg.kind === "openai-compatible") {
    const missing = [];
    if (!cfg.baseUrl) missing.push("Base URL");
    if (!cfg.apiKey) missing.push("API Key");
    if (missing.length) return { ok: false, error: `${missing.join(", ")}이(가) 비어 있습니다. 값을 입력한 뒤 다시 테스트하세요.` };
    // Model can be auto-discovered: fetch the endpoint's model list and pick a default
    // when the user has not chosen one yet.
    const { listModels } = await import("./ai/openai-compatible.js");
    models = await listModels(cfg);
    if (!cfg.model) {
      if (!models.length) {
        return { ok: false, error: "모델 목록을 가져오지 못했습니다. Model을 직접 입력한 뒤 다시 테스트하세요." };
      }
      cfg.model = pickDefaultModel(models, cfg.modelHint);
    }
  }
  // The enabled gate applies to diagnosis runs, not to the connection test itself.
  const provider = createProvider({ ...cfg, enabled: true });
  if (!provider) return { ok: false, error: `Provider ${providerId}를 초기화할 수 없습니다 (CLI 경로/설정을 확인하세요).` };
  const result = await provider.diagnose("Respond with a JSON object: {\"ok\": true, \"message\": \"hello\"}. Only output the JSON.");
  if (!result.ok) return result;
  const parsed = (await import("./ai/providers.js")).parseJsonResponse(result.text);
  return { ok: true, raw: result.text, parsed, model: cfg.model, models };
}

// Pick a sensible default from a /models listing: exact hint match, then prefix, then first.
function pickDefaultModel(models, hint) {
  if (hint && models.includes(hint)) return hint;
  if (hint) {
    const prefixed = models.find((m) => m.startsWith(hint));
    if (prefixed) return prefixed;
  }
  return models[0];
}

async function getStatus() {
  const [git, branches, task, logs, disk] = await Promise.all([getGitSummary(), getBranches(), getTaskSummary(), listLogs(), getDisk()]);
  const latestLog = logs[0];
  let latestLogTail = "";
  if (latestLog) {
    try { latestLogTail = await tailFile(latestLog.name, 80); } catch {}
  }
  let pipelineStatus = { pipeline: null, runs: [] };
  try {
    pipelineStatus = await buildPipelineStatus({
      logRoot,
      logs,
      tailFile,
      isMonitorRunActive: Boolean(activeRun),
      isTaskRunning: task?.state === "Running",
      stoppedAt: lastStopRequestAt
    });
    lastPipelineStatus = pipelineStatus;
    maybeAutoDiagnose(pipelineStatus);
  } catch {}
  let alerts = { list: [], openCount: 0 };
  let runOptions = { ...DEFAULT_RUN_OPTIONS };
  let ai = { ...DEFAULT_AI_CONFIG, providers: DEFAULT_AI_PROVIDERS };
  try {
    const [state, ws] = await Promise.all([stateStore.load(), workspace.load()]);
    runOptions = { ...DEFAULT_RUN_OPTIONS, ...ws.runOptions };
    ai = ws.ai || ai;
    const list = computeAlerts({
      runs: pipelineStatus.runs,
      disk,
      upstreamAhead: git?.upstreamAhead,
      upstreamRef: git?.upstreamRef,
      pipeline: pipelineStatus.pipeline,
      acked: state.acked,
      thresholds: ws.alerts?.thresholds
    });
    alerts = { list, openCount: list.filter((a) => !a.acked).length, thresholds: ws.alerts?.thresholds };
  } catch {}
  return {
    ai: { ...sanitizeAiConfig(ai), inProgress: [...autoDiagnoseInProgress] },
    restartBusy: analyzingCommit || upstreamFetcher.isActive() || releaseNotesManager.isActive() || piManager.isActive(),
    alerts,
    runOptions,
    repos: await repoRegistry.load(),
    clone: { active: cloneManager.getActive(), last: cloneManager.getLast() },
    repoRoot,
    automationRoot,
    logRoot,
    machine: machineInfo,
    pipeline: pipelineStatus.pipeline,
    runs: pipelineStatus.runs,
    disk: { ...disk, outputBytes: outputSize.bytes, outputUpdatedAt: outputSize.updatedAt },
    activeRun: activeRun ? { pid: activeRun.pid, startedAt: activeRun.startedAt, mode: activeRun.mode } : null,
    git,
    branches,
    task,
    logs,
    latestLogTail,
    monitorLogTail: await getMonitorLog()
  };
}

async function startRun(input) {
  if (!repoRoot) return { ok: false, error: "저장소를 먼저 선택하세요." };
  if (activeRun) {
    return { ok: false, error: `Automation is already running as PID ${activeRun.pid}.` };
  }

  const args = await buildAutomationArgs(input);
  lastStopRequestAt = null;
  await fs.mkdir(monitorLogRoot, { recursive: true });
  const runLogPath = path.join(monitorLogRoot, `run-now-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
  await appendMonitorLog(`Run Now requested with args: ${args.join(" ")}`);
  await fs.appendFile(runLogPath, `Run Now requested at ${new Date().toISOString()}\nArguments: ${args.join(" ")}\n\n`, "utf8");

  const child = spawn(powershellExe, ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], {
    cwd: repoRoot,
    windowsHide: false,
    detached: false
  });

  activeRun = {
    child,
    pid: child.pid,
    mode: "now",
    startedAt: new Date().toISOString(),
    runLogPath
  };

  child.stdout?.on("data", async (data) => {
    await fs.appendFile(runLogPath, data.toString(), "utf8").catch(() => {});
  });
  child.stderr?.on("data", async (data) => {
    await fs.appendFile(runLogPath, data.toString(), "utf8").catch(() => {});
  });
  child.on("close", async (code) => {
    await appendMonitorLog(`Run Now process ${child.pid} exited with code ${code}`);
    await fs.appendFile(runLogPath, `\nProcess exited with code ${code}\n`, "utf8").catch(() => {});
    activeRun = null;
    getStatus().catch((error) => appendMonitorLog(`Post-run status check failed: ${error.message}`));
  });
  child.on("error", async (error) => {
    await appendMonitorLog(`Run Now process failed to start: ${error.message}`);
    await fs.appendFile(runLogPath, `\nProcess failed to start: ${error.message}\n`, "utf8").catch(() => {});
    activeRun = null;
  });

  return { ok: true, pid: child.pid, message: `Run Now started as PID ${child.pid}.`, runLogPath };
}
async function registerTask(input) {
  if (!repoRoot) return { ok: false, error: "저장소를 먼저 선택하세요." };
  if (input.taskName && input.taskName !== taskName) return { ok: false, error: "모니터는 기본 Nightly 작업 이름만 지원합니다." };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.at || "02:00")) return { ok: false, error: "예약 시간은 HH:mm 형식이어야 합니다 (예: 16:00)." };
  const args = [
    "-File", path.join(automationRoot, "Register-NightlyInstalledBuildTask.ps1"),
    "-RepoRoot", repoRoot,
    "-TaskName", input.taskName || taskName,
    "-At", input.at || "02:00"
  ];
  const branch = await resolveBranch(input);
  if (branch) args.push("-Branch", branch);
  if (input.builtDirectory) args.push("-BuiltDirectory", input.builtDirectory);
  args.push(...boolArg(input.skipSetup, "-SkipSetup"));
  args.push(...boolArg(input.skipGenerateProjectFiles, "-SkipGenerateProjectFiles"));
  args.push(...boolArg(input.noClean, "-NoClean"));
  args.push(...boolArg(input.skipUpstreamSync, "-SkipUpstreamSync"));
  args.push(...boolArg(input.skipPushOrigin, "-SkipPushOrigin"));
  args.push(...boolArg(input.directEpic, "-DirectEpic"));
  args.push(...boolArg(input.allowMergeCommit, "-AllowMergeCommit"));
  if (input.noDdc) args.push("-NoDDC");

  const result = await runPowerShell(args);
  ttlCache.delete("taskSummary");
  if (result.code !== 0) return { ok: false, ...result, error: result.stderr || result.stdout || "예약 작업 등록 실패" };
  const task = await getTaskSummary();
  return { ok: task.exists, ...result, task, message: `Nightly 예약 작업 등록 완료 · 매일 ${input.at || "02:00"}`, ...(!task.exists ? { error: "등록 후 예약 작업을 확인하지 못했습니다." } : {}) };
}

async function startScheduledTask() {
  const result = await runPowerShell(["-Command", `Start-ScheduledTask -TaskName '${taskName.replaceAll("'", "''")}'`]);
  ttlCache.delete("taskSummary");
  return { ok: result.code === 0, ...result, ...(result.code !== 0 ? { error: result.stderr || "예약 작업 실행 실패" } : {}) };
}

// ponytail: SIGTERM only kills powershell.exe; RunUAT->dotnet->UBT survive as orphans and trip the build guard. taskkill /T kills the whole tree.
function killProcessTree(pid) {
  return new Promise((resolve) => {
    const killer = spawn(taskkillExe, ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    let output = "";
    killer.stdout?.on("data", (data) => { output += data.toString(); });
    killer.stderr?.on("data", (data) => { output += data.toString(); });
    killer.on("close", (code) => resolve({ code, output: output.trim() }));
    killer.on("error", (error) => resolve({ code: -1, output: String(error) }));
  });
}

// Build processes launched by the scheduled task are not children of this server, so the
// activeRun tree-kill cannot reach them. Find every powershell running SyncAndBuildInstalled.ps1
// for the active repo (plus any orphaned RunUAT/UBT/BuildGraph under it) via CIM instead.
// $_.ProcessId -ne $PID excludes the querying powershell itself — its own command line
// contains these literal match strings.
async function findBuildProcessIds() {
  if (!repoRoot) return [];
  const root = repoRoot.replaceAll("'", "''");
  const script = `$root = '${root}'; ` +
    `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and ` +
    `$_.CommandLine.IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and ` +
    `($_.CommandLine -like '*SyncAndBuildInstalled.ps1*' -or $_.CommandLine -like '*RunUAT.bat*' -or ` +
    `$_.CommandLine -like '*UnrealBuildTool*' -or $_.CommandLine -like '*BuildGraph*') } | ` +
    `Select-Object -ExpandProperty ProcessId | ConvertTo-Json -Compress`;
  const result = await runPowerShell(["-Command", script]);
  try {
    const parsed = JSON.parse(result.stdout || "[]");
    return (Array.isArray(parsed) ? parsed : [parsed]).map(Number).filter(Number.isFinite);
  } catch {
    return [];
  }
}

// Stop Run must cancel immediately regardless of how the build was launched:
// 1) monitor-spawned run -> kill its process tree and await taskkill (was fire-and-forget),
// 2) scheduled-task run -> Stop-ScheduledTask + kill the task's powershell tree via CIM,
// 3) any orphaned RunUAT/UBT left over from an earlier kill -> kill them too (build guard trips otherwise).
async function stopRun() {
  lastStopRequestAt = new Date().toISOString();
  const killedPids = [];

  if (activeRun) {
    const pid = activeRun.pid;
    const result = await killProcessTree(pid);
    if (result.code === 0 || /not found|찾을 수 없/i.test(result.output)) killedPids.push(pid);
    else await appendMonitorLog(`Stop Run: taskkill /PID ${pid} reported: ${result.output || `exit ${result.code}`}`);
    activeRun = null;
  }

  const task = await getTaskSummaryUncached();
  const taskWasRunning = Boolean(task?.exists && task.state === "Running");
  if (taskWasRunning) {
    await runPowerShell(["-Command", `Stop-ScheduledTask -TaskName '${taskName.replaceAll("'", "''")}'`]);
  }

  const strays = await findBuildProcessIds();
  for (const pid of strays) {
    if (killedPids.includes(pid)) continue;
    await killProcessTree(pid);
    killedPids.push(pid);
  }
  ttlCache.delete("taskSummary");

  if (!killedPids.length && !taskWasRunning) {
    return { ok: false, error: "실행 중인 빌드 프로세스를 찾을 수 없습니다." };
  }
  await appendMonitorLog(`Stop Run requested: killed process tree(s) PID ${killedPids.join(", ") || "-"}`);
  return { ok: true, pids: killedPids, message: `빌드 취소됨 — 프로세스 트리 종료 (PID ${killedPids.join(", ") || "-"})` };
}

async function serveStatic(req, res) {
  if (isDev) {
    sendJson(res, 404, { error: "Static files are served by Vite in dev mode." });
    return;
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
  const requested = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const fullPath = path.resolve(distRoot, requested);
  if (!fullPath.startsWith(distRoot) || !fssync.existsSync(fullPath)) {
    const indexPath = path.join(distRoot, "index.html");
    if (fssync.existsSync(indexPath)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(await fs.readFile(indexPath));
      return;
    }
    sendText(res, 404, "Not found");
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  const type = ext === ".html" ? "text/html" : ext === ".js" ? "text/javascript" : ext === ".css" ? "text/css" : "application/octet-stream";
  res.writeHead(200, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  res.end(await fs.readFile(fullPath));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === "/api/deploy/email" || url.pathname.startsWith("/api/pi")) {
      const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
      const localHost = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
      const sameOrigin = !req.headers.origin || req.headers.origin === `http://${req.headers.host}` || (isDev && ["http://127.0.0.1:5173", "http://localhost:5173"].includes(req.headers.origin));
      if (!local || !localHost || !sameOrigin) return sendJson(res, 403, { ok: false, error: "Pi는 서버 PC의 로컬 화면에서만 사용할 수 있습니다." });
      if (url.pathname === "/api/deploy/email") {
        const root = repoRoot;
        if (!root) return sendJson(res, 409, { error: "저장소를 선택하세요." });
        if (req.method === "POST" && req.headers["content-type"]?.startsWith("application/json")) {
          const body = await readBody(req);
          if (body.root !== root) return sendJson(res, 409, { error: "저장소가 변경됐습니다." });
          await setRecipient(root, body.email);
        } else if (req.method !== "GET") return sendJson(res, 400, { error: "Invalid request" });
        return sendJson(res, 200, { root, email: await getRecipient(root) });
      }
      if (url.pathname === "/api/pi" && req.method === "GET") return sendJson(res, 200, piManager.getState());
      if (req.method === "POST") {
        if (!req.headers["content-type"]?.startsWith("application/json")) return sendJson(res, 415, { ok: false, error: "JSON 요청이 필요합니다." });
        if (url.pathname === "/api/pi/commit-analysis") {
          const { hash, root } = await readBody(req);
          if (!repoRoot || root !== repoRoot) return sendJson(res, 409, { error: "저장소가 변경되었습니다." });
          if (analyzingCommit) return sendJson(res, 409, { error: "이미 커밋을 분석하고 있습니다." });
          analyzingCommit = true;
          try {
            const config = await getAiConfig();
            return sendJson(res, 200, await analyzeCommit(root, hash, config.providers.codex.cliPath));
          } finally { analyzingCommit = false; }
        }
        if (url.pathname === "/api/pi/qwen") {
          if (!repoRoot) return sendJson(res, 400, { error: "저장소를 선택하세요." });
          const { logName } = await readBody(req);
          const run = logName ? lastPipelineStatus.runs.find(item => item.logName === logName) : lastPipelineStatus.runs[0];
          if (logName && !run) return sendJson(res, 400, { error: "선택한 실행 기록을 찾을 수 없습니다." });
          return sendJson(res, 200, await openQwen({ repoRoot, logRoot, run }));
        }
        if (url.pathname === "/api/pi/message") return sendJson(res, 200, await piManager.send(await readBody(req)));
        if (url.pathname === "/api/pi/stop") return sendJson(res, 200, await piManager.stop());
        if (url.pathname === "/api/pi/reset") return sendJson(res, 200, await piManager.reset());
      }
    }
    if (req.method !== "GET" && piManager.isActive() && (
      url.pathname.startsWith("/api/repos") || ["/api/run-now", "/api/start-task", "/api/register-task", "/api/install-config", "/api/upstream/register", "/api/deploy/start", "/api/deploy/release-notes", "/api/ai/config"].includes(url.pathname)
    )) return sendJson(res, 200, { ok: false, error: "Pi 작업이 끝난 후 다시 시도하세요." });
    if (req.method === "POST" && upstreamFetcher.isActive() && (
      url.pathname.startsWith("/api/repos") || ["/api/run-now", "/api/start-task", "/api/upstream/register", "/api/install-config"].includes(url.pathname)
    )) return sendJson(res, 200, { ok: false, error: "Upstream Fetch 진행 중입니다. 잠시 후 다시 시도하세요." });
    if (req.method !== "GET" && releaseNotesManager.isActive() && (
      url.pathname.startsWith("/api/repos") || ["/api/run-now", "/api/start-task", "/api/register-task", "/api/install-config", "/api/upstream/register", "/api/deploy/start", "/api/ai/config", "/api/deploy/auto"].includes(url.pathname)
    )) return sendJson(res, 200, { ok: false, error: "릴리스노트 생성이 끝난 후 다시 시도하세요." });
    if (url.pathname === "/api/status" && req.method === "GET") return sendJson(res, 200, await getStatus());
    if (url.pathname === "/api/branches" && req.method === "GET") return sendJson(res, 200, await getBranches());
    if (url.pathname === "/api/branch-history" && req.method === "GET") {
      if (!repoRoot) return sendJson(res, 409, { error: "저장소를 선택하세요." });
      return sendJson(res, 200, await branchHistory(repoRoot));
    }
    if (url.pathname === "/api/upstream/register" && req.method === "POST") return sendJson(res, 200, await registerUpstream(await readBody(req)));
    if (url.pathname === "/api/run-now" && req.method === "POST") return sendJson(res, 200, await startRun(await readBody(req)));
    if (url.pathname === "/api/register-task" && req.method === "POST") return sendJson(res, 200, await registerTask(await readBody(req)));
    if (url.pathname === "/api/start-task" && req.method === "POST") return sendJson(res, 200, await startScheduledTask());
    if (url.pathname === "/api/stop" && req.method === "POST") return sendJson(res, 200, await stopRun());
    if (url.pathname === "/api/repos" && req.method === "GET") return sendJson(res, 200, await repoRegistry.load());
    if (url.pathname === "/api/repos" && req.method === "POST") {
      const body = await readBody(req);
      const result = await repoRegistry.add(body.name, body.path);
      if (!result.ok) return sendJson(res, 200, result);
      const active = await repoRegistry.getActive();
      if (active && active.id === result.repo.id) await activateRepo(active.path);
      await appendMonitorLog(`Repository registered: ${result.repo.name} (${result.repo.path})`);
      return sendJson(res, 200, { ok: true, ...result.data });
    }
    if (url.pathname === "/api/repos/clone" && req.method === "POST") {
      if (activeRun) return sendJson(res, 200, { ok: false, error: "빌드 실행 중에는 클론을 시작할 수 없습니다." });
      return sendJson(res, 200, await cloneManager.startClone(await readBody(req)));
    }
    if (url.pathname === "/api/repos/clone/cancel" && req.method === "POST") {
      return sendJson(res, 200, await cloneManager.cancelClone());
    }
    if (url.pathname === "/api/git-auth/status" && req.method === "GET") {
      return sendJson(res, 200, await gitAuth.check(url.searchParams.get("host") || "github.com"));
    }
    if (url.pathname === "/api/git-auth/store" && req.method === "POST") {
      if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) return sendJson(res, 403, { ok: false, error: "Git 인증 관리는 서버 PC의 로컬 화면에서만 사용할 수 있습니다." });
      return sendJson(res, 200, await gitAuth.store(await readBody(req)));
    }
    if (url.pathname === "/api/git-auth/github" && req.method === "POST") {
      if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) return sendJson(res, 403, { ok: false, error: "Git 인증 관리는 서버 PC의 로컬 화면에서만 사용할 수 있습니다." });
      return sendJson(res, 200, gitAuth.openGitHubLogin());
    }
    const oauthLocalOnly = () => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
    if (url.pathname === "/api/git-auth/oauth/config" && req.method === "GET") {
      return sendJson(res, 200, await gitOAuth.getConfig());
    }
    if (url.pathname === "/api/git-auth/oauth/config" && req.method === "POST") {
      if (!oauthLocalOnly()) return sendJson(res, 403, { ok: false, error: "Git 인증 관리는 서버 PC의 로컬 화면에서만 사용할 수 있습니다." });
      const body = await readBody(req);
      return sendJson(res, 200, await gitOAuth.setConfig(body.provider, body));
    }
    if (url.pathname === "/api/git-auth/oauth/start" && req.method === "POST") {
      if (!oauthLocalOnly()) return sendJson(res, 403, { ok: false, error: "Git 인증 관리는 서버 PC의 로컬 화면에서만 사용할 수 있습니다." });
      return sendJson(res, 200, await gitOAuth.start((await readBody(req)).provider));
    }
    if (url.pathname === "/api/git-auth/oauth/state" && req.method === "GET") {
      return sendJson(res, 200, gitOAuth.getState(url.searchParams.get("provider") || "github"));
    }
    if (url.pathname === "/api/git-auth/oauth/cancel" && req.method === "POST") {
      if (!oauthLocalOnly()) return sendJson(res, 403, { ok: false, error: "Git 인증 관리는 서버 PC의 로컬 화면에서만 사용할 수 있습니다." });
      return sendJson(res, 200, gitOAuth.cancel((await readBody(req)).provider));
    }
    const oauthCallback = /^\/api\/git-auth\/oauth\/callback\/(github|gitlab|gitea)$/.exec(url.pathname);
    if (oauthCallback && req.method === "GET") {
      const result = await gitOAuth.callback(oauthCallback[1], Object.fromEntries(url.searchParams));
      const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><meta charset="utf-8"><title>Git 인증</title><body style="font-family:sans-serif;padding:40px"><h2>${result.ok ? "인증 완료" : "인증 실패"}</h2><p>${result.ok ? "이 창을 닫고 모니터로 돌아가세요." : escape(result.error || "")}</p></body>`);
    }
    const repoIdMatch = /^\/api\/repos\/([^/]+)$/.exec(url.pathname);
    if (repoIdMatch && req.method === "DELETE") {
      if (activeRun) return sendJson(res, 200, { ok: false, error: "빌드 실행 중에는 저장소를 삭제할 수 없습니다." });
      const result = await repoRegistry.remove(decodeURIComponent(repoIdMatch[1]));
      const active = await repoRegistry.getActive();
      if (active) await activateRepo(active.path); else deactivateRepo();
      return sendJson(res, 200, { ok: true, ...result.data });
    }
    if (url.pathname === "/api/repos/active" && req.method === "POST") {
      if (activeRun) return sendJson(res, 200, { ok: false, error: "빌드 실행 중에는 저장소를 전환할 수 없습니다." });
      const body = await readBody(req);
      const result = await repoRegistry.setActive(body.id);
      if (!result.ok) return sendJson(res, 200, result);
      const active = await repoRegistry.getActive();
      await activateRepo(active.path);
      await appendMonitorLog(`Active repository switched to ${active.name} (${active.path})`);
      return sendJson(res, 200, { ok: true, ...result.data });
    }
    const ackMatch = /^\/api\/alerts\/(.+)\/ack$/.exec(url.pathname);
    if (ackMatch && req.method === "POST") {
      const state = await stateStore.load();
      state.acked[decodeURIComponent(ackMatch[1])] = new Date().toISOString();
      await stateStore.save();
      return sendJson(res, 200, { ok: true, message: "Alert acknowledged" });
    }
    if (url.pathname === "/api/channels" && req.method === "GET") {
      return sendJson(res, 200, (await workspace.load()).alerts?.channels || []);
    }
    if (url.pathname === "/api/channels" && req.method === "POST") {
      const body = await readBody(req);
      const ws = await workspace.load();
      if (Array.isArray(body)) {
        ws.alerts = ws.alerts || {};
        ws.alerts.channels = body;
        await workspace.save();
      }
      return sendJson(res, 200, ws.alerts.channels);
    }
    if (url.pathname === "/api/workspace/run-options" && req.method === "POST") {
      const body = await readBody(req);
      const ws = await workspace.load();
      ws.runOptions = { ...DEFAULT_RUN_OPTIONS, ...body };
      await workspace.save();
      return sendJson(res, 200, ws.runOptions);
    }
    if (url.pathname === "/api/ai/config" && req.method === "GET") {
      const ws = await workspace.load();
      return sendJson(res, 200, sanitizeAiConfig(ws.ai || { ...DEFAULT_AI_CONFIG, providers: structuredClone(DEFAULT_AI_PROVIDERS) }));
    }
    if (url.pathname === "/api/ai/config" && req.method === "POST") {
      const body = await readBody(req);
      const ws = await workspace.load();
      ws.ai = ws.ai || { ...DEFAULT_AI_CONFIG };
      if (typeof body.autoDiagnose === "boolean") ws.ai.autoDiagnose = body.autoDiagnose;
      if (typeof body.maxTokens === "number") ws.ai.maxTokens = Math.max(4000, Math.min(400000, body.maxTokens));
      if (body.primaryProviderId) ws.ai.primaryProviderId = body.primaryProviderId;
      if (body.secondaryProviderId !== undefined) ws.ai.secondaryProviderId = body.secondaryProviderId;
      if (body.providers && typeof body.providers === "object") {
        for (const id of Object.keys(DEFAULT_AI_PROVIDERS)) {
          const incoming = body.providers[id] || {};
          const base = ws.ai.providers?.[id] || { ...DEFAULT_AI_PROVIDERS[id] };
          ws.ai.providers[id] = mergeProviderConfig(id, base, incoming);
        }
      }
      await workspace.save();
      return sendJson(res, 200, sanitizeAiConfig(ws.ai));
    }
    if (url.pathname === "/api/ai/test" && req.method === "POST") {
      const body = await readBody(req);
      const id = body.providerId;
      if (!id) return sendJson(res, 200, { ok: false, error: "providerId is required" });
      return sendJson(res, 200, await testAiProvider(id, body.config));
    }
    if (url.pathname === "/api/ai/models" && req.method === "POST") {
      const body = await readBody(req) || {};
      if (!body.providerId) return sendJson(res, 200, { ok: false, error: "providerId is required" });
      return sendJson(res, 200, await listAiProviderModels(body.providerId, body.config));
    }
    if (url.pathname === "/api/ai/diagnose" && req.method === "POST") {
      const body = await readBody(req) || {};
      const logName = body.logName || "latest";
      let targetLogName = logName;
      if (logName === "latest") {
        const failedRuns = (lastPipelineStatus.runs || []).filter((r) => r.result === "failed");
        const run = failedRuns[0] || lastPipelineStatus.runs?.[0];
        if (!run) return sendJson(res, 200, { ok: false, error: "No run logs available for diagnosis" });
        targetLogName = run.logName;
      }
      const result = await performDiagnosis(targetLogName);
      return sendJson(res, 200, { ok: result.ok, ...result, ...result.diagnosis, error: result.error });
    }
    if (url.pathname === "/api/deploy" && req.method === "GET") {
      // Fresh clone with no registered repo — repo-scoped managers do not exist yet.
      if (!repoRoot || !deployManager) {
        return sendJson(res, 200, { artifacts: [], targets: [], auto: { enabled: false, targetId: "smb" }, format: "7z", history: [], active: null, releaseNotes: null });
      }
      const [state, ws] = await Promise.all([stateStore.load(), workspace.load()]);
      return sendJson(res, 200, {
        artifacts: await deployManager.listArtifacts(),
        targets: ws.deploy?.targets || [],
        auto: ws.deploy?.auto || { enabled: false, targetId: "smb" },
        format: ws.deploy?.format || "7z",
        history: state.deployHistory,
        active: deployManager.getActive(),
        releaseNotes: releaseNotesManager.getState(repoRoot)
      });
    }
    if (url.pathname === "/api/deploy/release-notes" && req.method === "POST") {
      return sendJson(res, 200, await releaseNotesManager.start(await readBody(req)));
    }
    if (url.pathname === "/api/deploy/targets" && req.method === "POST") {
      const body = await readBody(req);
      const ws = await workspace.load();
      if (Array.isArray(body)) {
        // Only path/name are editable from the UI; kind/real stay server-defined.
        ws.deploy.targets = (ws.deploy?.targets || []).map((target) => {
          const patch = body.find((t) => t.id === target.id);
          return patch ? { ...target, name: patch.name ?? target.name, path: patch.path ?? target.path } : target;
        });
        await workspace.save();
      }
      return sendJson(res, 200, ws.deploy.targets);
    }
    if (url.pathname === "/api/deploy/format" && req.method === "POST") {
      const body = await readBody(req);
      if (!["7z", "zip"].includes(body.format)) return sendJson(res, 200, { ok: false, error: "format은 7z 또는 zip이어야 합니다." });
      const ws = await workspace.load();
      ws.deploy = ws.deploy || {};
      ws.deploy.format = body.format;
      await workspace.save();
      return sendJson(res, 200, { ok: true, format: ws.deploy.format });
    }
    if (url.pathname === "/api/deploy/auto" && req.method === "POST") {
      const body = await readBody(req);
      const ws = await workspace.load();
      ws.deploy = ws.deploy || {};
      ws.deploy.auto = { enabled: Boolean(body.enabled), targetId: body.targetId || ws.deploy.auto?.targetId || "smb" };
      await workspace.save();
      if (ws.deploy.auto.enabled) {
        // Baseline at the current artifact so enabling doesn't immediately re-deploy an old build.
        const current = (await deployManager.listArtifacts()).find((a) => a.current);
        const state = await stateStore.load();
        state.lastAutoDeploy = current?.timestamp || null;
        await stateStore.save();
      }
      return sendJson(res, 200, ws.deploy.auto);
    }
    if (url.pathname === "/api/deploy/start" && req.method === "POST") {
      return sendJson(res, 200, await deployManager.startDeploy(await readBody(req)));
    }
    if (url.pathname === "/api/browse" && req.method === "GET") {
      return sendJson(res, 200, await browseDirs(url.searchParams.get("path") || ""));
    }
    if (url.pathname === "/api/install-config" && req.method === "GET") return sendJson(res, 200, await getInstallConfig());
    if (url.pathname === "/api/install-config" && req.method === "POST") return sendJson(res, 200, await updateInstallConfig(await readBody(req)));
    if (url.pathname === "/api/logs" && req.method === "GET") return sendJson(res, 200, await listLogs());
    if (url.pathname.startsWith("/api/logs/") && url.pathname.endsWith("/download") && req.method === "GET") {
      const name = path.basename(decodeURIComponent(url.pathname.slice("/api/logs/".length, -"/download".length)));
      const fullPath = path.join(logFileRoot(name), name);
      if (!fssync.existsSync(fullPath)) return sendText(res, 404, "Not found");
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="${name}"`,
        "cache-control": "no-store"
      });
      fssync.createReadStream(fullPath).pipe(res);
      return;
    }
    if (url.pathname.startsWith("/api/logs/") && req.method === "GET") {
      const name = decodeURIComponent(url.pathname.replace("/api/logs/", ""));
      const lines = Number(url.searchParams.get("lines") || 250);
      return sendText(res, 200, await tailFile(name, lines));
    }
    return serveStatic(req, res);
  } catch (error) {
    return sendJson(res, 500, { error: error.message || String(error) });
  }
});

await ensureDebuggingTools();
await ensureSevenZip().catch((error) => console.error(`[7-Zip] ${error.message} Server will continue; deployment will retry installation.`));
await ensureRclone().catch((error) => console.error(`[rclone] ${error.message} Server will continue; deployment will retry installation.`));

server.listen(port, host, () => {
  console.log(`UE6 automation monitor server listening on http://${host}:${port}`);
  if (isDev) console.log("Use npm run ui in another terminal for the React dev server.");
});

// Resume whichever repo was active last session, if it's still on disk.
(async () => {
  const active = await repoRegistry.getActive();
  if (active && fssync.existsSync(active.path)) await activateRepo(active.path);
})();




