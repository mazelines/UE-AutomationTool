import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs/promises";

const file = () => path.join(process.env.LOCALAPPDATA, "UE-AutomationTool", "gmail-send.dpapi");

function protect(input, encrypt) {
  const command = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $bytes=[Convert]::FromBase64String([Console]::ReadLine()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::" +
    (encrypt ? "Protect" : "Unprotect") + "($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))";
  return new Promise((resolve,reject) => {
    const child = spawn("powershell.exe", ["-NoProfile","-NonInteractive","-Command",command], {windowsHide:true,timeout:15000});
    let data = "";
    child.stdout.on("data", b => data += b);
    child.stderr.resume();
    child.on("error",reject);
    child.stdin.on("error",reject);
    child.on("close", code => code === 0 && data.trim() ? resolve(Buffer.from(data.trim(),"base64")) : reject(new Error("Windows DPAPI failed")));
    child.stdin.end(Buffer.from(input).toString("base64")+"\n");
  });
}

export async function saveGrant(grant) {
  await fs.mkdir(path.dirname(file()),{recursive:true});
  const encrypted = await protect(JSON.stringify(grant),true);
  await fs.writeFile(file()+".tmp",encrypted);
  await fs.rename(file()+".tmp",file());
}
export async function readGrant() {
  return JSON.parse((await protect(await fs.readFile(file()),false)).toString());
}
export async function exchange(params) {
  const res = await fetch("https://oauth2.googleapis.com/token",{method:"POST",body:new URLSearchParams(params),signal:AbortSignal.timeout(20000)});
  if(!res.ok) throw new Error("OAuth HTTP "+res.status);
  return res.json();
}
