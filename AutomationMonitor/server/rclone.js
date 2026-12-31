import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

export function resolveRclone(exists = fs.existsSync, readdir = fs.readdirSync) {
  const candidates = [];
  const local = process.env.LOCALAPPDATA;
  if (local) {
    candidates.push(path.join(local, "Microsoft", "WinGet", "Links", "rclone.exe"));
    // winget portable layout: Packages\Rclone.Rclone_*\rclone-vX.Y.Z-windows-amd64\rclone.exe
    const packages = path.join(local, "Microsoft", "WinGet", "Packages");
    try {
      for (const name of readdir(packages)) {
        if (!/^Rclone\.Rclone/i.test(name)) continue;
        const packageDir = path.join(packages, name);
        candidates.push(path.join(packageDir, "rclone.exe"));
        try {
          for (const inner of readdir(packageDir)) candidates.push(path.join(packageDir, inner, "rclone.exe"));
        } catch {}
      }
    } catch {}
  }
  candidates.push(path.join(process.env.ProgramFiles || "C:\\Program Files", "rclone", "rclone.exe"));
  return candidates.find((candidate) => exists(candidate)) || "rclone";
}

export async function ensureRclone({ platform = process.platform, resolve = resolveRclone,
  run = (command, args) => execute(command, args, { windowsHide: true, timeout: 10 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 }),
  log = console.log
} = {}) {
  const command = resolve();
  if (command !== "rclone" || platform !== "win32") return command;
  // Support custom installations already available on PATH.
  try { await run("rclone", ["version"]); return "rclone"; } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  log("[rclone] Missing. Installing via winget; approve the Windows administrator prompt if shown.");
  try {
    await run("winget.exe", ["install", "--id", "Rclone.Rclone", "--exact", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"]);
    const installed = resolve();
    await run(installed, ["version"]);
    log(`[rclone] Ready: ${installed}`);
    return installed;
  } catch (error) {
    throw new Error(`rclone 자동 설치 실패: ${error.message}. 관리자 터미널에서 winget install --id Rclone.Rclone --exact 실행 후 배포를 다시 시도하세요.`);
  }
}

// Only full Drive folder links are accepted — raw IDs and local paths are not upload targets.
export function parseDriveFolderId(value) {
  const match = /^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([\w-]+)/.exec(String(value || "").trim());
  return match ? match[1] : null;
}