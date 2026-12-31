import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);

// Non-admin is the default so a fresh clone runs without UAC friction. Only scheduled-task
// registration and winget tool auto-install actually need elevation; those fail with
// actionable errors at call time. Set UE6_MONITOR_REQUIRE_ADMIN=1 to restore the hard gate.
export async function requireAdministrator({ platform = process.platform, run = execute,
  requireAdmin = /^(1|true)$/i.test(process.env.UE6_MONITOR_REQUIRE_ADMIN || ""),
  warn = console.warn
} = {}) {
  if (platform !== "win32") throw new Error("UE-AutomationTool server requires Windows.");
  const script = "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)";
  let isAdmin = false;
  try {
    const { stdout } = await run("powershell.exe", ["-NoProfile", "-Command", script], { windowsHide: true });
    isAdmin = stdout.trim().toLowerCase() === "true";
  } catch (error) {
    if (requireAdmin) throw error;
    warn(`[admin] Permission probe failed (${error.message}); continuing without administrator privileges.`);
    return;
  }
  if (isAdmin) return;
  if (requireAdmin) {
    throw new Error("Administrator permission required (UE6_MONITOR_REQUIRE_ADMIN=1). Run Start-Dev.cmd or Start-Prod.cmd and approve the UAC prompt, or open an administrator terminal before running npm.");
  }
  warn("[admin] Running without administrator privileges. Scheduled task registration and winget tool auto-install may fail; run the launcher elevated for those.");
}