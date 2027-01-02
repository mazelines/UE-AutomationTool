import React, { useEffect, useState } from "react";
import { api, formatDate, formatSize, timeAgo } from "../api.js";
import { Card, EmptyState, DirPicker } from "../components.jsx";

function DriveSetup() {
  return <div style={{fontSize:12, lineHeight:1.6, color:"var(--text-dim)", marginTop:8}}>
    전용 OAuth 클라이언트로 rclone을 사용하려면{" "}
    <a href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noopener noreferrer" style={{color:"var(--accent)"}}>Google Cloud Console</a>
    에서 해당 프로젝트를 선택하고 <strong>Google Drive API → 사용 설정</strong>을 누르세요.
    서버 계정에서 <code>rclone config</code>로 이름 <code>gdrive</code>, 유형 <code>drive</code>인 원격을 만들고 로그인하세요.
  </div>;
}

function DeployEmail({ flash }) {
  const [config, setConfig] = useState(null);
  const [address, setAddress] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api("/api/deploy/email").then(data => {
      if (typeof data.email !== "string") throw new Error();
      setConfig(data);
      setAddress(data.email);
    }).catch(() => setConfig(false));
  }, []);
  async function save(event) {
    event.preventDefault();
    setSaving(true);
    try {
      const saved = await api("/api/deploy/email", { method:"POST", body:JSON.stringify({root:config.root, email:address.trim()}) });
      if (saved.email !== address.trim()) throw new Error("수신 주소를 저장하지 못했습니다.");
      setConfig(saved);
      setAddress(saved.email);
      flash("success", saved.email ? "수신 주소를 저장했습니다." : "배포 완료 메일을 껐습니다.");
    } catch (error) { flash("error", error.message); }
    finally { setSaving(false); }
  }
  return <form onSubmit={save} style={{padding:"12px 16px",borderBottom:"1px solid var(--border)"}}>
    <label htmlFor="drive-email">Google Drive 배포 완료 메일</label>
    <div style={{display:"flex",gap:8,margin:"8px 0"}}>
      <input id="drive-email" type="email" placeholder="수신 이메일 주소" value={address} disabled={!config || saving}
        style={{flex:1,minWidth:0,padding:8,borderRadius:7,border:"1px solid var(--border)",background:"var(--surface-2)",color:"var(--text)"}}
        onChange={event => setAddress(event.target.value)} />
      <button className="btn sm" disabled={!config || saving || address === config.email}>저장</button>
    </div>
    <small style={{color:"var(--text-dim)"}}>{config === false ? "서버 PC에서 최신 모니터를 실행하고 다시 열어주세요." :
      "수동·자동 업로드 성공 시 인증한 Gmail 계정으로 발송합니다. 주소를 비워 저장하면 꺼집니다."}</small>
  </form>;
}

export default function DeployView({ flash, status }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [draft, setDraft] = useState("");
  const inputStyle = {
    width: "100%", border: "1px solid var(--border)", background: "var(--surface)",
    color: "var(--text)", borderRadius: 7, padding: "7px 9px", outline: "none"
  };
  const [browsing, setBrowsing] = useState(false);

  async function refresh() {
    try {
      setData(await api("/api/deploy"));
    } catch (error) {
      flash("error", error.message);
    }
  }

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, []);

  const artifacts = data?.artifacts || [];
  const targets = data?.targets || [];
  const history = data?.history || [];
  const active = data?.active;
  const releaseNotes = data?.releaseNotes;
  const notesBusy = releaseNotes?.status === "running";
  const currentArtifact = artifacts.find((artifact) => artifact.current);
  const auto = data?.auto || { enabled: false };
  const format = data?.format || "7z";

  async function changeFormat(next) {
    try {
      const saved = await api("/api/deploy/format", { method: "POST", body: JSON.stringify({ format: next }) });
      if (!saved.ok) return flash("error", saved.error);
      setData((current) => ({ ...current, format: saved.format }));
      flash("info", `배포 압축 형식: Engine.${saved.format}`);
    } catch (error) {
      flash("error", error.message);
    }
  }

  async function toggleAuto() {
    try {
      const saved = await api("/api/deploy/auto", { method: "POST", body: JSON.stringify({ enabled: !auto.enabled }) });
      setData((current) => ({ ...current, auto: saved }));
      flash("info", saved.enabled ? "빌드 성공 시 자동 배포가 켜졌습니다." : "자동 배포가 꺼졌습니다.");
    } catch (error) {
      flash("error", error.message);
    }
  }

  async function changeAutoTarget(targetId) {
    try {
      const saved = await api("/api/deploy/auto", { method: "POST", body: JSON.stringify({ enabled: auto.enabled, targetId }) });
      setData((current) => ({ ...current, auto: saved }));
    } catch (error) { flash("error", error.message); }
  }

  async function deploy(targetId) {
    setBusy(true);
    try {
      const result = await api("/api/deploy/start", { method: "POST", body: JSON.stringify({ targetId }) });
      flash(result.ok ? "info" : "error", result.message || result.error);
      await refresh();
    } catch (error) {
      flash("error", error.message);
    } finally {
      setBusy(false);
    }
  }

  async function generateNotes(timestamp) {
    setBusy(true);
    try {
      const result = await api("/api/deploy/release-notes", { method: "POST", body: JSON.stringify({ timestamp }) });
      flash(result.ok ? "info" : "error", result.message || result.error || "릴리스노트가 이미 있습니다.");
      await refresh();
    } catch (error) { flash("error", error.message); }
    finally { setBusy(false); }
  }

  async function saveTargets(next) {
    setData({ ...data, targets: next });
    try {
      const saved = await api("/api/deploy/targets", { method: "POST", body: JSON.stringify(next) });
      setData((current) => ({ ...current, targets: saved }));
    } catch (error) {
      flash("error", error.message);
    }
  }

  function beginEdit(target) {
    setEditingId(target.id);
    setDraft(target.path || "");
  }

  async function commitEdit(target) {
    const next = targets.map((t) => (t.id === target.id ? { ...t, path: draft.trim() } : t));
    setEditingId(null);
    await saveTargets(next);
  }

  const lastDeployFor = (targetId) => history.find((entry) => entry.targetId === targetId);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Deploy</h1>
          <p className="page-sub">Promote installed-engine artifacts and distribute to team targets</p>
        </div>
        {active && (
          <div className="status-pill running">
            <span className="pill-dot" />
            {active.phase === "uploading" ? `Uploading${active.progress != null ? ` ${active.progress}%` : "…"}` : "Deploying"} {active.artifactId} → {active.targetName}
          </div>
        )}
      </div>

      <Card title="Installed-Engine Artifacts">
        <div style={{ overflowX: "auto" }}>
          <div className="table-head" style={{ gridTemplateColumns: "16px minmax(220px,1.5fr) 70px 110px 90px 120px 220px", minWidth: 930 }}>
            <span /><span>Artifact</span><span>Label</span><span>Configs</span><span>Size</span><span>Built</span><span />
          </div>
          {artifacts.map((artifact) => (
            <div
              key={artifact.id + artifact.timestamp}
              className="table-row"
              style={{ gridTemplateColumns: "16px minmax(220px,1.5fr) 70px 110px 90px 120px 220px", minWidth: 930, padding: "13px 18px" }}
            >
              <span className={`dot ${artifact.current ? "success" : artifact.ok ? "mute" : "danger"}`} />
              <div style={{ minWidth: 0 }}>
                <div className="cell-mono" style={{ fontSize: 13, display: "flex", alignItems: "center", gap: 8 }}>
                  {artifact.id}
                  {artifact.current && <span className="tag-pill accent">CURRENT</span>}
                </div>
                {artifact.current && <div className="cell-sub">
                  {artifact.releaseNotesExists ? "릴리스노트 준비됨" : notesBusy && releaseNotes.timestamp === artifact.timestamp ? "릴리스노트 생성 중…" : "릴리스노트 없음 · 생성 후 Google Drive 배포 가능"}
                </div>}
                {artifact.current && releaseNotes?.timestamp === artifact.timestamp && releaseNotes.status === "failed" && (
                  <div role="alert" style={{ color: "var(--danger)", fontSize: 12 }}>{releaseNotes.error}</div>
                )}
                {artifact.current && releaseNotes?.timestamp === artifact.timestamp && releaseNotes.status === "completed" && !releaseNotes.generated && (
                  <div className="cell-sub">Git 근거로 생성했습니다. AI 요약은 포함되지 않을 수 있습니다.</div>
                )}
                <div className="cell-sub">
                  {artifact.current
                    ? `Ready${artifact.withDDC ? " · DDC included" : " · no DDC"}`
                    : artifact.ok ? "Archived · output 덮어씀" : "Build failed"}
                </div>
              </div>
              <span style={{ fontSize: 12.5 }}>{artifact.label}</span>
              <span className="cell-dim" style={{ fontSize: 11.5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{artifact.gameConfigs}</span>
              <span className="cell-mono-dim">{artifact.sizeBytes != null ? formatSize(artifact.sizeBytes) : "—"}</span>
              <span className="cell-dim">{formatDate(artifact.builtAt?.replace(/(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/, "$1-$2-$3T$4:$5:$6"))}</span>
              <div style={{ display: "flex", gap: 7, justifyContent: "flex-end" }}>
                {artifact.current && !artifact.releaseNotesExists && <button className="btn sm" disabled={busy || Boolean(active) || notesBusy} onClick={() => generateNotes(artifact.timestamp)}>{notesBusy ? "생성 중…" : "릴리스노트 생성"}</button>}
                {artifact.current && (
                  <button className="btn accent sm" disabled={busy || Boolean(active) || notesBusy || ((auto.targetId === "gdrive") && !artifact.releaseNotesExists)} onClick={() => deploy(auto.targetId || "smb")}>Deploy</button>
                )}
              </div>
            </div>
          ))}
          {artifacts.length === 0 && <EmptyState>빌드 요약이 없습니다 — 첫 설치 빌드 후 표시됩니다.</EmptyState>}
        </div>
      </Card>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1fr)", gap: 18, alignItems: "start", marginTop: 18 }}>
        <Card title="Distribution Targets">
          <div style={{ padding: 12, display: "flex", flexDirection: "column", gap: 11 }}>
            <div style={{ border: "1px solid var(--border)", borderRadius: 11, padding: "12px 15px", background: "var(--surface-2)", display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 11 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>빌드 성공 시 자동 배포</div>
                  <div style={{ fontSize: 11, color: "var(--text-mute)" }}>새 빌드를 압축해 선택한 타깃에 배포 · Google Drive는 릴리스 노트도 업로드</div>
                </div>
                <button className={`switch${auto.enabled ? " on" : ""}`} onClick={toggleAuto}>
                  <span className="knob" />
                </button>
              </div>
              <select aria-label="자동 배포 타깃" value={auto.targetId || "smb"} disabled={Boolean(active)} onChange={(event) => changeAutoTarget(event.target.value)} style={inputStyle}>
                {targets.filter((target) => target.real).map((target) => <option key={target.id} value={target.id}>{target.name || target.kind}</option>)}
              </select>
              <div style={{ display: "flex", alignItems: "center", gap: 11 }}>
                <div style={{ flex: 1, fontSize: 11.5, color: "var(--text-dim)" }}>압축 형식</div>
                <select
                  value={format}
                  disabled={Boolean(active)}
                  onChange={(event) => changeFormat(event.target.value)}
                  style={{ ...inputStyle, width: 130, fontFamily: "var(--font-mono)", fontSize: 12, padding: "5px 8px" }}
                >
                  <option value="7z">7z (Engine.7z)</option>
                  <option value="zip">zip (Engine.zip)</option>
                </select>
              </div>
            </div>
            <DeployEmail key={status?.repoRoot} flash={flash} />
            {targets.map((target) => {
              const last = lastDeployFor(target.id);
              const editing = editingId === target.id;
              const noPath = !target.path;
              if (target.real && editing) {
                return (
                  <div key={target.id} style={{ border: "1px solid var(--accent)", borderRadius: 11, padding: "14px 15px", background: "var(--surface-2)" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 11, marginBottom: 10 }}>
                      <span className="badge-tile lg">{target.badge}</span>
                      <div style={{ fontSize: 12, color: "var(--text-mute)" }}>배포 경로 입력 · {target.kind}</div>
                    </div>
                    <input
                      value={draft}
                      placeholder={target.id === "gdrive" ? "https://drive.google.com/drive/folders/…" : "\\\\nas\\share\\UE6 · F:\\UnrealEngine\\Deploy\\UE6"}
                      autoFocus
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={(event) => { if (event.key === "Enter") commitEdit(target); if (event.key === "Escape") setEditingId(null); }}
                      style={{ ...inputStyle, fontFamily: "var(--font-mono)", fontSize: 12.5, fontWeight: 600, marginBottom: 9 }}
                    />
                    <div style={{ display: "flex", gap: 7, justifyContent: "flex-end" }}>
                      <button className="btn sm" onClick={() => setEditingId(null)}>취소</button>
                      {target.id !== "gdrive" && <button className="btn sm" onClick={() => setBrowsing(true)}>찾아보기</button>}
                      <button className="btn accent sm" onClick={() => commitEdit(target)}>저장</button>
                    </div>
                    {target.id === "gdrive" && <><p>업로드할 Google Drive 폴더 링크를 붙여넣으세요.</p><DriveSetup /></>}
                  </div>
                );
              }
              return (
                <div key={target.id} style={{ border: "1px solid var(--border)", borderRadius: 11, padding: "14px 15px", background: "var(--surface-2)" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 11, marginBottom: 10 }}>
                    <span className="badge-tile lg">{target.badge}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      {target.real ? (
                        <div className="cell-mono" style={{ fontSize: 12.5, fontWeight: 600, color: noPath ? "var(--text-dim)" : "var(--text)" }}>
                          {target.path || "경로 미지정"}
                        </div>
                      ) : (
                        <div className="cell-mono" style={{ fontSize: 12.5 }}>{target.name}</div>
                      )}
                      <div style={{ fontSize: 11, color: "var(--text-mute)" }}>{target.kind}</div>
                      {target.id === "gdrive" && <DriveSetup />}
                    </div>
                    {last ? (
                      <span className={`tag-pill ${last.ok ? "success" : "warn"}`}>{last.ok ? target.id === "gdrive" ? "Uploaded" : "Synced" : "Failed"}</span>
                    ) : (
                      <span className="tag-pill mute">{target.real ? "Not synced" : "Stub"}</span>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                      {last ? <>on <span style={{ fontFamily: "var(--font-mono)", color: "var(--text)" }}>{last.action.replace("Deployed ", "")}</span> · {timeAgo(last.at)}</> : "배포 이력 없음"}
                    </div>
                    {target.real && (
                      <div style={{ display: "flex", gap: 7 }}>
                        <button className="btn tiny" onClick={() => beginEdit(target)}>{target.path ? "경로 변경" : "경로 지정"}</button>
                        <button className="btn tiny" disabled={busy || Boolean(active) || notesBusy || noPath || !currentArtifact || (target.id === "gdrive" && !currentArtifact.releaseNotesExists)} onClick={() => deploy(target.id)}>{last ? "Re-sync" : "Deploy"}</button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </Card>

        <Card title="Deploy History">
          <div style={{ padding: "16px 18px" }}>
            {history.map((entry, index) => (
              <div key={index} style={{ display: "flex", gap: 13 }}>
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
                  <span className={`dot lg ${entry.ok ? "success halo" : "warn halo"}`} style={{ marginTop: 3 }} />
                  {index < history.length - 1 && <span style={{ width: 2, flex: 1, background: "var(--border)", margin: "3px 0", minHeight: 16 }} />}
                </div>
                <div style={{ paddingBottom: 16, minWidth: 0 }}>
                  <div style={{ fontSize: 13 }}>
                    <span style={{ fontWeight: 600 }}>{entry.action}</span>{" → "}
                    <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-dim)" }}>{entry.target}</span>
                    {entry.mail === "sent" && " · 메일 발송 완료"}
                    {entry.mail === "failed" && " · 메일 발송 실패"}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-mute)", marginTop: 3, fontFamily: "var(--font-mono)" }}>
                    {formatDate(entry.at)} · by {entry.by}{entry.ok ? "" : entry.error ? ` · ${entry.error}` : entry.code != null ? ` · 7z ${entry.code}` : ` · robocopy ${entry.robocopyCode}`}
                  </div>
                </div>
              </div>
            ))}
            {history.length === 0 && <EmptyState>배포 이력이 없습니다.</EmptyState>}
          </div>
        </Card>
      </div>

      {browsing && (
        <DirPicker
          initial={draft}
          onClose={() => setBrowsing(false)}
          onPick={(picked) => { setDraft(picked); setBrowsing(false); }}
        />
      )}
    </div>
  );
}
