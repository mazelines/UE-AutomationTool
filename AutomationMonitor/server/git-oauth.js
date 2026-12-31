import crypto from "node:crypto";

// Web-page OAuth flows: GitHub uses the device flow (user enters a code on github.com),
// GitLab/Gitea use authorization code + PKCE with a loopback callback on this server.
// Completion stores the token through gitAuth.store so server git operations pick it up.
const PROVIDERS = {
  github: { kind: "device", defaultHost: "github.com" },
  gitlab: {
    kind: "code", defaultHost: "gitlab.com",
    authorize: "/oauth/authorize", token: "/oauth/token", user: "/api/v4/user",
    scope: "read_user read_repository write_repository", userField: "username"
  },
  gitea: {
    kind: "code", defaultHost: "",
    authorize: "/login/oauth/authorize", token: "/login/oauth/access_token", user: "/api/v1/user",
    scope: "read:user read:repository write:repository", userField: "login"
  }
};

const b64url = (buffer) => buffer.toString("base64url");

export function createGitOAuth({ port, loadConfig, saveConfig, storeCredential, fetchImpl = fetch, now = Date.now, log = async () => {} }) {
  const pending = new Map();

  const base = (provider, host) => `https://${host}`;

  async function readConfig() {
    const config = await loadConfig();
    return config && typeof config === "object" ? config : {};
  }

  async function getConfig() {
    const config = await readConfig();
    const out = {};
    for (const id of Object.keys(PROVIDERS)) {
      out[id] = { clientId: config[id]?.clientId || "", host: config[id]?.host || PROVIDERS[id].defaultHost };
    }
    return out;
  }

  async function setConfig(provider, { clientId, host } = {}) {
    if (!PROVIDERS[provider]) return { ok: false, error: `Unknown provider: ${provider}` };
    const id = String(clientId || "").trim();
    if (!id) return { ok: false, error: "OAuth Client ID를 입력하세요." };
    const normalizedHost = String(host || PROVIDERS[provider].defaultHost || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
    if (!/^[a-z0-9.-]+(:\d+)?$/.test(normalizedHost)) return { ok: false, error: "호스트 주소가 올바르지 않습니다." };
    if (provider === "gitea" && !normalizedHost) return { ok: false, error: "Gitea 호스트 주소를 입력하세요." };
    const config = await readConfig();
    config[provider] = { clientId: id, host: normalizedHost };
    await saveConfig(config);
    return { ok: true, provider };
  }

  async function fetchJson(url, options) {
    const res = await fetchImpl(url, { ...options, headers: { Accept: "application/json", ...(options?.headers || {}) } });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  }

  async function finishWithToken(provider, host, token) {
    const spec = PROVIDERS[provider];
    const userUrl = provider === "github" ? "https://api.github.com/user" : `${base(provider, host)}${spec.user}`;
    const { json } = await fetchJson(userUrl, { headers: { Authorization: `Bearer ${token}` } });
    const username = json?.[spec.userField || "login"] || json?.login || json?.username;
    if (!username) throw new Error("사용자 이름을 조회하지 못했습니다.");
    const stored = await storeCredential({ host, username, token });
    if (!stored.ok) throw new Error(stored.error);
    await log(`Git OAuth completed: ${provider} (${host}) as ${username}`);
    return username;
  }

  async function pollDevice(provider, session) {
    if (session.phase !== "pending") return;
    if (now() > session.expiresAt) {
      session.phase = "error";
      session.error = "인증 시간이 만료되었습니다. 다시 시작하세요.";
      return;
    }
    const { json } = await fetchJson("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: session.clientId, device_code: session.deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" })
    });
    if (json?.access_token) {
      try {
        session.username = await finishWithToken(provider, "github.com", json.access_token);
        session.phase = "done";
      } catch (error) {
        session.phase = "error";
        session.error = error.message;
      }
      return;
    }
    if (json?.error === "authorization_pending" || json?.error === "slow_down") {
      if (json.error === "slow_down") session.interval += 5;
      session.timer = setTimeout(() => pollDevice(provider, session), session.interval * 1000);
      return;
    }
    session.phase = "error";
    session.error = json?.error_description || json?.error || "GitHub 인증이 거부되었습니다.";
  }

  async function start(provider) {
    if (!PROVIDERS[provider]) return { ok: false, error: `Unknown provider: ${provider}` };
    const existing = pending.get(provider);
    if (existing?.phase === "pending") return { ok: false, error: "인증이 이미 진행 중입니다. 웹 페이지에서 완료하거나 취소 후 다시 시작하세요." };
    const config = (await readConfig())[provider];
    const clientId = config?.clientId;
    if (!clientId) return { ok: false, error: "먼저 OAuth Client ID를 저장하세요. (제공자별 OAuth 앱 1회 등록 필요)" };
    const host = config?.host || PROVIDERS[provider].defaultHost;
    if (!host) return { ok: false, error: "호스트 주소를 먼저 저장하세요." };

    if (PROVIDERS[provider].kind === "device") {
      const { json } = await fetchJson("https://github.com/login/device/code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: clientId, scope: "repo read:org" })
      });
      if (!json?.device_code) return { ok: false, error: json?.error_description || "GitHub device code 요청이 실패했습니다." };
      const session = {
        kind: "device", phase: "pending", clientId,
        deviceCode: json.device_code, userCode: json.user_code, verificationUrl: json.verification_uri,
        interval: json.interval ?? 5, expiresAt: now() + (json.expires_in || 900) * 1000
      };
      pending.set(provider, session);
      session.timer = setTimeout(() => pollDevice(provider, session), session.interval * 1000);
      return { ok: true, mode: "device", userCode: session.userCode, verificationUrl: session.verificationUrl };
    }

    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
    const state = crypto.randomBytes(16).toString("hex");
    const redirectUri = `http://127.0.0.1:${port}/api/git-auth/oauth/callback/${provider}`;
    const spec = PROVIDERS[provider];
    const authorizeUrl = `${base(provider, host)}${spec.authorize}?` + new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: "code", state,
      code_challenge: challenge, code_challenge_method: "S256", scope: spec.scope
    }).toString();
    pending.set(provider, { kind: "code", phase: "pending", state, verifier, host, redirectUri, clientId, authorizeUrl, expiresAt: now() + 10 * 60 * 1000 });
    return { ok: true, mode: "authorize", authorizeUrl };
  }

  async function callback(provider, query) {
    const session = pending.get(provider);
    const fail = (message) => ({ ok: false, error: message });
    if (!session || session.kind !== "code") return fail("진행 중인 인증이 없습니다.");
    if (now() > session.expiresAt) { session.phase = "error"; session.error = "인증 시간이 만료되었습니다."; return fail(session.error); }
    if (query.error) { session.phase = "error"; session.error = query.error_description || query.error; return fail(session.error); }
    if (!query.state || query.state !== session.state) return fail("state가 일치하지 않습니다.");
    if (!query.code) return fail("code가 없습니다.");
    const spec = PROVIDERS[provider];
    const { json } = await fetchJson(`${base(provider, session.host)}${spec.token}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id: session.clientId, code: query.code,
        redirect_uri: session.redirectUri, code_verifier: session.verifier
      }).toString()
    });
    if (!json?.access_token) {
      session.phase = "error";
      session.error = json?.error_description || json?.error || "토큰 교환이 실패했습니다.";
      return fail(session.error);
    }
    try {
      session.username = await finishWithToken(provider, session.host, json.access_token);
      session.phase = "done";
      return { ok: true };
    } catch (error) {
      session.phase = "error";
      session.error = error.message;
      return fail(error.message);
    }
  }

  function getState(provider) {
    const session = pending.get(provider);
    if (!session) return { phase: "idle" };
    if (session.phase === "pending" && now() > session.expiresAt) {
      session.phase = "error";
      session.error = "인증 시간이 만료되었습니다. 다시 시작하세요.";
    }
    return {
      phase: session.phase, userCode: session.userCode, verificationUrl: session.verificationUrl,
      authorizeUrl: session.authorizeUrl, username: session.username, error: session.error
    };
  }

  function cancel(provider) {
    const session = pending.get(provider);
    if (session?.timer) clearTimeout(session.timer);
    pending.delete(provider);
    return { ok: true };
  }

  return { getConfig, setConfig, start, callback, getState, cancel };
}