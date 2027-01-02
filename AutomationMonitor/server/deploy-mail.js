import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { exchange, readGrant } from "./gmail-auth.js";

const hash = value => createHash("sha256").update(value).digest("hex");
const directory = root => path.join(process.env.LOCALAPPDATA, "UE-AutomationTool", "deploy-mail", hash(path.resolve(root).toLowerCase()));

export function validAddress(value) {
  return typeof value === "string" && value.length <= 254 &&
    /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(value);
}

export async function setRecipient(root, email) {
  if (email !== "" && !validAddress(email)) throw new Error("올바른 수신 이메일 주소를 입력하세요.");
  const dir = directory(root);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "recipient.txt"), email, "utf8");
}

export async function getRecipient(root) {
  try { return (await fs.readFile(path.join(directory(root), "recipient.txt"), "utf8")).trim(); }
  catch (e) { if (e.code === "ENOENT") return ""; throw e; }
}

export function buildMessage(to, entry) {
  if (!validAddress(to)) throw new Error("Invalid recipient");
  const build = entry.action.replace(/^(?:Auto-deployed|Deployed) /, "");
  const filename = entry.destination.split("/").at(-1);
  const date = new Date(entry.at).toLocaleString("ko-KR", {timeZone:"Asia/Seoul"});
  const subject = Buffer.from("[Mazeline] UE 배포 완료 · " + build).toString("base64");
  const body = ["Google Drive에 엔진 빌드 업로드를 완료했습니다.", "", "빌드  " + build,
    "파일  " + filename, "완료  " + date + " (KST)"].join("\r\n");
  return Buffer.from(["To: " + to, "Subject: =?UTF-8?B?" + subject + "?=", "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "",
    Buffer.from(body).toString("base64")].join("\r\n")).toString("base64url");
}

async function send(raw) {
  const grant = await readGrant();
  const token = await exchange({...grant, grant_type:"refresh_token"});
  const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method:"POST", headers:{ Authorization:"Bearer " + token.access_token, "Content-Type":"application/json" },
    body:JSON.stringify({raw}), signal:AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new Error("Gmail HTTP " + response.status);
  return (await response.json()).id;
}

export async function notifyDrive(root, entry, deliver = send) {
  if (!entry.ok || entry.targetId !== "gdrive" || entry.delivery !== "cloud-upload") return "skipped";
  const to = await getRecipient(root);
  if (!to) return "disabled";
  const raw = buildMessage(to, entry);
  const receipt = path.join(directory(root), hash(entry.at + entry.destination) + ".json");
  try { await fs.writeFile(receipt, JSON.stringify({state:"sending",at:entry.at}), {flag:"wx"}); }
  catch (e) { if (e.code === "EEXIST") return "duplicate"; throw e; }
  try {
    const id = await deliver(raw);
    await fs.writeFile(receipt, JSON.stringify({state:"sent",at:entry.at,id}));
    return "sent";
  } catch (e) {
    await fs.writeFile(receipt, JSON.stringify({state:"failed",at:entry.at}));
    throw e;
  }
}
