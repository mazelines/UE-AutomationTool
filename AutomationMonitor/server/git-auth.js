import { spawn } from "node:child_process";

// execFile's `input` option never delivers stdin to git on this host (hangs until timeout),
// so credential operations write stdin through an explicit spawn pipe instead.
function runGitStdin(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" } });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("git credential operation timed out"));
    }, options.timeout || 10 * 1000);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve({ stdout, stderr });
      const error = new Error(`git ${args.join(" ")} failed with exit code ${code}`);
      error.code = code;
      error.stderr = stderr;
      reject(error);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input || "");
  });
}

// Use the server account’s configured Git helpers.
export function createGitAuth({
  // No windowsHide here: hidden-console children on this host never receive piped stdin,
  // which hangs `credential fill/approve`. These calls need no console of their own.
  run = runGitStdin,
  openWindow = (command) => {
    const child = spawn("cmd.exe", ["/c", command], { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();
  }
} = {}) {
  function normalizeHost(value) {
    const text = String(value || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    return /^[A-Za-z0-9.-]+(:\d+)?$/.test(text) ? text.toLowerCase() : null;
  }

  async function check(host) {
    const normalized = normalizeHost(host);
    if (!normalized) return { ok: false, error: "호스트 이름이 올바르지 않습니다." };
    try {
      const { stdout } = await run(["-c", "credential.interactive=false", "credential", "fill"], { input: `protocol=https\nhost=${normalized}\n\n` });
      return { ok: /^password=/m.test(stdout), host: normalized };
    } catch {
      return { ok: false, host: normalized };
    }
  }

  async function store({ host, username, token } = {}) {
    const normalized = normalizeHost(host);
    if (!normalized) return { ok: false, error: "호스트 주소를 입력하세요 (예: github.com, gitlab.com, gitea.example.com)." };
    const user = String(username || "").trim();
    const secret = String(token || "");
    if (!user || !secret) return { ok: false, error: "사용자 이름과 토큰(또는 비밀번호)을 입력하세요." };
    if (/[\r\n]/.test(user) || /[\r\n]/.test(secret)) return { ok: false, error: "입력값에 줄바꿈이 포함될 수 없습니다." };
    try {
      await run(["credential", "approve"], { input: `protocol=https\nhost=${normalized}\nusername=${user}\npassword=${secret}\n\n` });
      return { ok: true, host: normalized };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  function openGitHubLogin() {
    openWindow("title GitHub 인증 && git credential-manager github login --browser & echo. & echo 로그인 결과를 확인한 후 이 창을 닫으세요. & pause");
    return { ok: true, message: "GitHub 인증 창을 열었습니다. 브라우저에서 로그인을 완료하세요." };
  }

  return { check, store, openGitHubLogin, normalizeHost };
}