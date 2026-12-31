import React, { useEffect, useRef, useState } from "react";
import { api } from "../api.js";

export default function BranchHistory({ status }) {
  const [history, setHistory] = useState(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState([]);
  const [menu, setMenu] = useState(null);
  const [results, setResults] = useState({});
  const [progress, setProgress] = useState("");
  const stop = useRef(false);
  useEffect(() => () => { stop.current = true; }, []);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const key = e => { if (e.key === "Escape") close(); };
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", key);
    };
  }, [menu]);
  async function analyze(hashes) {
    if (!hashes.length || progress) return;
    setMenu(null);
    stop.current = false;
    for (const [index, hash] of hashes.entries()) {
      if (stop.current) break;
      setProgress(`${index + 1} / ${hashes.length} · ${hash.slice(0, 12)} 분석 중`);
      try {
        const result = await api("/api/pi/commit-analysis", {
          method: "POST", body: JSON.stringify({ hash, root: status.repoRoot })
        });
        if (!result.text) throw new Error("서버를 재시작한 후 다시 시도하세요.");
        setResults(prev => ({ ...prev, [hash]: result }));
      } catch (err) {
        let message = err.message;
        try { message = JSON.parse(message).error || message; } catch {}
        setResults(prev => ({ ...prev, [hash]: { error: message } }));
        break;
      }
    }
    setProgress("");
  }
  useEffect(() => {
    const controller = new AbortController();
    setHistory(null);
    setError("");
    api("/api/branch-history", { signal: controller.signal, cache: "no-store" })
      .then(data => {
        if (!Array.isArray(data?.commits)) throw new Error("모니터 서버를 최신 버전으로 재시작하세요.");
        if (!controller.signal.aborted) setHistory(data);
      })
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [status?.repoRoot, status?.git?.head, status?.git?.branch, refresh]);

  const needle = query.trim().toLowerCase();
  const commits = history?.commits.filter(c => !needle ||
    [c.hash, c.author, c.subject, c.body].some(value => value.toLowerCase().includes(needle))) || [];
  const targets = commits.filter(c => selected.includes(c.hash)).map(c => c.hash);
  return <>
    <div className="page-head">
      <div>
        <h1>Branch History</h1>
        <p className="page-sub">{history?.branch || status?.git?.branch} · 로컬 브랜치의 최근 커밋 최대 100개</p>
      </div>
      <div className="head-actions">
        <button className="btn sm" disabled={!!progress} onClick={() => setRefresh(n => n + 1)}>새로고침</button>
        <button className="btn accent sm" disabled={!targets.length || !!progress} onClick={() => analyze(targets)}>
          선택 커밋 분석 ({targets.length})
        </button>
      </div>
    </div>
    <section className="card history">
      <div className="history-tools">
        <input type="checkbox" aria-label="검색 결과 전체 선택" disabled={!!progress || !commits.length}
          checked={!!commits.length && commits.length === targets.length}
          onChange={event => setSelected(event.target.checked ? commits.map(c => c.hash) : [])} />
        <input type="search" aria-label="커밋 검색" placeholder="커밋 메시지, 작성자, 해시 검색"
          value={query} onChange={event => setQuery(event.target.value)} />
        {history && <span aria-live="polite">{commits.length} / {history.commits.length}건</span>}
      </div>
      <div className="history-hint" role="status">GPT-6.3-Astra · {progress || "커밋을 선택하거나 우클릭하세요. 선택한 커밋마다 변경 내용을 Codex CLI로 전송합니다."}
        {progress && <button className="btn sm" onClick={() => { stop.current = true; setProgress("현재 커밋 분석 후 중지합니다."); }}>다음 분석 중지</button>}
      </div>
      {menu && <button autoFocus className="btn history-menu" style={menu} onClick={() => analyze(targets)}>분석 · GPT-6.3-Astra ({targets.length})</button>}
      {error ? <p role="alert">{error}</p> : !history ? <p>커밋을 불러오는 중…</p> :
        !commits.length ? <p>{history.commits.length ? "검색 결과가 없습니다." : "아직 커밋이 없습니다."}</p> :
        commits.map(c => <article key={c.hash} className={selected.includes(c.hash) ? "selected" : ""}
          onContextMenu={event => {
            if (progress) return;
            event.preventDefault();
            if (!selected.includes(c.hash)) setSelected([c.hash]);
            setMenu({ left: Math.max(0, Math.min(event.clientX, window.innerWidth - 220)), top: Math.max(0, Math.min(event.clientY, window.innerHeight - 52)) });
          }}>
          <input type="checkbox" aria-label={c.hash.slice(0, 12) + " 선택"} disabled={!!progress}
            checked={selected.includes(c.hash)} onChange={() => setSelected(prev => prev.includes(c.hash) ? prev.filter(h => h !== c.hash) : [...prev, c.hash])} />
          <details>
          <summary>
            <code>{c.hash.slice(0, 12)}</code>
            <strong>{c.hash === history.commits[0].hash && <b>HEAD</b>}{c.subject || "(제목 없음)"}</strong>
            <span>{c.author}</span>
            <time dateTime={c.date} title={c.date}>{new Date(c.date).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" })}</time>
          </summary>
          <div className="history-detail"><code>{c.hash}</code>{c.body && <pre>{c.body}</pre>}</div>
          </details>
          {results[c.hash] && <div className="history-analysis">
            <b>GPT-6.3-Astra</b>{results[c.hash].truncated && "일부 변경 내용만 분석함"}
            {results[c.hash].error ? <p role="alert">{results[c.hash].error}</p> : <pre>{results[c.hash].text}</pre>}
          </div>}
        </article>)}
    </section>
  </>;
}
