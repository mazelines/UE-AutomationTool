import React, { useEffect, useRef, useState } from "react";
import { api } from "./api.js";
import { Toast, DirPicker, EmptyState } from "./components.jsx";
import {
  IconLogo, IconOverview, IconPipeline, IconDeploy, IconLogs, IconBell, IconSpark,
  IconRepoTree, IconBranch, IconSun, IconMoon
} from "./icons.jsx";
import OverviewView from "./views/Overview.jsx";
import BranchHistory from "./views/BranchHistory.jsx";
import RunPipelineView from "./views/RunPipeline.jsx";
import DeployView from "./views/Deploy.jsx";
import LogsView from "./views/Logs.jsx";
import AlertsView from "./views/Alerts.jsx";
import AIDiagnosticsView from "./views/AIDiagnostics.jsx";

const themeStorageKey = "ue6-monitor-theme";

const defaultOptions = {
  builtDirectory: "",
  at: "02:00",
  skipSetup: false,
  skipGenerateProjectFiles: false,
  skipUpstreamSync: false,
  skipPushOrigin: false,
  noDdc: true,
  allowMergeCommit: true
};

const NAV = [
  { id: "overview", label: "Overview", Icon: IconOverview },
  { id: "history", label: "Branch History", Icon: IconBranch },
  { id: "pipeline", label: "Run & Pipeline", Icon: IconPipeline },
  { id: "deploy", label: "Deploy", Icon: IconDeploy },
  { id: "logs", label: "Logs", Icon: IconLogs },
  { id: "ai", label: "AI Diagnostics", Icon: IconSpark },
  { id: "alerts", label: "Alerts", Icon: IconBell }
];

// Repo registry lives server-side (AutomationMonitor/repos.json); this modal is the only
// place that reads/writes it — add, activate, or drop a locally cloned UE repo.
function RepoModal({ repos, activeId, isRunning, clone, onClose, onActivate, onAdd, onRemove, onClone }) {
  const [name, setName] = useState("");
  const [pathValue, setPathValue] = useState("");
  const [browsing, setBrowsing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState("register");
  const [cloneParent, setCloneParent] = useState("");
  const [cloneDirName, setCloneDirName] = useState("ue6-main");
  const [authProvider, setAuthProvider] = useState("github");
  const [authHost, setAuthHost] = useState("");
  const [authUser, setAuthUser] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [authStatus, setAuthStatus] = useState(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [oauthCfg, setOauthCfg] = useState(null);
  const [oauthState, setOauthState] = useState(null);
  const [oauthBusy, setOauthBusy] = useState(false);
  const inputStyle = {
    border: "1px solid var(--border)", background: "var(--surface)",
    color: "var(--text)", borderRadius: 7, padding: "7px 9px", outline: "none"
  };
  const cloneActive = clone?.active;

  async function submitAdd() {
    if (!pathValue.trim() || busy) return;
    setBusy(true);
    try {
      if (await onAdd(name, pathValue)) { setName(""); setPathValue(""); }
    } finally {
      setBusy(false);
    }
  }

  const clonePath = cloneParent.trim() && cloneDirName.trim()
    ? `${cloneParent.trim().replace(/[\\/]+$/, "")}\\${cloneDirName.trim()}`
    : "";

  async function submitClone() {
    if (!clonePath || busy || cloneActive) return;
    if (/[\\/:*?"<>|]/.test(cloneDirName.trim()) || cloneDirName.trim() === "." || cloneDirName.trim() === "..") return;
    setBusy(true);
    try {
      await onClone({ path: clonePath });
    } finally {
      setBusy(false);
    }
  }

  async function cancelClone() {
    setBusy(true);
    try {
      await api("/api/repos/clone/cancel", { method: "POST", body: "{}" });
    } finally {
      setBusy(false);
    }
  }

  const authDefaultHost = authProvider === "github" ? "github.com" : authProvider === "gitlab" ? "gitlab.com" : "";
  const authCheckHost = authProvider === "gitea" ? authHost : authDefaultHost;

  async function refreshAuthStatus(host) {
    const target = host ?? authCheckHost;
    if (!target) { setAuthStatus(null); return; }
    try {
      setAuthStatus(await api(`/api/git-auth/status?host=${encodeURIComponent(target)}`));
    } catch {
      setAuthStatus({ ok: false });
    }
  }

  useEffect(() => {
    if (mode !== "auth") return;
    refreshAuthStatus();
    const timer = setInterval(() => refreshAuthStatus(), 10000);
    return () => clearInterval(timer);
  }, [mode, authProvider, authHost]);

  async function refreshOAuth() {
    try {
      const [cfg, st] = await Promise.all([
        api("/api/git-auth/oauth/config"),
        api(`/api/git-auth/oauth/state?provider=${authProvider}`)
      ]);
      setOauthCfg(cfg);
      setOauthState(st);
    } catch {}
  }

  useEffect(() => {
    if (mode !== "auth") return;
    refreshOAuth();
    const timer = setInterval(() => {
      refreshOAuth();
    }, 3000);
    return () => clearInterval(timer);
  }, [mode, authProvider]);

  async function saveOAuthConfig() {
    if (oauthBusy) return;
    setOauthBusy(true);
    try {
      const cfg = oauthCfg?.[authProvider] || {};
      const result = await api("/api/git-auth/oauth/config", { method: "POST", body: JSON.stringify({ provider: authProvider, clientId: cfg.clientId, host: cfg.host }) });
      if (result?.ok) await refreshOAuth();
    } finally {
      setOauthBusy(false);
    }
  }

  async function startOAuth() {
    if (oauthBusy) return;
    setOauthBusy(true);
    try {
      const result = await api("/api/git-auth/oauth/start", { method: "POST", body: JSON.stringify({ provider: authProvider }) });
      if (result?.ok) {
        if (result.mode === "device") window.open(result.verificationUrl, "_blank");
        else window.open(result.authorizeUrl, "_blank");
        await refreshOAuth();
      }
    } finally {
      setOauthBusy(false);
    }
  }

  async function cancelOAuth() {
    setOauthBusy(true);
    try {
      await api("/api/git-auth/oauth/cancel", { method: "POST", body: JSON.stringify({ provider: authProvider }) });
      await refreshOAuth();
    } finally {
      setOauthBusy(false);
    }
  }

  async function openGitHubLogin() {
    setAuthBusy(true);
    try {
      const result = await api("/api/git-auth/github", { method: "POST", body: "{}" });
      if (result?.ok) setTimeout(() => refreshAuthStatus(), 5000);
    } finally {
      setAuthBusy(false);
    }
  }

  async function storeCredential() {
    const host = authProvider === "github" ? "github.com" : authHost;
    if (!host.trim() || !authUser.trim() || !authToken || authBusy) return;
    setAuthBusy(true);
    try {
      const result = await api("/api/git-auth/store", { method: "POST", body: JSON.stringify({ host, username: authUser, token: authToken }) });
      if (result?.ok) { setAuthToken(""); await refreshAuthStatus(result.host); }
    } finally {
      setAuthBusy(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(event) => event.stopPropagation()} style={{ width: 560 }}>
        <div className="modal-head">
          <b>저장소 관리</b>
          <button className="btn tiny" onClick={onClose}>닫기</button>
        </div>
        <div style={{ padding: "12px 16px", display: "flex", flexDirection: "column", gap: 9, maxHeight: "42vh", overflowY: "auto" }}>
          {repos.length === 0 && <div className="browse-empty">등록된 저장소가 없습니다. 이미 클론한 저장소는 "기존 저장소 등록" 탭에서 경로만 등록하면 됩니다. 새로 클론하려면 "새로 클론" 탭에서 클론 경로와 브랜치만 지정하세요.</div>}
          {repos.map((repo) => (
            <div
              key={repo.id}
              style={{
                border: `1px solid ${repo.id === activeId ? "var(--accent)" : "var(--border)"}`,
                borderRadius: 10, padding: "10px 12px", display: "flex", alignItems: "center", gap: 10
              }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, display: "flex", alignItems: "center", gap: 7 }}>
                  {repo.name}
                  {repo.id === activeId && <span className="tag-pill accent">ACTIVE</span>}
                </div>
                <div className="cell-mono" style={{ fontSize: 11.5, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {repo.path}
                </div>
              </div>
              {repo.id !== activeId && (
                <button className="btn tiny" disabled={isRunning} onClick={() => onActivate(repo.id)}>선택</button>
              )}
              <button className="btn tiny" disabled={isRunning} onClick={() => onRemove(repo.id)}>삭제</button>
            </div>
          ))}
        </div>
        <div className="modal-foot" style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="btn sm"
              style={mode === "register" ? { background: "var(--accent)", color: "#fff", flex: 1 } : { flex: 1 }}
              onClick={() => setMode("register")}
            >기존 저장소 등록</button>
            <button
              className="btn sm"
              style={mode === "clone" ? { background: "var(--accent)", color: "#fff", flex: 1 } : { flex: 1 }}
              onClick={() => setMode("clone")}
            >새로 클론</button>
            <button
              className="btn sm"
              style={mode === "auth" ? { background: "var(--accent)", color: "#fff", flex: 1 } : { flex: 1 }}
              onClick={() => setMode("auth")}
            >Git 인증</button>
          </div>
          {mode === "register" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ fontSize: 11, color: "var(--text-mute)" }}>이미 클론된 저장소(.git 있음)의 경로만 등록합니다.</div>
              <div style={{ display: "flex", gap: 8 }}>
                <input placeholder="이름 (선택)" value={name} onChange={(event) => setName(event.target.value)} style={{ ...inputStyle, flex: "0 0 140px" }} />
                <input
                  placeholder="기존 클론 경로 · 예: F:\UnrealEngine\ue6-main"
                  value={pathValue}
                  onChange={(event) => setPathValue(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Enter") submitAdd(); }}
                  style={{ ...inputStyle, flex: 1, fontFamily: "var(--font-mono)" }}
                />
                <button className="btn sm" onClick={() => setBrowsing("add")}>찾아보기</button>
              </div>
              <button className="btn accent sm" disabled={busy || !pathValue.trim()} onClick={submitAdd}>저장소 추가</button>
            </div>
          ) : mode === "clone" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ fontSize: 11, color: "var(--text-mute)" }}>클론할 상위 디렉토리와 폴더 이름만 지정하면 됩니다. EpicGames/UnrealEngine의 ue6-main 단일 브랜치로 클론·등록·선택하며, 이후 빌드 사이에 항상 원격 브랜치 위로 리베이스가 유지됩니다.</div>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  placeholder="상위 디렉토리 · 예: F:\UnrealEngine"
                  value={cloneParent}
                  onChange={(event) => setCloneParent(event.target.value)}
                  style={{ ...inputStyle, flex: 1, fontFamily: "var(--font-mono)" }}
                />
                <button className="btn sm" onClick={() => setBrowsing("clone")}>찾아보기</button>
              </div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <div style={{ flex: "0 0 70px", fontSize: 11.5, color: "var(--text-dim)" }}>폴더 이름</div>
                <input
                  placeholder="ue6-main"
                  value={cloneDirName}
                  onChange={(event) => setCloneDirName(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Enter") submitClone(); }}
                  style={{ ...inputStyle, flex: "0 0 180px", fontFamily: "var(--font-mono)" }}
                />
                {clonePath && <div className="cell-mono" style={{ fontSize: 11, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>→ {clonePath}</div>}
              </div>
              {cloneActive && (
                <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                  클론 중…{cloneActive.progress != null ? ` ${cloneActive.progress}%` : ""} · <span style={{ fontFamily: "var(--font-mono)" }}>{cloneActive.path}</span>
                </div>
              )}
              {!cloneActive && clone?.last && !clone.last.ok && (
                <div role="alert" style={{ fontSize: 11.5, color: "var(--danger)" }}>클론 실패: {clone.last.error}</div>
              )}
              <div style={{ display: "flex", gap: 8 }}>
                <button className="btn accent sm" style={{ flex: 1 }} disabled={busy || isRunning || Boolean(cloneActive) || !clonePath} onClick={submitClone}>{cloneActive ? "클론 진행 중…" : "클론 시작"}</button>
                {cloneActive && <button className="btn sm" disabled={busy} onClick={cancelClone}>클론 취소</button>}
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", gap: 6 }}>
                {[["github", "GitHub"], ["gitlab", "GitLab"], ["gitea", "Gitea"]].map(([id, label]) => (
                  <button key={id} className="btn sm" style={authProvider === id ? { background: "var(--accent)", color: "#fff", flex: 1 } : { flex: 1 }} onClick={() => { setAuthProvider(id); setAuthStatus(null); }}>{label}</button>
                ))}
              </div>
              <div style={{ fontSize: 11, color: "var(--text-mute)" }}>OAuth 웹 인증: 제공자별 OAuth 앱을 1회 등록하고 Client ID를 저장한 뒤 웹 인증을 시작하세요. 인증 페이지에서 완료하면 토큰이 자동 저장됩니다. (GitHub: OAuth App + Device Flow, GitLab·Gitea: PKCE 공개 클라이언트, 콜백 http://127.0.0.1:4174/api/git-auth/oauth/callback/&lt;provider&gt;)</div>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  placeholder="OAuth Client ID"
                  value={oauthCfg?.[authProvider]?.clientId || ""}
                  onChange={(event) => setOauthCfg((c) => ({ ...c, [authProvider]: { ...(c?.[authProvider] || {}), clientId: event.target.value } }))}
                  style={{ ...inputStyle, flex: 1, fontFamily: "var(--font-mono)", fontSize: 12 }}
                />
                {authProvider !== "github" && (
                  <input
                    placeholder={authProvider === "gitlab" ? "gitlab.com" : "gitea.example.com"}
                    value={oauthCfg?.[authProvider]?.host || ""}
                    onChange={(event) => setOauthCfg((c) => ({ ...c, [authProvider]: { ...(c?.[authProvider] || {}), host: event.target.value } }))}
                    style={{ ...inputStyle, flex: 1, fontFamily: "var(--font-mono)", fontSize: 12 }}
                  />
                )}
                <button className="btn sm" disabled={oauthBusy} onClick={saveOAuthConfig}>설정 저장</button>
              </div>
              {oauthState?.phase === "pending" ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {oauthState.userCode && (
                    <div style={{ fontSize: 13, fontWeight: 700, letterSpacing: 2, fontFamily: "var(--font-mono)" }}>코드: {oauthState.userCode}</div>
                  )}
                  <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>웹 인증 페이지에서 승인하면 자동으로 완료됩니다.</div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button className="btn sm" onClick={() => window.open(oauthState.verificationUrl || oauthState.authorizeUrl || "about:blank", "_blank")}>인증 페이지 다시 열기</button>
                    <button className="btn sm" disabled={oauthBusy} onClick={cancelOAuth}>인증 취소</button>
                  </div>
                </div>
              ) : (
                <button className="btn accent sm" disabled={oauthBusy || !oauthCfg?.[authProvider]?.clientId} onClick={startOAuth}>웹 인증 시작</button>
              )}
              {oauthState?.phase === "done" && <div style={{ fontSize: 11.5, color: "var(--success, #4caf50)" }}>OAuth 인증 완료 · {oauthState.username}</div>}
              {oauthState?.phase === "error" && <div role="alert" style={{ fontSize: 11.5, color: "var(--danger)" }}>OAuth 실패: {oauthState.error}</div>}
              <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8, fontSize: 11, color: "var(--text-mute)" }}>서버 실행 계정의 기존 Git 인증을 사용합니다. 웹 인증이나 수동 저장 시 일반 Git의 자격 증명도 변경될 수 있습니다.</div>
              <input
                placeholder={authProvider === "gitlab" ? "gitlab.com 또는 self-hosted 주소" : authProvider === "gitea" ? "gitea.example.com" : "github.com"}
                value={authProvider === "github" ? "github.com" : authHost}
                disabled={authProvider === "github"}
                onChange={(event) => setAuthHost(event.target.value)}
                style={{ ...inputStyle, fontFamily: "var(--font-mono)", fontSize: 12 }}
              />
              <div style={{ display: "flex", gap: 8 }}>
                <input placeholder="사용자 이름" value={authUser} onChange={(event) => setAuthUser(event.target.value)} style={{ ...inputStyle, flex: 1 }} />
                <input placeholder="토큰 / 비밀번호" type="password" value={authToken} onChange={(event) => setAuthToken(event.target.value)} style={{ ...inputStyle, flex: 1 }} />
              </div>
              <button className="btn accent sm" disabled={authBusy || (authProvider !== "github" && !authHost.trim()) || !authUser.trim() || !authToken} onClick={storeCredential}>자격 증명 저장</button>
              {authProvider === "github" && (
                <button className="btn sm" disabled={authBusy} onClick={openGitHubLogin}>GCM 브라우저 로그인 창 열기</button>
              )}
              <div style={{ fontSize: 11.5, color: authStatus?.ok ? "var(--success, #4caf50)" : "var(--text-mute)" }}>
                {authStatus == null ? "인증 상태 확인 중…" : authStatus.ok ? `자격 증명 확인됨 · ${authStatus.host}` : `자격 증명 미확인 · ${authCheckHost || "호스트 미지정"}`}
              </div>
            </div>
          )}
        </div>
      </div>
      {browsing && (
        <DirPicker
          initial={browsing === "clone" ? cloneParent : pathValue}
          onClose={() => setBrowsing(null)}
          onPick={(picked) => { if (browsing === "clone") setCloneParent(picked); else setPathValue(picked); setBrowsing(null); }}
        />
      )}
    </div>
  );
}

export default function App() {
  const [theme, setTheme] = useState(() => localStorage.getItem(themeStorageKey) || "dark");
  const [view, setView] = useState("overview");
  const [status, setStatus] = useState(null);
  const [installConfig, setInstallConfig] = useState(null);
  const [upstreamBranches, setUpstreamBranches] = useState([]);
  const [options, setOptions] = useState(defaultOptions);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState(null);
  const [repoModalOpen, setRepoModalOpen] = useState(false);
  const toastTimer = useRef(null);
  const optionsSeeded = useRef(false);
  const optionsSaveTimer = useRef(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem(themeStorageKey, theme); } catch {}
  }, [theme]);

  // Run options live in workspace.json on the server — seed once, then debounce-save edits.
  useEffect(() => {
    if (!optionsSeeded.current && status?.runOptions) {
      optionsSeeded.current = true;
      setOptions({ ...defaultOptions, ...status.runOptions });
    }
  }, [status]);

  useEffect(() => {
    if (!optionsSeeded.current) return;
    if (optionsSaveTimer.current) clearTimeout(optionsSaveTimer.current);
    optionsSaveTimer.current = setTimeout(() => {
      api("/api/workspace/run-options", { method: "POST", body: JSON.stringify(options) }).catch(() => {});
    }, 800);
    return () => clearTimeout(optionsSaveTimer.current);
  }, [options]);

  function flash(kind, msg) {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ kind, msg });
    toastTimer.current = setTimeout(() => setToast(null), 3600);
  }

  async function refresh() {
    setStatus(await api("/api/status"));
  }

  useEffect(() => {
    api("/api/install-config").then(setInstallConfig).catch(() => {});
    refresh().catch((error) => flash("error", error.message));
    const timer = setInterval(() => refresh().catch(() => {}), 5000);
    return () => clearInterval(timer);
  }, []);

  const taskState = status?.task?.exists ? status.task.state : "Not registered";
  const isRunning = Boolean(status?.activeRun) || taskState === "Running";
  const branch = status?.git?.branch || "-";
  const repos = status?.repos?.repos || [];
  const activeRepoId = status?.repos?.activeId || null;
  const activeRepo = repos.find((r) => r.id === activeRepoId) || null;
  const hasRepo = Boolean(status?.repoRoot);

  // Repo switches change everything downstream (build config, branches, logs) — reload
  // rather than re-syncing the half-dozen state hooks seeded from the previous repo.
  async function repoAction(action) {
    try {
      const result = await action();
      if (result?.error) { flash("error", result.error); return false; }
      window.location.reload();
      return true;
    } catch (error) {
      flash("error", error.message || String(error));
      return false;
    }
  }
  const addRepo = (name, repoPath) => repoAction(() => api("/api/repos", { method: "POST", body: JSON.stringify({ name, path: repoPath }) }));
  const cloneRepo = (payload) => runAction("Clone", () => api("/api/repos/clone", { method: "POST", body: JSON.stringify(payload) }), "info");

  // A finished clone activates the new repo server-side — reload to reseed every repo-scoped hook.
  const cloneWasActive = useRef(false);
  useEffect(() => {
    const activeNow = Boolean(status?.clone?.active);
    if (cloneWasActive.current && !activeNow && status?.clone?.last?.ok) window.location.reload();
    cloneWasActive.current = activeNow;
  }, [status?.clone]);
  const activateRepoId = (id) => repoAction(() => api("/api/repos/active", { method: "POST", body: JSON.stringify({ id }) }));
  const removeRepoId = (id) => repoAction(() => api(`/api/repos/${encodeURIComponent(id)}`, { method: "DELETE" }));

  async function runAction(label, action, kind = "success") {
    setBusy(true);
    try {
      const result = await action();
      if (result?.error || result?.ok === false) flash("error", result.error || result.stderr || `${label} 실패`);
      else flash(kind, result?.message || `${label} 완료`);
      await refresh();
      return result;
    } catch (error) {
      flash("error", error.message || String(error));
    } finally {
      setBusy(false);
    }
  }

  const actions = {
    runClean: () =>
      runAction("Run (Clean)", () =>
        api("/api/run-now", { method: "POST", body: JSON.stringify({ ...options, noClean: false }) }), "info"),
    runNoClean: () =>
      runAction("Run (NoClean)", () =>
        api("/api/run-now", { method: "POST", body: JSON.stringify({ ...options, noClean: true }) }), "info"),
    stop: () =>
      runAction("Stop", () => api("/api/stop", { method: "POST" }), "warning"),
    register: () =>
      runAction("Register Task", () =>
        api("/api/register-task", { method: "POST", body: JSON.stringify(options) })),
    startTask: () =>
      runAction("Start Task", () => api("/api/start-task", { method: "POST" }), "info"),
    saveConfig: () =>
      runAction("Save Config", async () => {
        const saved = await api("/api/install-config", { method: "POST", body: JSON.stringify(installConfig) });
        setInstallConfig(saved);
        return { message: "install_build_config.ini 저장됨" };
      }),
    reloadConfig: () =>
      runAction("Reload", async () => {
        setInstallConfig(await api("/api/install-config"));
        return { message: "Config를 다시 불러왔습니다" };
      }, "info"),
    addUpstream: () =>
      runAction("Add Upstream", async () => {
        const result = await api("/api/upstream/register", {
          method: "POST",
          body: JSON.stringify({
            remote: installConfig?.Run?.UpstreamRemote,
            url: installConfig?.Run?.UpstreamUrl,
            branch: installConfig?.Run?.UpstreamBranch
          })
        });
        if (result?.ok && Array.isArray(result.branches)) setUpstreamBranches(result.branches);
        return result;
      }, "info"),
    ackAlert: (id) =>
      runAction("Acknowledge", () => api(`/api/alerts/${encodeURIComponent(id)}/ack`, { method: "POST" }))
  };

  const shared = { status, installConfig, setInstallConfig, upstreamBranches, options, setOptions, busy, isRunning, actions, setView, flash };

  const machine = status?.machine;
  const openAlertCount = status?.alerts?.openCount || 0;

  return (
    <div className="shell">
      <nav className="rail">
        <div className="rail-brand">
          <div className="rail-logo"><IconLogo /></div>
          <div>
            <div className="rail-brand-title">UE6 Automation</div>
            <div className="rail-brand-sub">Build Monitor</div>
          </div>
        </div>
        <div className="rail-nav">
          <div className="rail-nav-label">Monitor</div>
          {NAV.map(({ id, label, Icon }) => (
            <button key={id} className={`nav-item${view === id ? " active" : ""}`} onClick={() => setView(id)}>
              <Icon />
              <span>{label}</span>
              {id === "alerts" && openAlertCount > 0 && <span className="nav-badge">{openAlertCount}</span>}
            </button>
          ))}
        </div>
        <div className="rail-foot">
          <div className="machine-card">
            <div className="machine-label">Machine</div>
            <div className="machine-name">
              <span className="dot success halo" style={{ width: 8, height: 8 }} />
              <span>{machine?.host || "-"}</span>
            </div>
            <div className="machine-meta">
              {machine ? `${machine.user} · ${machine.os}` : "상태 불러오는 중"}
              <br />
              Monitor {machine?.monitorVersion || "-"} · online
            </div>
          </div>
        </div>
      </nav>

      <div className="main">
        <header className="topbar">
          <button
            className="repo-path"
            title={status?.repoRoot ? `${activeRepo?.name || ""} · ${status.repoRoot}` : "저장소를 선택하세요"}
            style={{ background: "none", border: "none", cursor: "pointer" }}
            onClick={() => setRepoModalOpen(true)}
          >
            <IconRepoTree />
            <span>{status ? (activeRepo?.name || status.repoRoot || "저장소를 선택하세요") : "..."}</span>
          </button>
          {hasRepo && (
            <div className="branch-chip">
              <IconBranch />
              <span>{branch}</span>
            </div>
          )}
          {status?.git?.upstreamAhead > 0 && (
            <div className="upstream-note">
              <b>↑{status.git.upstreamAhead}</b> upstream ahead
            </div>
          )}
          <div className="topbar-right">
            <div className={`status-pill${isRunning ? " running" : ""}`}>
              <span className="pill-dot" />
              {isRunning ? "Running" : status?.task?.exists ? "Idle" : "Idle · no task"}
            </div>
            <button className="icon-btn" title="Alerts" onClick={() => setView("alerts")}>
              <IconBell />
              {openAlertCount > 0 && <span className="icon-badge">{openAlertCount}</span>}
            </button>
            <button className="icon-btn" title="Toggle theme" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
              {theme === "dark" ? <IconSun /> : <IconMoon />}
            </button>
            <div className="avatar">{(machine?.user || "??").replace(/^.*\\/, "").slice(0, 2).toUpperCase()}</div>
          </div>
        </header>

        <div className="content">
          {status && !hasRepo ? (
            <EmptyState title="선택된 저장소가 없습니다">
              모니터링할 로컬 언리얼 엔진 클론 저장소를 등록하세요.
              <div style={{ marginTop: 12 }}>
                <button className="btn accent sm" onClick={() => setRepoModalOpen(true)}>저장소 추가</button>
              </div>
            </EmptyState>
          ) : (
            <>
              {view === "overview" && <OverviewView {...shared} />}
              {view === "history" && <BranchHistory key={status?.repoRoot} status={status} />}
              {view === "pipeline" && <RunPipelineView {...shared} />}
              {view === "deploy" && <DeployView {...shared} />}
              {view === "logs" && <LogsView {...shared} />}
              {view === "ai" && <AIDiagnosticsView {...shared} />}
              {view === "alerts" && <AlertsView {...shared} />}
            </>
          )}
        </div>
      </div>

      {repoModalOpen && (
        <RepoModal
          repos={repos}
          activeId={activeRepoId}
          isRunning={isRunning}
          clone={status?.clone}
          onClose={() => setRepoModalOpen(false)}
          onActivate={activateRepoId}
          onAdd={addRepo}
          onRemove={removeRepoId}
          onClone={cloneRepo}
        />
      )}

      <Toast toast={toast} />
    </div>
  );
}
