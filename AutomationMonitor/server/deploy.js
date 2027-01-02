import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { ensureSevenZip } from "./seven-zip.js";
import { ensureRclone, parseDriveFolderId } from "./rclone.js";
import { resolveInstalledRoot } from "./installed-root.js";
export { resolveSevenZip } from "./seven-zip.js";
export { resolveRclone } from "./rclone.js";

const execute = promisify(execFile);

// Artifacts come from _postbuild.bat's build_summary_<ts>.txt files; only the
// newest successful build physically exists (the output directory is reused).
function parseSummary(text) {
  const record = {};
  for (const line of text.split(/\r?\n/)) {
    const kv = /^\s{2}([A-Za-z ]+):\s*(.*)$/.exec(line);
    if (kv) record[kv[1].trim()] = kv[2].trim();
  }
  return record;
}

export function createDeployManager({ repoRoot, monitorLogRoot, store, getTargets, getAutoDeploy, getFormat, getInstallConfig, appendMonitorLog, machineUser, getOutputBytes, spawnProcess = spawn, ensureCompressor = ensureSevenZip, ensureUploader = ensureRclone,
  notify, runTool = (command, args) => execute(command, args, { windowsHide: true, timeout: 60 * 1000, maxBuffer: 4 * 1024 * 1024 })
}) {
  let activeDeploy = null;

  const resolveDir = (value, fallback) => {
    const rel = value || fallback;
    return path.isAbsolute(rel) ? rel : path.join(repoRoot, rel);
  };

  async function listArtifacts() {
    const config = await getInstallConfig();
    const logDir = resolveDir(config?.Paths?.LogDirectory, "LocalBuilds\\Logs");
    const outDir = resolveDir(config?.Paths?.OutputDirectory, "LocalBuilds\\Engine");

    let names = [];
    try {
      names = (await fs.readdir(logDir)).filter((n) => /^build_summary_.+\.txt$/.test(n)).sort().reverse();
    } catch {
      return [];
    }

    const artifacts = [];
    let currentAssigned = false;
    for (const name of names.slice(0, 12)) {
      try {
        const record = parseSummary(await fs.readFile(path.join(logDir, name), "utf8"));
        const ok = record.Status === "SUCCESS";
        const timestamp = record.Timestamp || name.replace(/^build_summary_|\.txt$/g, "");
        const installedRoot = resolveInstalledRoot({ repoRoot, outputDirectory: outDir, summaryOutput: record.Output });
        const isCurrent = ok && name === names[0] && !currentAssigned && Boolean(installedRoot);
        if (isCurrent) currentAssigned = true;
        artifacts.push({
          id: `${record.Version || "?"}.${record["Build Number"] || timestamp}`,
          timestamp,
          label: record["Build Label"] || "-",
          platform: record.Platform || "-",
          gameConfigs: record["Game Configurations"] || "-",
          withDDC: record["With DDC"] === "true",
          ok,
          current: isCurrent,
          path: isCurrent ? installedRoot : null,
          sizeBytes: isCurrent ? getOutputBytes() : null,
          builtAt: timestamp,
          releaseNotesExists: ["md", "txt"].some((ext) => fssync.existsSync(path.join(logDir, `releasseNote_${timestamp}.${ext}`))),
          releaseNotesPath: (() => {
            const stem = path.join(logDir, `releasseNote_${name.replace(/^build_summary_|\.txt$/g, "")}`);
            // Existing builds keep their TXT notes; new builds wait for the atomic MD file.
            return fssync.existsSync(`${stem}.md`) || !fssync.existsSync(`${stem}.txt`) ? `${stem}.md` : `${stem}.txt`;
          })()
        });
      } catch {}
    }
    return artifacts;
  }

  async function startDeploy({ targetId, auto = false }) {
    if (activeDeploy) return { ok: false, error: `Deploy already running (PID ${activeDeploy.pid}).` };
    activeDeploy = { phase: "preparing", targetId };
    try {
      return await prepareDeploy({ targetId, auto });
    } catch (error) {
      return { ok: false, error: error.message };
    } finally {
      if (activeDeploy?.phase === "preparing") activeDeploy = null;
    }
  }

  async function prepareDeploy({ targetId, auto }) {
    const target = (await getTargets()).find((t) => t.id === targetId);
    if (!target) return { ok: false, error: `Unknown deploy target: ${targetId}` };
    if (!target.real) return { ok: false, error: `${target.name || target.id} 타깃은 아직 스텁입니다 (SMB만 실배포 지원).` };
    if (!target.path) return { ok: false, error: "타깃 경로가 설정되지 않았습니다. Distribution Targets에서 경로를 입력하세요." };
    const isDrive = target.id === "gdrive";
    const folderId = isDrive ? parseDriveFolderId(target.path) : null;
    if (isDrive && !folderId) {
      return { ok: false, error: "구글 드라이브 폴더 링크를 입력하세요 (https://drive.google.com/drive/folders/…). 폴더 ID나 로컬 경로는 지원하지 않습니다." };
    }

    const artifacts = await listArtifacts();
    const current = artifacts.find((a) => a.current);
    if (!current) return { ok: false, error: "배포 가능한 CURRENT 아티팩트가 없습니다." };
    if (isDrive && !fssync.existsSync(current.releaseNotesPath)) return { ok: false, error: "릴리스 노트가 아직 없거나 생성 중입니다. releasseNote 파일 생성 후 다시 배포하세요." };

    const compressor = await ensureCompressor();
    let uploader = null;
    if (isDrive) {
      uploader = await ensureUploader();
      let remotes = "";
      try {
        ({ stdout: remotes } = await runTool(uploader, ["listremotes"]));
      } catch (error) {
        return { ok: false, error: `rclone 실행 실패: ${error.message}` };
      }
      if (!remotes.split(/\r?\n/).some((line) => line.trim() === "gdrive:")) {
        return { ok: false, error: "rclone에 gdrive 원격이 없습니다. 전용 OAuth 프로젝트의 Google Cloud Console에서 Google Drive API를 사용 설정한 후 rclone config로 이름 gdrive · 타입 drive 원격을 만들고 로그인하세요." };
      }
    }

    await fs.mkdir(monitorLogRoot, { recursive: true });
    const format = (await getFormat()) === "zip" ? "zip" : "7z";
    const stagingDir = isDrive ? await fs.mkdtemp(path.join(monitorLogRoot, "gdrive-")) : target.path;
    const archivePath = path.join(stagingDir, `Engine.${format}`);
    const destination = isDrive ? `gdrive:${folderId}/Engine-${current.timestamp.replace(/[^\w-]/g, "_")}.${format}` : archivePath;
    const partialPath = `${archivePath}.partial`;
    try {
      await fs.mkdir(stagingDir, { recursive: true });
      // 7z 'a' appends to an existing archive — a stale partial from a failed run must go first.
      await fs.rm(partialPath, { force: true });
    } catch (error) {
      return { ok: false, error: `타깃 경로 준비 실패: ${error.message}` };
    }
    const logPath = path.join(monitorLogRoot, `deploy-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
    const args = ["a", `-t${format}`, "-mx=5", "-mmt=on", "-y", "-bsp0", partialPath, path.join(current.path, "*")];
    const child = spawnProcess(compressor, args, { windowsHide: true });
    const startedAt = new Date().toISOString();
    activeDeploy = { phase: "compressing", pid: child.pid, artifactId: current.id, targetId, targetName: target.name || target.path, startedAt, logPath, auto };
    const appendDeployLog = (data) => fs.appendFile(logPath, data.toString(), "utf8").catch(() => {});
    child.stdout?.on("data", appendDeployLog);
    child.stderr?.on("data", appendDeployLog);

    let spawnError = null;
    child.on("error", (error) => {
      if (error.code === "ENOENT") error.message = "7-Zip을 찾을 수 없습니다. winget install --id 7zip.7zip --exact 명령으로 설치한 뒤 배포를 다시 실행하세요.";
      spawnError = error;
      appendDeployLog(error.message);
    });

    const cleanupStaging = () => fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    const finalize = async ({ ok, failure, code }) => {
      const finished = new Date().toISOString();
      await appendMonitorLog(`Deploy finished: ${destination} (${ok ? "ok" : `FAILED: ${failure || `code ${code}`}`})`);
      const entry = {
            action: `${auto ? "Auto-deployed" : "Deployed"} ${activeDeploy?.artifactId || ""}`,
            target: activeDeploy?.targetName || target.name || target.path,
            targetId,
            at: finished,
            by: machineUser,
            ok,
            code,
            error: failure,
            destination,
            delivery: isDrive ? "cloud-upload" : "filesystem"
      };
      try {
        const current2 = await store.load();
        current2.deployHistory = [entry, ...(current2.deployHistory || [])].slice(0, 40);
        await store.save();
      } catch {}
      if (ok && isDrive && notify) {
        activeDeploy.phase = "notifying";
        try {
          entry.mail = await notify(repoRoot, entry);
        } catch {
          entry.mail = "failed";
          await appendMonitorLog("Deploy email failed. Check Gmail authorization and recipient.").catch(() => {});
        }
        await store.save().catch(() => {});
      }
      activeDeploy = null;
    };

    child.on("close", async (code) => {
      let ok = code === 0;
      let failure = spawnError?.message || null;
      if (ok) {
        try {
          await fs.rename(partialPath, archivePath);
        } catch (error) {
          ok = false;
          failure = error.message;
          await appendMonitorLog(`Deploy PID ${child.pid}: Engine.${format} 교체 실패 — ${error.message}`);
        }
      } else {
        await fs.rm(partialPath, { force: true }).catch(() => {});
      }
      if (!isDrive) return finalize({ ok, failure, code });
      if (!ok) {
        await cleanupStaging();
        return finalize({ ok, failure, code });
      }
      activeDeploy.phase = "uploading";
      try {
        // rclone copy keeps source names — give the archive its timestamped cloud name first.
        await fs.rename(archivePath, path.join(stagingDir, path.basename(destination)));
        await fs.copyFile(current.releaseNotesPath, path.join(stagingDir, path.basename(current.releaseNotesPath)));
      } catch (error) {
        appendDeployLog(`\n${error.message}\n`);
        await cleanupStaging();
        return finalize({ ok: false, failure: error.message, code });
      }
      const uploadArgs = ["copy", stagingDir, "gdrive:", "--drive-root-folder-id", folderId, "--retries", "3", "--low-level-retries", "10", "--stats-one-line", "--stats", "10s", "--log-level", "INFO"];
      const upload = spawnProcess(uploader, uploadArgs, { windowsHide: true });
      activeDeploy.pid = upload.pid;
      activeDeploy.progress = null;
      let driveError = "";
      const appendUploadLog = (data) => {
        const text = data.toString();
        if (/accessNotConfigured|SERVICE_DISABLED|Google Drive API has not been used|drive\.googleapis\.com.*disabled/i.test(text)) {
          driveError = "Google Cloud Console에서 rclone OAuth 프로젝트의 Google Drive API를 사용 설정하고 다시 배포하세요.";
        }
        const percent = /(\d+)%/.exec(text);
        if (percent && activeDeploy) activeDeploy.progress = Number(percent[1]);
        fs.appendFile(logPath, text, "utf8").catch(() => {});
      };
      upload.stdout?.on("data", appendUploadLog);
      upload.stderr?.on("data", appendUploadLog);
      let uploadError = null;
      upload.on("error", (error) => {
        if (error.code === "ENOENT") error.message = "rclone을 찾을 수 없습니다. winget install --id Rclone.Rclone --exact 명령으로 설치한 뒤 배포를 다시 실행하세요.";
        uploadError = error;
        appendUploadLog(error.message);
      });
      upload.on("close", async (uploadCode) => {
        const uploadOk = uploadCode === 0 && !uploadError;
        // The local archive must not linger after upload; a retry recompresses from the build output.
        await cleanupStaging();
        await finalize({ ok: uploadOk, failure: uploadError?.message || (uploadOk ? null : driveError || `rclone code ${uploadCode}`), code: uploadCode });
      });
    });

    await appendMonitorLog(`Deploy started${auto ? " (auto)" : ""}: ${current.id} -> ${destination} (7z PID ${child.pid})`).catch(() => {});
    return { ok: true, pid: child.pid, message: `${current.id} → ${destination} ${isDrive ? "압축·클라우드 업로드" : "압축 배포"} 시작 (7z PID ${child.pid})` };
  }

  // Polled from index.js — deploys each new successful build exactly once when auto-deploy is on.
  // Covers both monitor-started runs and scheduled-task builds (both end in a build_summary file).
  async function checkAutoDeploy() {
    if (activeDeploy) return;
    const auto = await getAutoDeploy();
    if (!auto?.enabled) return;
    const current = (await listArtifacts()).find((a) => a.current);
    if (!current) return;
    if (auto.targetId === "gdrive" && !fssync.existsSync(current.releaseNotesPath)) return;
    const state = await store.load();
    if (state.lastAutoDeploy === current.timestamp) return;
    // Mark before deploying — one attempt per build, no retry loop when the target share is down.
    state.lastAutoDeploy = current.timestamp;
    await store.save();
    const result = await startDeploy({ targetId: auto.targetId || "smb", auto: true });
    if (!result.ok) await appendMonitorLog(`Auto-deploy skipped for ${current.id}: ${result.error}`);
  }

  return { listArtifacts, startDeploy, checkAutoDeploy, getActive: () => activeDeploy };
}
