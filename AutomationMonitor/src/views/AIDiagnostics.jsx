import PiAgentPanel, { startQwen } from "../PiAgentPanel.jsx";
import React, { useEffect, useState } from "react";
import { api, formatDate } from "../api.js";
import { IconSpark, IconCheck } from "../icons.jsx";

const DEFAULT_AI_CONFIG = {
  autoDiagnose: false,
  maxTokens: 120000,
  primaryProviderId: "codex",
  secondaryProviderId: ""
};

const AI_PROVIDERS = [
  { id: "codex", name: "Codex CLI", kind: "codex-cli", desc: "로컬 codex CLI 재사용 (ChatGPT OAuth 세션)" },
];

const INPUT_STYLE = {
  border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text)", borderRadius: 7, padding: "7px 9px", outline: "none", fontSize: 12
};

function Section({ title, children }) {
  return (
    <div className="card" style={{ padding: 16, marginBottom: 12 }}>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 12, color: "var(--text)" }}>{title}</div>
      {children}
    </div>
  );
}

function Row({ label, children, help }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, fontWeight: 500, color: "var(--text)" }}>
        {label}
        {help && <span style={{ color: "var(--text-mute)", fontWeight: 400, fontSize: 11 }}>{help}</span>}
      </div>
      {children}
    </div>
  );
}

export default function AIDiagnosticsView({ flash, status }) {
  const [config, setConfig] = useState(null);
  const [providers, setProviders] = useState({});
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(null);
  const [testResult, setTestResult] = useState(null);
  const recentFailedRuns = (status?.runs || []).filter((run) => run.result === "failed").slice(0, 5);
  const savedDiagnostics = status?.ai?.diagnostics || {};
  const inProgress = status?.ai?.inProgress || [];

  const load = async () => {
    try {
      const data = await api("/api/ai/config");
      if (data.providers?.qwen || data.providers?.zai) {
        setConfig({ requiresRestart: true });
        return;
      }
      setConfig({
        autoDiagnose: data.autoDiagnose ?? DEFAULT_AI_CONFIG.autoDiagnose,
        maxTokens: data.maxTokens ?? DEFAULT_AI_CONFIG.maxTokens,
        primaryProviderId: data.primaryProviderId ?? DEFAULT_AI_CONFIG.primaryProviderId,
        secondaryProviderId: data.secondaryProviderId ?? DEFAULT_AI_CONFIG.secondaryProviderId
      });
      setProviders(data.providers || {});
    } catch (error) {
      flash("error", error.message || "AI 설정을 불러오지 못했습니다");
    }
  };

  useEffect(() => { load(); }, []);

  const updateProvider = (id, patch) => {
    setProviders((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  };

  const updateConfig = (patch) => setConfig((prev) => ({ ...prev, ...patch }));

  const save = async () => {
    setSaving(true);
    try {
      const payload = { ...config, providers };
      const result = await api("/api/ai/config", { method: "POST", body: JSON.stringify(payload) });
      if (result?.error) throw new Error(result.error);
      setConfig({
        autoDiagnose: result.autoDiagnose ?? config.autoDiagnose,
        maxTokens: result.maxTokens ?? config.maxTokens,
        primaryProviderId: result.primaryProviderId ?? config.primaryProviderId,
        secondaryProviderId: result.secondaryProviderId ?? config.secondaryProviderId
      });
      setProviders(result.providers || providers);
      flash("success", "AI 설정이 저장되었습니다");
    } catch (error) {
      flash("error", error.message || "AI 설정 저장 실패");
    } finally {
      setSaving(false);
    }
  };

  const testProvider = async (id) => {
    setTesting(id);
    setTestResult(null);
    try {
      // Send the current form values so unsaved edits can be tested too.
      const result = await api("/api/ai/test", { method: "POST", body: JSON.stringify({ providerId: id, config: providers[id] || {} }) });
      setTestResult({ id, ...result });
      if (result?.ok) {
        flash("success", `${AI_PROVIDERS.find((p) => p.id === id)?.name || id} 연결 성공`);
      }
      else flash("error", result?.error || `${id} 연결 실패`);
    } catch (error) {
      setTestResult({ id, ok: false, error: error.message || String(error) });
      flash("error", error.message || String(error));
    } finally {
      setTesting(null);
    }
  };

  if (!config) return <div className="loading" />;
  if (config.requiresRestart) return (
    <div role="alert">
      <h2>모니터 서버를 다시 시작해 주세요</h2>
      <p>실행 중인 서버가 아직 Qwen Code 대화형 실행을 지원하지 않습니다.</p>
      <p>서버 PC에서 AutomationMonitor\Start-Prod.cmd를 실행한 후 이 페이지를 새로고침하세요.</p>
      <button className="btn sm" onClick={load}>서버 다시 확인</button>
    </div>
  );

  return (
    <div className="ai-workspace">
    <div style={{ minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 16 }}>
        <IconSpark />
        <h1 style={{ fontSize: 18, margin: 0 }}>AI 빌드 진단</h1>
      </div>

      <Section title="최근 실패 실행 · AI 진단 결과">
        {recentFailedRuns.length === 0 && <div style={{ fontSize: 12, color: "var(--text-mute)" }}>실패 실행 기록이 없습니다.</div>}
        {recentFailedRuns.map((run) => {
          const diagnosis = savedDiagnostics[run.logName];
          const result = diagnosis?.diagnosis || diagnosis;
          const running = inProgress.includes(run.logName);
          return (
            <div key={run.logName} style={{ borderTop: "1px solid var(--border)", padding: "12px 0", fontSize: 12, lineHeight: 1.5, overflowWrap: "anywhere" }}>
              <div style={{ fontWeight: 600 }}>{run.id} · {run.reason}</div>
              <div style={{ color: "var(--text-mute)", marginBottom: 8 }}>{running ? "AI 진단 중..." : diagnosis ? diagnosis.ok ? `진단 완료 · ${diagnosis.providerName || diagnosis.providerId} · ${formatDate(diagnosis.at)}` : "AI 진단 실패" : status?.ai?.autoDiagnose ? "자동 진단 대기 중" : "자동 진단 꺼짐 · 수동 진단을 실행하세요"}</div>
              {diagnosis?.ok ? <>
                <div style={{ fontWeight: 600 }}>{result.summary}</div>
                <div><b>원인:</b> {result.rootCause}</div>
                {result.affectedFiles?.length > 0 && <div><b>파일:</b> {result.affectedFiles.join(", ")}</div>}
                <div style={{ marginTop: 8 }}><b>권장 해결:</b> {result.recommendedFix}</div>
              </> : diagnosis && <div style={{ color: "var(--danger)" }}>{diagnosis.error}</div>}
            </div>
          );
        })}
      </Section>

      <Section title="Codex CLI 자동 진단">
          <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 12 }}>
            <input
              type="checkbox"
              checked={config.autoDiagnose}
              onChange={(event) => updateConfig({ autoDiagnose: event.target.checked })}
            />
            빌드 실패 시 Codex CLI로 자동 진단
          </label>
      </Section>

      {AI_PROVIDERS.map((p) => {
        const provider = providers[p.id] || {};
        return (
          <Section key={p.id} title={p.name}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
              <div style={{ fontSize: 11, color: "var(--text-mute)" }}>{p.desc}</div>
            </div>
            {p.kind === "codex-cli" && (
              <>
                <Row label="CLI 경로" help="비워두면 PATH에서 자동 검색">
                  <input
                    value={provider.cliPath || ""}
                    onChange={(event) => updateProvider(p.id, { cliPath: event.target.value })}
                    placeholder="codex"
                    style={{ ...INPUT_STYLE, fontFamily: "var(--font-mono)" }}
                  />
                </Row>
                {/* Free text: codex model IDs change per CLI release, so no fixed dropdown. */}
                <Row label="모델" help="비워두면 CLI 기본 모델 사용">
                  <input
                    value={provider.model || ""}
                    onChange={(event) => updateProvider(p.id, { model: event.target.value })}
                    placeholder={provider.modelHint || "gpt-6-astra"}
                    style={{ ...INPUT_STYLE, fontFamily: "var(--font-mono)" }}
                  />
                </Row>
              </>
            )}
            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              <button className="btn sm" disabled={testing === p.id} onClick={() => testProvider(p.id)}>
                {testing === p.id ? "테스트 중..." : "연결 테스트"}
              </button>
              {testResult?.id === p.id && (
                <span style={{ fontSize: 12, display: "flex", alignItems: "center", gap: 5, color: testResult.ok ? "var(--success)" : "var(--danger)" }}>
                  {testResult.ok ? <><IconCheck size={12} /> 연결 성공</> : <>연결 실패: {testResult.error}</>}
                </span>
              )}
            </div>
          </Section>
        );
      })}

      <div className="card" style={{ padding: 16, display: "flex", gap: 10, alignItems: "center" }}>
        <button className="btn accent" disabled={saving} onClick={save}>
          {saving ? "저장 중..." : "설정 저장"}
        </button>
        <button className="btn sm" disabled={!recentFailedRuns.length} onClick={() => startQwen(recentFailedRuns[0].logName, flash)}>
          Qwen Code로 최근 실패 로그 진단
        </button>
      </div>

    </div>
    <PiAgentPanel status={status} flash={flash} />
    </div>
  );
}
