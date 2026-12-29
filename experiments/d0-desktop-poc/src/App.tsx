import { useCallback, useEffect, useRef, useState } from "react";
import {
  RpcCallError,
  rpc,
  sidecarStatus,
  type BusyResult,
  type DraftResult,
  type GuideListResult,
  type GuideSummary,
  type HealthResult,
  type HoldTransactionResult,
  type PublishResult,
  type SidecarStatus,
  type VersionActionResult,
} from "./rpc";

function describeError(error: unknown): string {
  if (error instanceof RpcCallError) {
    const constraint = error.details?.constraint;
    return `${error.code}: ${error.message}${constraint ? ` [constraint: ${String(constraint)}]` : ""}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export default function App() {
  const [health, setHealth] = useState<HealthResult | null>(null);
  const [sidecar, setSidecar] = useState<SidecarStatus | null>(null);
  const [guides, setGuides] = useState<GuideSummary[]>([]);
  const [query, setQuery] = useState("");
  const [slug, setSlug] = useState("kv-storage");
  const [title, setTitle] = useState("Ключ хранилища");
  const [note, setNote] = useState("Подземный кладезь находится за третьей аркой.");
  const [sourceRevisionId, setSourceRevisionId] = useState("src-rev-1");
  const [versionNo, setVersionNo] = useState(1);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState("Ready.");
  const [lastError, setLastError] = useState<string | null>(null);
  const [activity, setActivity] = useState<string[]>([]);
  const logRef = useRef<HTMLDivElement | null>(null);

  const appendLog = useCallback((line: string) => {
    setActivity((previous) => [
      ...previous.slice(-59),
      `${new Date().toLocaleTimeString()}  ${line}`,
    ]);
  }, []);

  const refreshHealth = useCallback(async () => {
    try {
      setHealth(await rpc<HealthResult>("health"));
    } catch (error) {
      setHealth(null);
      appendLog(`health failed: ${describeError(error)}`);
    }
  }, [appendLog]);

  const refreshStatus = useCallback(async () => {
    try {
      setSidecar(await sidecarStatus());
    } catch (error) {
      appendLog(`sidecar_status failed: ${describeError(error)}`);
    }
  }, [appendLog]);

  const refreshGuides = useCallback(
    async (search: string) => {
      try {
        const result = await rpc<GuideListResult>("guides.list", { query: search });
        setGuides(result.guides);
      } catch (error) {
        const text = describeError(error);
        setLastError(text);
        appendLog(`guides.list failed: ${text}`);
      }
    },
    [appendLog],
  );

  useEffect(() => {
    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      void refreshHealth();
      void refreshStatus();
    };
    // Kick off the first refresh and the 2s heartbeat through timers so the
    // effect body itself only subscribes/cleans up (and never sets state synchronously).
    const initial = window.setTimeout(() => {
      tick();
      void refreshGuides("");
    }, 0);
    const timer = window.setInterval(tick, 2000);
    return () => {
      cancelled = true;
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [refreshHealth, refreshStatus, refreshGuides]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [activity]);

  const run = useCallback(
    async (label: string, action: () => Promise<string>) => {
      setBusy(label);
      setLastError(null);
      try {
        const result = await action();
        setMessage(`${label}: ${result}`);
        appendLog(`${label} -> ${result}`);
      } catch (error) {
        const text = describeError(error);
        setLastError(text);
        setMessage(`${label} failed (expected for the commit-hook probe).`);
        appendLog(`${label} failed -> ${text}`);
      } finally {
        setBusy(null);
      }
    },
    [appendLog],
  );

  const createdraft = () =>
    run("guides.createDraft", async () => {
      const result = await rpc<DraftResult>("guides.createDraft", {
        slug: slug.trim(),
        title: title.trim(),
        sourceRevisionId: sourceRevisionId.trim(),
        items: [
          { type: "note", note: note.trim() },
          { type: "source_revision", sourceRevisionId: sourceRevisionId.trim() },
        ],
      });
      setVersionNo(result.versionNo);
      await refreshGuides(query);
      void refreshHealth();
      return `created ${result.slug} v${result.versionNo} as draft, items=${result.itemCount}, hash=${result.contentHash.slice(0, 19)}...`;
    });

  const submit = () =>
    run("guides.submit", async () => {
      const result = await rpc<VersionActionResult>("guides.submit", {
        slug: slug.trim(),
        versionNo: Number(versionNo),
      });
      await refreshGuides(query);
      void refreshHealth();
      return `${result.slug} v${result.versionNo} -> ${result.status} (deferred snapshot check passed at COMMIT)`;
    });

  const publish = () =>
    run("guides.publish", async () => {
      const result = await rpc<PublishResult>("guides.publish", {
        slug: slug.trim(),
        versionNo: Number(versionNo),
      });
      await refreshGuides(query);
      void refreshHealth();
      return `${result.slug} v${result.versionNo} -> ${result.status} at ${result.publishedAt} by ${result.publishedBy}`;
    });

  const commitHookProbe = () =>
    run("test.commitHookFailure", async () => {
      const result = await rpc<{ unexpectedSuccess?: boolean; slug?: string }>(
        "test.commitHookFailure",
      );
      return `UNEXPECTED SUCCESS: ${JSON.stringify(result)}`;
    });

  const holdTransaction = () =>
    run("test.holdTransaction", async () => {
      const result = await rpc<HoldTransactionResult>("test.holdTransaction", { ms: 800 });
      await refreshGuides(query);
      return `tx ${result.id} committed=${result.committed} after holding the lease ${result.heldMs}ms`;
    });

  const busyActor = () =>
    run("test.busyDb", async () => {
      const result = await rpc<BusyResult>("test.busyDb", { ms: 1200 });
      return `DB actor worker busy for ${result.busyMs}ms while health stayed on the main thread`;
    });

  const healthPillClass =
    health?.status === "ok" ? "pill pill-ok" : health ? "pill pill-warn" : "pill pill-down";
  const sidecarPillClass = sidecar?.state === "running" ? "pill pill-ok" : "pill pill-down";

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>Stalcraft Desktop — D0a PoC</h1>
          <p className="subtitle">
            Tauri 2 shell · Node 26 sidecar over JSONL stdio · node:sqlite single-writer actor ·
            guides vertical slice
          </p>
        </div>
        <div className="pills">
          <span className={sidecarPillClass}>sidecar: {sidecar?.state ?? "unknown"}</span>
          <span className={healthPillClass}>health: {health?.status ?? "unreachable"}</span>
          <span className="pill">pid {health?.pid ?? "–"}</span>
          <span className="pill">sqlite {health?.sqliteVersion ?? "–"}</span>
          <span className={health?.txActive ? "pill pill-warn" : "pill"}>
            txActive: {String(health?.txActive ?? false)}
          </span>
        </div>
      </header>

      <main className="grid">
        <section className="card">
          <div className="card-head">
            <h2>Guides</h2>
            <form
              className="search"
              onSubmit={(event) => {
                event.preventDefault();
                void refreshGuides(query);
              }}
            >
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search title, slug, snapshot (casefold)"
                aria-label="Search guides"
              />
              <button type="submit" disabled={busy !== null}>
                Search
              </button>
            </form>
          </div>

          <ul className="guides">
            {guides.length === 0 ? (
              <li className="empty">
                No guides yet. Create a draft below, then submit and publish it.
              </li>
            ) : (
              guides.map((guide) => (
                <li key={guide.id} className="guide">
                  <div>
                    <strong>{guide.title}</strong>
                    <span className="slug">{guide.slug}</span>
                  </div>
                  <div className="guide-meta">
                    {guide.latestPublishedVersionNo !== null ? (
                      <span className="badge badge-published">
                        {guide.latestVersionStatus} v{guide.latestPublishedVersionNo}
                      </span>
                    ) : (
                      <span className="badge">unpublished</span>
                    )}
                    <span className="muted">versions: {guide.versionCount}</span>
                  </div>
                </li>
              ))
            )}
          </ul>

          <div className="form">
            <label>
              Slug
              <input
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
                placeholder="kv-storage"
              />
            </label>
            <label>
              Version №
              <input
                type="number"
                min={1}
                value={versionNo}
                onChange={(event) => setVersionNo(Number(event.target.value))}
              />
            </label>
            <label className="wide">
              Title
              <input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="Ключ хранилища"
              />
            </label>
            <label className="wide">
              Note (pinned as guide_version_items row)
              <textarea value={note} onChange={(event) => setNote(event.target.value)} rows={2} />
            </label>
            <label>
              Source revision
              <select
                value={sourceRevisionId}
                onChange={(event) => setSourceRevisionId(event.target.value)}
              >
                <option value="src-rev-1">src-rev-1</option>
                <option value="src-rev-2">src-rev-2</option>
              </select>
            </label>
          </div>

          <div className="actions">
            <button className="primary" onClick={() => void createdraft()} disabled={busy !== null}>
              Create draft
            </button>
            <button onClick={() => void submit()} disabled={busy !== null}>
              Submit v{versionNo}
            </button>
            <button onClick={() => void publish()} disabled={busy !== null}>
              Publish v{versionNo}
            </button>
            <button onClick={() => void refreshGuides(query)} disabled={busy !== null}>
              Refresh
            </button>
          </div>

          <div className="probes">
            <span className="probes-label">Invariant / resilience probes</span>
            <div className="actions">
              <button onClick={() => void commitHookProbe()} disabled={busy !== null}>
                Commit-hook failure (must roll back)
              </button>
              <button onClick={() => void holdTransaction()} disabled={busy !== null}>
                Hold tx 800ms (lease queue)
              </button>
              <button onClick={() => void busyActor()} disabled={busy !== null}>
                Busy actor 1200ms (health stays live)
              </button>
              <button onClick={() => void refreshHealth()} disabled={busy !== null}>
                Check health
              </button>
            </div>
          </div>

          <div className={lastError ? "notice notice-error" : "notice"}>
            <div>
              <strong>Status:</strong> {message}
            </div>
            {lastError ? (
              <div className="error-text">
                <strong>Last error:</strong> {lastError}
              </div>
            ) : null}
            {busy ? <div className="muted">running {busy}...</div> : null}
          </div>
        </section>

        <section className="card">
          <div className="card-head">
            <h2>Activity</h2>
            <span className="muted">
              {sidecar?.dbPath ? `db: ${sidecar.dbPath}` : "sidecar diagnostics on stderr only"}
            </span>
          </div>
          <div className="log" ref={logRef}>
            {activity.length === 0 ? (
              <div className="muted">No calls yet.</div>
            ) : (
              activity.map((line, index) => <div key={`${index}-${line}`}>{line}</div>)
            )}
          </div>
          <div className="howto">
            <h3>What to try</h3>
            <ol>
              <li>
                <strong>Create draft</strong> → <strong>Submit</strong> → <strong>Publish</strong>.
                Search <code>КЛЮЧ</code> or <code>КЛАДЕЗЬ</code>: Cyrillic matching goes through the
                top-level <code>casefold()</code> UDF.
              </li>
              <li>
                <strong>Commit-hook failure</strong> inserts a draft plus a failing probe row inside
                one transaction; the deferred check rejects COMMIT, the whole transaction rolls back
                and the structured error names <code>test_commit_probe_no_fail</code>.
              </li>
              <li>
                <strong>Hold tx 800ms</strong> occupies the transaction lease; the 2s health
                heartbeat and the activity log keep responding while queued RPCs wait for COMMIT.
              </li>
              <li>
                <strong>Busy actor 1200ms</strong> blocks the DB worker thread; <code>health</code>{" "}
                is answered on the main thread and stays immediate.
              </li>
            </ol>
            <p className="muted">
              Desktop commands exposed by Rust: rpc(method, params) and sidecar_status(). The
              sidecar is spawned directly (no shell), restarted with backoff on unexpected exit, and
              closed gracefully on app exit.
            </p>
          </div>
        </section>
      </main>
    </div>
  );
}
