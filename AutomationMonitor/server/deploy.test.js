import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createDeployManager, resolveSevenZip } from "./deploy.js";
import { parseDriveFolderId } from "./rclone.js";

test("detects 7-Zip installed after the server started", () => {
  let installed = false;
  const exists = () => installed;
  assert.equal(resolveSevenZip(exists), "7z");
  installed = true;
  assert.match(resolveSevenZip(exists), /7-Zip[\\/]7z.exe$/);
});

test("accepts Drive folder links only, not raw IDs or local paths", () => {
  assert.equal(parseDriveFolderId("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp"), "1AbCdEfGhIjKlMnOp");
  assert.equal(parseDriveFolderId("https://drive.google.com/drive/u/0/folders/1AbCdEfGhIjKlMnOp?usp=sharing"), "1AbCdEfGhIjKlMnOp");
  assert.equal(parseDriveFolderId("1AbCdEfGhIjKlMnOp"), null);
  assert.equal(parseDriveFolderId("G:\\내 드라이브\\PublicShare\\UnrealEngine6"), null);
  assert.equal(parseDriveFolderId(""), null);
});

const FOLDER_LINK = "https://drive.google.com/drive/folders/1TestFolderAbCdEf";
const FOLDER_ID = "1TestFolderAbCdEf";

async function fixture(t, { notify, notes = true, compressionFails = false, uploadFails = false, legacyPath = false, missingRemote = false, installFails = false, uploaderInstallFails = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ue-deploy-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const logs = path.join(root, "logs");
  const output = path.join(root, "engine");
  const cloud = path.join(root, "cloud");
  await fs.mkdir(logs);
  await fs.mkdir(output);
  await fs.mkdir(cloud);
  await fs.mkdir(path.join(output, "Engine", "Build"), { recursive: true });
  await fs.writeFile(path.join(output, "Engine", "Build", "InstalledBuild.txt"), "fixture");
  const timestamp = "20261005-123456";
  await fs.writeFile(path.join(logs, `build_summary_${timestamp}.txt`), `  Status: SUCCESS\n  Timestamp: ${timestamp}\n  Version: 6\n`);
  if (notes) await fs.writeFile(path.join(logs, `releasseNote_${timestamp}.md`), "Merged commits:\n한글 수정 사항");
  const state = { deployHistory: [] };
  const calls = [];
  const manager = createDeployManager({
    notify,
    repoRoot: root, monitorLogRoot: logs,
    store: { load: async () => state, save: async () => {} },
    getTargets: async () => [{ id: "gdrive", real: true, path: legacyPath ? "G:\\내 드라이브\\PublicShare\\UnrealEngine6" : FOLDER_LINK }],
    getAutoDeploy: async () => ({ enabled: true, targetId: "gdrive" }),
    getFormat: async () => "zip",
    getInstallConfig: async () => ({ Paths: { LogDirectory: logs, OutputDirectory: output } }),
    appendMonitorLog: async () => {}, machineUser: "test", getOutputBytes: () => 0,
    ensureCompressor: async () => { if (installFails) throw new Error("7-Zip installation failed"); return "7z"; },
    ensureUploader: async () => { if (uploaderInstallFails) throw new Error("rclone installation failed"); return "rclone"; },
    runTool: async () => ({ stdout: missingRemote ? "other:\n" : "gdrive:\n" }),
    spawnProcess(command, args) {
      calls.push({ command, args });
      const child = new EventEmitter();
      child.pid = calls.length;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setTimeout(async () => {
        if (command === "rclone") {
          if (uploadFails === "disabled") child.stderr.emit("data", Buffer.from("403 SERVICE_DISABLED"));
          if (!uploadFails) {
            for (const name of await fs.readdir(args[1])) await fs.copyFile(path.join(args[1], name), path.join(cloud, name));
          }
          child.emit("close", uploadFails ? 1 : 0);
        } else {
          if (!compressionFails) await fs.writeFile(args[6], "archive");
          child.emit("close", compressionFails ? 1 : 0);
        }
      }, 10);
      return child;
    }
  });
  const wait = async () => {
    for (let attempt = 0; attempt < 200 && manager.getActive(); attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(manager.getActive(), null);
  };
  return { manager, state, calls, wait, logs, cloud };
}

test("compression uses the recorded Windows installation and excludes the legacy parent", async (t) => {
  const f = await fixture(t);
  const parent = (await f.manager.listArtifacts())[0].path;
  const windows = path.join(parent, "Windows");
  await fs.mkdir(path.join(windows, "Engine", "Build"), { recursive: true });
  await fs.writeFile(path.join(windows, "Engine", "Build", "InstalledBuild.txt"), "new-build");
  await fs.appendFile(path.join(f.logs, "build_summary_20261005-123456.txt"), `  Output: ${windows}\n`);
  assert.equal((await f.manager.listArtifacts())[0].path, windows);
  assert.equal((await f.manager.startDeploy({ targetId: "gdrive" })).ok, true);
  assert.equal(f.calls[0].args.at(-1), path.join(windows, "*"));
  await f.wait();
});

test("artifact readiness updates only after release notes finish and then permits deployment", async (t) => {
  const f = await fixture(t, { notes: false });
  const artifact = (await f.manager.listArtifacts()).find((item) => item.current);
  assert.equal(artifact.releaseNotesExists, false);
  assert.equal((await f.manager.startDeploy({ targetId: "gdrive" })).ok, false);
  await fs.writeFile(artifact.releaseNotesPath + ".partial", "completed notes");
  assert.equal((await f.manager.listArtifacts())[0].releaseNotesExists, false);
  await fs.rename(artifact.releaseNotesPath + ".partial", artifact.releaseNotesPath);
  assert.equal((await f.manager.listArtifacts())[0].releaseNotesExists, true);
  assert.equal((await f.manager.startDeploy({ targetId: "gdrive" })).ok, true);
  await f.wait();
  assert.equal(f.state.deployHistory[0].ok, true);
});

test("uploads archive and UTF-8 notes to the cloud folder, deletes local staging, deploys once", async (t) => {
  const f = await fixture(t);
  await f.manager.checkAutoDeploy();
  await f.wait();
  assert.equal(f.state.deployHistory[0].ok, true);
  assert.deepEqual((await fs.readdir(f.cloud)).sort(), ["Engine-20261005-123456.zip", "releasseNote_20261005-123456.md"]);
  assert.equal(await fs.readFile(path.join(f.cloud, "releasseNote_20261005-123456.md"), "utf8"), "Merged commits:\n한글 수정 사항");
  assert.equal(f.state.deployHistory[0].delivery, "cloud-upload");
  assert.equal(f.state.deployHistory[0].destination, `gdrive:${FOLDER_ID}/Engine-20261005-123456.zip`);
  const upload = f.calls.find((call) => call.command === "rclone");
  assert.equal(upload.args[0], "copy");
  assert.equal(upload.args[2], "gdrive:");
  assert.equal(upload.args[upload.args.indexOf("--drive-root-folder-id") + 1], FOLDER_ID);
  assert.equal((await fs.readdir(f.logs)).some((name) => name.startsWith("gdrive-")), false);
  await f.manager.checkAutoDeploy();
  assert.equal(f.calls.length, 2);
});

test("Drive API guidance on disabled service and no email on failure", async t => {
  let calls = 0;
  const f = await fixture(t, { uploadFails: "disabled", notify: async () => calls++ });
  await f.manager.startDeploy({targetId:"gdrive"});
  await f.wait();
  assert.match(f.state.deployHistory[0].error, /Google Drive API/);
  assert.equal(calls, 0);
});

test("manual and automatic upload notify after success; mail failure preserves deployment", async t => {
  for (const auto of [false, true]) {
    let calls = 0;
    const f = await fixture(t, { notify: async (root, entry) => {
      calls++;
      assert.equal(entry.ok, true);
      if (auto) throw new Error("mail unavailable");
      return "sent";
    } });
    if (auto) await f.manager.checkAutoDeploy();
    else await f.manager.startDeploy({targetId:"gdrive"});
    await f.wait();
    assert.equal(calls, 1);
    assert.equal(f.state.deployHistory[0].ok, true);
    assert.equal(f.state.deployHistory[0].mail, auto ? "failed" : "sent");
  }
});

test("compression failure is recorded and uploads nothing", async (t) => {
  const f = await fixture(t, { compressionFails: true });
  assert.equal((await f.manager.startDeploy({ targetId: "gdrive" })).ok, true);
  await f.wait();
  assert.equal(f.state.deployHistory[0].ok, false);
  assert.deepEqual(await fs.readdir(f.cloud), []);
  assert.equal(f.calls.length, 1);
  assert.equal((await fs.readdir(f.logs)).some((name) => name.startsWith("gdrive-")), false);
});

test("upload failure is recorded and local staging is still deleted", async (t) => {
  const f = await fixture(t, { uploadFails: true });
  assert.equal((await f.manager.startDeploy({ targetId: "gdrive" })).ok, true);
  await f.wait();
  assert.equal(f.state.deployHistory[0].ok, false);
  assert.match(f.state.deployHistory[0].error, /rclone code 1/);
  assert.deepEqual(await fs.readdir(f.cloud), []);
  assert.equal((await fs.readdir(f.logs)).some((name) => name.startsWith("gdrive-")), false);
});

test("legacy TXT notes remain deployable and Markdown takes precedence", async (t) => {
  const f = await fixture(t);
  const stem = path.join(f.logs, "releasseNote_20261005-123456");
  await fs.rename(`${stem}.md`, `${stem}.txt`);
  assert.equal((await f.manager.listArtifacts())[0].releaseNotesPath, `${stem}.txt`);
  await fs.writeFile(`${stem}.md`, "# Markdown release notes");
  assert.equal((await f.manager.listArtifacts())[0].releaseNotesPath, `${stem}.md`);
});

test("installer failure releases deployment lock and does not create staging", async (t) => {
  const f = await fixture(t, { installFails: true });
  const result = await f.manager.startDeploy({ targetId: "gdrive" });
  assert.equal(result.ok, false);
  assert.match(result.error, /installation failed/);
  assert.equal(f.manager.getActive(), null);
  assert.equal(f.calls.length, 0);
  assert.equal((await fs.readdir(f.logs)).some((name) => name.startsWith("gdrive-")), false);
});

test("rclone installer failure releases deployment lock before compression", async (t) => {
  const f = await fixture(t, { uploaderInstallFails: true });
  const result = await f.manager.startDeploy({ targetId: "gdrive" });
  assert.equal(result.ok, false);
  assert.match(result.error, /rclone installation failed/);
  assert.equal(f.manager.getActive(), null);
  assert.equal(f.calls.length, 0);
});

test("legacy local sync-folder path fails before compression and asks for a folder link", async (t) => {
  const f = await fixture(t, { legacyPath: true });
  const result = await f.manager.startDeploy({ targetId: "gdrive" });
  assert.equal(result.ok, false);
  assert.match(result.error, /폴더 링크/);
  assert.equal(f.manager.getActive(), null);
  assert.equal(f.calls.length, 0);
});

test("missing gdrive remote fails before compression with setup guidance", async (t) => {
  const f = await fixture(t, { missingRemote: true });
  const result = await f.manager.startDeploy({ targetId: "gdrive" });
  assert.equal(result.ok, false);
  assert.match(result.error, /rclone config/);
  assert.equal(f.manager.getActive(), null);
  assert.equal(f.calls.length, 0);
});

test("waits for notes without consuming the auto-deploy attempt", async (t) => {
  const f = await fixture(t, { notes: false });
  await f.manager.checkAutoDeploy();
  assert.equal(f.state.lastAutoDeploy, undefined);
  assert.equal((await f.manager.startDeploy({ targetId: "gdrive" })).ok, false);
  assert.equal(f.manager.getActive(), null);
  assert.equal(f.calls.length, 0);
});
