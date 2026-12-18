"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createSupabaseBrowserClient } from "@/lib/supabase-browser";
import { isStaffBrowserSession, STAFF_SIGN_IN_REQUIRED } from "@/lib/staff-browser-session";
import { formatVenueDateTime } from "@/lib/admin-game-time";
import styles from "./recordings.module.css";

type Period = { start: string | null; end: string; reason?: string };
type Recording = {
  uploadId: string; deviceKey?: string; status: string; start: string; end: string | null; name?: string;
  size?: number; fingerprint?: string; clockUncertaintyMs: number | null; referee: string; laptop: string;
  expiresAt?: string; gaps?: Period[]; history: Period[]; reason?: string; reviewer?: string; reviewedAt?: string;
  game: { matchId: string; matchLabel: string; venue: string; pitch: string; city: string; timezone: string; startsAt: string | null };
};
type Preview = {
  uploadId: string; previewKey: string; status: string; previewUrl: string; duration: number; gameStatus: string;
  existingReplay?: string; isCurrent: boolean; needsReview: boolean; kickoff: string | null; finalWhistle: string | null;
  goals: { id: string; minute: number; second: number }[]; positions: Record<string, number>;
};
type View = "queue" | "history" | "access";

const labels: Record<string, string> = {
  PENDING_REVIEW: "Awaiting review", ATTACHING: "Publication interrupted", ATTACHED: "Published",
  REJECTED: "Rejected", REUPLOAD_REQUESTED: "New upload requested", ACCESS: "Upload access",
  PREPARING: "Preparing", UPLOADING: "Uploading", FAILED: "Failed",
};
const date = (value: string | null | undefined, row: Recording) => value ? formatVenueDateTime(value, row.game.timezone) : "Unknown";
const duration = (seconds: number) => [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60]
  .map(value => String(value).padStart(2, "0")).join(":");
const summary = (row: Recording) => [row.game.city, row.game.pitch || row.game.venue, date(row.game.startsAt, row)].filter(Boolean).join(" · ");
const api = "/api/referee/admin/recordings";

function Periods({ title, periods, row }: { title: string; periods: Period[]; row: Recording }) {
  if (!periods.length) return null;
  return <details className={styles.periods}><summary>{title} ({periods.length})</summary>
    {periods.map((period, index) => <p key={index}>{period.reason && <strong>{period.reason} </strong>}
      {date(period.start, row)} – {date(period.end, row)}</p>)}
  </details>;
}

function RecordingPreview({ row, preview, busy, submit }: {
  row: Recording; preview: Preview; busy: boolean; submit: (action: string, input?: Record<string, unknown>) => void;
}) {
  const [reason, setReason] = useState("");
  const [positions, setPositions] = useState<Record<string, string>>(() =>
    Object.fromEntries(preview.goals.map(goal => [goal.id, String(preview.positions[goal.id] ?? "")])));
  const fullMatch = Boolean(preview.kickoff && preview.finalWhistle &&
    Date.parse(row.start) <= Date.parse(preview.kickoff) && Date.parse(row.start) + 1000 * preview.duration >= Date.parse(preview.finalWhistle)
    && (!row.end || Date.parse(row.end) >= Date.parse(preview.finalWhistle)));
  const attached = preview.status === "ATTACHED";
  const canPublish = preview.gameStatus === "FINAL" && fullMatch;
  const details = { uploadId: row.uploadId, previewKey: preview.previewKey };
  function decide(action: "approve" | "reject" | "request") {
    const prompt = action === "approve" ? (preview.existingReplay ? "Replace the current replay with this recording?" : "Publish this recording for players?")
      : action === "reject" ? "Reject this recording?" : "Ask the referee for a new upload?";
    if (window.confirm(prompt + "\n" + summary(row) + "\n" + row.name)) {
      submit(action, { ...details, reason: reason.trim(), confirmReplace: Boolean(preview.existingReplay) });
    }
  }
  return <section className={styles.review} aria-label="Review recording">
    <iframe title="Recording preview" src={preview.previewUrl} allowFullScreen allow="encrypted-media; picture-in-picture"
      referrerPolicy="no-referrer" className={styles.video} />
    <p>{attached ? "Published replay" : "Admin preview"} · {duration(preview.duration)} · Preview link expires in an hour</p>
    <dl className={styles.metadata}>
      <dt>Game</dt><dd>{preview.gameStatus} · {date(preview.kickoff, row)} – {date(preview.finalWhistle, row)}</dd>
      <dt>Recorded</dt><dd>{date(row.start, row)} – {date(row.end ?? new Date(Date.parse(row.start) + preview.duration * 1000).toISOString(), row)}</dd>
      <dt>Clock uncertainty</dt><dd>{row.clockUncertaintyMs == null ? "Unknown" : row.clockUncertaintyMs + " ms"}</dd>
      <dt>Connection gaps</dt><dd>{row.gaps?.length || "None reported"}</dd>
      <dt>File</dt><dd>{row.name} · {(Number(row.size) / (1024 ** 3)).toFixed(2)} GiB</dd>
      {row.fingerprint && <><dt>SHA-256</dt><dd><code>{row.fingerprint}</code></dd></>}
    </dl>
    <Periods title="Connection gaps" periods={row.gaps ?? []} row={row} />
    <Periods title="Earlier broadcast attempts" periods={row.history} row={row} />
    {preview.needsReview && <p>Check the full game for missing footage before publishing.</p>}
    {preview.existingReplay && /^https:\/\//i.test(preview.existingReplay) &&
      <p><a href={preview.existingReplay} target="_blank" rel="noopener noreferrer">Open current replay</a></p>}
    {!attached && <>
      {preview.gameStatus !== "FINAL" && <p className={styles.warning}>Confirm the final score in Field Ops before publishing.</p>}
      {!fullMatch && <p className={styles.warning}>Full match coverage could not be verified. Check kickoff, the final whistle and the file duration.</p>}
      <button className={styles.primary} disabled={busy || !canPublish} onClick={() => decide("approve")}>
        {preview.status === "ATTACHING" ? "Retry publication" : preview.existingReplay ? "Approve and replace replay" : "Approve and publish"}
      </button>
      {preview.status === "PENDING_REVIEW" && <div className={styles.corrections}>
        <label>Reason for the referee<textarea value={reason} placeholder="Explain what needs to change" maxLength={500}
          onChange={event => setReason(event.target.value)} /></label>
        <div className={styles.actions}>
          <button disabled={busy || !reason.trim()} onClick={() => decide("request")}>Request new upload</button>
          <button className={styles.reject} disabled={busy || !reason.trim()} onClick={() => decide("reject")}>Reject</button>
        </div>
      </div>}
    </>}
    {attached && preview.isCurrent && preview.goals.length > 0 && <form className={styles.corrections} onSubmit={event => {
      event.preventDefault();
      const values = Object.fromEntries(Object.entries(positions).filter(([, value]) => value.trim()).map(([id, value]) => [id, Number(value)]));
      if (window.confirm("Save these goal times and hide highlights for blank entries?")) submit("align", { ...details, positions: values });
    }}>
      <h3>Goal highlights</h3>
      <p>Enter each goal’s position in the replay in seconds. Leave uncertain goals blank to hide their highlights.</p>
      {preview.goals.map((goal, index) => <label className={styles.goal} key={goal.id}>
        Goal {index + 1} · {goal.minute}:{String(goal.second).padStart(2, "0")}
        <input type="number" step="0.01" min="0" max={Math.max(0, preview.duration - 0.01)} value={positions[goal.id] ?? ""}
          placeholder="Seconds" onChange={event => setPositions({ ...positions, [goal.id]: event.target.value })} />
      </label>)}
      <button disabled={busy}>Save goal times</button>
    </form>}
  </section>;
}

export default function RecordingReviewPage() {
  const supabase = useMemo(() => createSupabaseBrowserClient(), []);
  const [view, setView] = useState<View>("queue");
  const [page, setPage] = useState(0);
  const [items, setItems] = useState<Recording[]>([]);
  const [hasNext, setHasNext] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [filtered, setFiltered] = useState(false);
  const [revision, setRevision] = useState(0);
  const request = useCallback(async (path: string, body?: Record<string, unknown>) => {
    const { data } = await supabase.auth.getSession();
    if (!isStaffBrowserSession(data.session)) throw new Error(STAFF_SIGN_IN_REQUIRED);
    const response = await fetch(path, {
      method: body ? "POST" : "GET", cache: "no-store",
      headers: { Authorization: "Bearer " + data.session.access_token, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not load recordings.");
    return result;
  }, [supabase]);
  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_OUT" || (session && !isStaffBrowserSession(session))) {
        setItems([]); setPreview(null); setError(STAFF_SIGN_IN_REQUIRED);
      }
    });
    return () => data.subscription.unsubscribe();
  }, [supabase]);
  useEffect(() => {
    let active = true;
    setError(""); setLoading(true); setPreview(null); setItems([]);
    const params = new URLSearchParams({ view, page: String(page) });
    const search = new URLSearchParams(window.location.search);
    for (const key of ["matchId", "uploadId"]) if (search.has(key)) params.set(key, search.get(key)!);
    setFiltered(params.has("matchId") || params.has("uploadId"));
    request(api + "?" + params).then(result => {
      if (active) { setItems(result.items); setHasNext(result.hasNext); }
    }).catch(problem => { if (active) setError(problem.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [view, page, request, revision]);
  function refresh() { setRevision(value => value + 1); }
  async function submit(action: string, input: Record<string, unknown> = {}) {
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await request(api, { action, ...input });
      if (action === "preview") { setPreview(result); return; }
      const messages: Record<string, string> = {
        approve: "Replay published. You can adjust goal times in Upload history.",
        request: "New upload requested.", reject: "Recording rejected.", align: "Goal times saved.",
        extend: "Upload access renewed for seven days. The referee can retry from the laptop.",
      };
      setNotice(messages[action]); refresh();
    } catch (problem) { setError(problem instanceof Error ? problem.message : "Please try again."); }
    finally { setBusy(false); }
  }
  return <main className={styles.shell}>
    <a href="/admin">← Field Ops</a>
    <header><div><span className="admin-eyebrow">Broadcasts</span><h1>Recordings</h1></div>
      <button disabled={busy || loading} onClick={refresh}>Refresh</button>
    </header>
    <nav className={styles.actions} aria-label="Recording views">
      {(["queue","history","access"] as View[]).map((key, i) => <button key={key} disabled={busy} aria-pressed={view === key}
        onClick={() => { setView(key); setPage(0); setNotice(""); }}>{["Review queue","Upload history","Renew access"][i]}</button>)}
    </nav>
    {filtered && <p>Showing selected game or upload. <a href="/admin/recordings">View all recordings</a></p>}
    {error && <p role="alert" className={styles.warning}>{error} <a href="/">Field Ops sign-in</a></p>}
    {notice && <p role="status">{notice}</p>}
    {loading ? <p role="status">Loading recordings…</p> : !error && !items.length && <div className={styles.empty}>
      {view === "queue" ? "No recordings awaiting review." : view === "history" ? "No other uploads." : "No recording permissions due for renewal."}
    </div>}
    {items.map(row => <article key={row.uploadId || row.deviceKey} className={styles.card}>
      <span className="admin-eyebrow">{labels[row.status]}</span>
      <h2>{row.game.matchLabel}</h2><p>{summary(row)}</p>
      <p>{row.referee || "Unknown referee"} · {row.laptop || "Unknown laptop"}</p>
      {row.name && <p>{row.name} · {date(row.start, row)}</p>}
      {row.reviewer && <p>Reviewed by {row.reviewer} · {date(row.reviewedAt, row)}</p>}
      {row.reason && <p>{row.reason}</p>}
      {row.status === "ACCESS" && <>
        <p>Upload deadline · {date(row.expiresAt, row)}</p>
        <button disabled={busy} onClick={() => {
          if (window.confirm("Allow uploads for another seven days?\n" + summary(row))) submit("extend", { deviceKey: row.deviceKey });
        }}>Renew for seven days</button>
      </>}
      {["PENDING_REVIEW","ATTACHING","ATTACHED"].includes(row.status) &&
        <button disabled={busy} onClick={() => preview?.uploadId === row.uploadId ? setPreview(null) : submit("preview", { uploadId: row.uploadId })}>
          {preview?.uploadId === row.uploadId ? "Close preview" : row.status === "ATTACHED" ? "Review goal times" : "Preview recording"}
        </button>}
      {preview && preview.uploadId === row.uploadId &&
        <RecordingPreview key={preview.previewKey} row={row} preview={preview} busy={busy} submit={submit} />}
    </article>)}
    {!loading && (page > 0 || hasNext) && <footer className={styles.actions}>
      <button disabled={busy || !page} onClick={() => setPage(page - 1)}>Previous</button>
      <button disabled={busy || !hasNext} onClick={() => setPage(page + 1)}>Next</button>
    </footer>}
  </main>;
}
