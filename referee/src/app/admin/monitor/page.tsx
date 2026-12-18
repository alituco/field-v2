"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createSupabaseBrowserClient } from "@/lib/supabase-browser";
import { isStaffBrowserSession } from "@/lib/staff-browser-session";
import { formatVenueDateTime } from "@/lib/admin-game-time";
import { StaffInbox } from "@/components/staff-inbox";
import styles from "@/components/staff-ops.module.css";

const supabase = createSupabaseBrowserClient();
type Issue = { id: string; title: string; urgent: boolean; escalated: boolean; acknowledged: boolean; since: string };
type Game = {
  id: string; kind: "SOLO" | "CLAN"; city?: string; pitch: string; fieldId?: string; address?: string;
  startsAt: string; timezone: string; status: string; clock?: string; elapsed: number; home?: number; away?: number;
  referee?: string; phone?: string; email?: string; arrived: boolean; camera?: string;
  stream?: string; streaming?: boolean; recording?: boolean; offline?: boolean; preview?: string;
  lastSeen?: string; version?: string; platform?: string; cameraAvailable?: boolean; frames?: string;
  dropped?: string; diskMinutes?: number; lastTest?: string; streamTest?: string; pendingDevice?: string;
  issues: Issue[];
};
type Snapshot = {
  reportedAt: string; games: Game[]; smsAvailable: boolean;
  staff: { name: string; role: string; hasPhone: boolean; enabled: boolean; onDuty: boolean }[];
  delivery: { name: string; title: string; status: string; created: string }[];
  history: { kind: string; id: string; created: string; action: string; venue: string; actor?: string; reason?: string;
    transferred: boolean; previous?: string; assigned?: string }[];
};
function priority(game: Game) {
  if (game.issues.some(i => i.urgent && !i.acknowledged)) return 0;
  if (game.issues.some(i => !i.acknowledged)) return 1;
  if (game.status === "LIVE") return 2;
  if (game.issues.length) return 3;
  return game.status === "FINAL" ? 5 : 4;
}

function previewLink(stream?: string) {
  if (!stream || !/^https:\/\/customer-[\w-]+\.cloudflarestream\.com\/[\da-z-]+\/manifest\/video\.m3u8$/i.test(stream)) return null;
  return stream.replace(/manifest\/video\.m3u8$/, "iframe?muted=true");
}
const state = (v: string) => v.replaceAll("_", " ").toLowerCase();
const age = (seconds: number) => seconds < 60 ? seconds + "s" :
  seconds < 3600 ? Math.floor(seconds / 60) + "m" : Math.floor(seconds / 3600) + "h";

function GameCard({ game, snapshot, onAction, busy }: {
  game: Game; snapshot: string; onAction: (payload: Record<string, unknown>, replace?: boolean) => Promise<void>; busy: boolean;
}) {
  const [preview, setPreview] = useState(false);
  const delta = game.lastSeen ? Math.max(0, Math.floor((Date.parse(snapshot) - Date.parse(game.lastSeen)) / 1000)) : null;
  const fresh = delta !== null && delta <= 15;
  const show = (value: string | number | null | undefined) => fresh && value != null ? value : "Unknown";
  const link = previewLink(game.preview);
  const gameUrl = "/admin/games/" + game.kind.toLowerCase() + "/" + game.id;
  const label = [game.city || (game.kind === "CLAN" && "Bahrain"), game.pitch, game.fieldId && "Pitch " + game.fieldId.slice(0, 6).toUpperCase()].filter(Boolean).join(" · ");
  const started = game.status === "LIVE" || game.status === "FINAL";
  const unassigned = !game.referee;
  const clock = Math.floor(game.elapsed / 60) + ":" + String(game.elapsed % 60).padStart(2, "0");
  const feed = game.offline ? "Record only" : game.streaming ? "Sending" : "Not sending";
  const date = (v: string) => formatVenueDateTime(v, game.timezone);
  function retrySwitch() {
    if (!game.pendingDevice || !window.confirm("Finish the failed switch for " + label + " · " + date(game.startsAt) +
        "? This disables the previous video input.")) return;
    void onAction({ deviceKey: game.pendingDevice, matchKind: game.kind, matchId: game.id, replace: true }, true);
  }
  return <article className={styles.card + (priority(game) === 0 ? " " + styles.urgent : "")}>
    <div>
      <h2>{label}</h2>
      <small>{date(game.startsAt)}</small>
      {game.address && <p>{game.address}</p>}
    </div>
    {game.issues.map(issue => <div className={styles.issue + " " + styles.row} key={issue.id}>
      <div>
        <strong className={issue.urgent ? styles.error : ""}>{issue.title}</strong>
        <p><small>{issue.escalated && "Escalated · "}{date(issue.since)}</small></p>
      </div>
      {issue.acknowledged ? <small>Acknowledged</small> :
        <button type="button" disabled={busy} onClick={() => void onAction({ action: "ack", id: issue.id })}>Acknowledge</button>}
    </div>)}
    <div className={styles.row}>
      <strong className={styles.score}>{game.status}{started && " · " + (game.home ?? 0) + " – " + (game.away ?? 0) + " · " + clock}</strong>
      {game.clock && <small>{state(game.clock)}</small>}
    </div>
    <dl className={styles.facts}>
      <div><dt>Referee</dt><dd>{game.referee || "Unassigned"}{game.arrived && " · At venue"}</dd></div>
      <div><dt>Camera</dt><dd>{game.camera || "Unassigned"}{fresh && game.cameraAvailable === false && " · Disconnected"}</dd></div>
      <div><dt>Stream</dt><dd>{game.stream ? state(game.stream) : "Not set up"} · {show(game.streaming == null ? null : feed)}</dd></div>
      <div><dt>Local backup</dt><dd>{show(game.recording == null ? null : game.recording ? "Recording" : "Stopped")}</dd></div>
      <div><dt>Laptop</dt><dd>{[game.platform, game.version].filter(Boolean).join(" · ") || "Unknown"}</dd></div>
      <div><dt>Last report</dt><dd>{delta === null ? "Unknown" : age(delta) + " ago" + (!fresh ? " · Stale" : "")}</dd></div>
      <div><dt>Dropped frames</dt><dd>{show(game.dropped == null ? null : game.dropped + " / " + (game.frames ?? "—"))}</dd></div>
      <div><dt>Recording space</dt><dd>{show(game.diskMinutes == null ? null : game.diskMinutes + " min")}</dd></div>
    </dl>
    {(game.lastTest || game.streamTest) && <small>
      {game.lastTest && "Local test · " + date(game.lastTest)}
      {game.streamTest && " Stream test · " + date(game.streamTest)}
    </small>}
    <div className={styles.actions}>
      {game.pendingDevice && <button type="button" disabled={busy} onClick={retrySwitch}>Resolve failed switch</button>}
      {game.status !== "FINAL" && game.status !== "CANCELLED" && <a href={gameUrl + "?assign=1"}>{unassigned ? "Assign referee" : "Reassign"}</a>}
      {(game.phone || game.email) && <a href={game.phone ? "tel:" + game.phone : "mailto:" + encodeURIComponent(game.email!)}>
        {game.phone ? "Call referee" : "Email referee"}</a>}
      <a href={gameUrl}>Game detail</a>
      <a href={"/admin/recordings?matchId=" + game.id}>Review replay</a>
      {link && <button type="button" onClick={() => setPreview(!preview)}>{preview ? "Close preview" : "Preview video"}</button>}
    </div>
    {link && preview && <iframe src={link} className={styles.preview} allow="autoplay; fullscreen" allowFullScreen title={label} />}
  </article>;
}

export default function MonitorPage() {
  const [token, setToken] = useState<string | null>(null);
  const [sessionChecked, setSessionChecked] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);

  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      const next = isStaffBrowserSession(session) ? session.access_token : null;
      setToken(next); setSessionChecked(true);
      if (!next) { sequence.current++; setSnapshot(null); }
    });
    return () => data.subscription.unsubscribe();
  }, []);

  const load = useCallback(async () => {
    if (!token) return;
    const id = ++sequence.current;
    try {
      const response = await fetch("/api/referee/ops?view=monitor", { headers: { Authorization: "Bearer " + token },
        cache: "no-store", signal: AbortSignal.timeout(9000) });
      const data = await response.json();
      if (sequence.current !== id) return;
      if (!response.ok || !Array.isArray(data.games)) throw new Error(data.error || "Could not load the monitor.");
      setSnapshot(data);
      setError("");
    } catch (issue) {
      if (sequence.current === id) {
        setSnapshot(null);
        setError(issue instanceof Error ? issue.message : "Monitor unavailable. Refresh to try again.");
      }
    }
  }, [token]);

  useEffect(() => {
    setSnapshot(null);
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 10000);
    window.addEventListener("focus", load);
    return () => { sequence.current++; window.clearInterval(timer); window.removeEventListener("focus", load); };
  }, [load]);

  async function action(payload: Record<string, unknown>, replace = false) {
    setBusy(true); setActionMessage("");
    try {
      const result = await fetch(replace ? "/api/referee/broadcast-pairing" : "/api/referee/ops", {
        method: replace ? "DELETE" : "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await result.json();
      if (!result.ok) throw new Error(data.error || "Could not save.");
      setActionMessage(replace ? "The switch is complete. Pair the new laptop." : "Acknowledged.");
    } catch (issue) {
      setActionMessage(issue instanceof Error ? issue.message : "Could not save. Check your connection.");
    } finally {
      await load(); setBusy(false);
    }
  }

  return <main className={styles.monitor}>
    <nav><a href="/admin">Operations</a><a href="/admin/recordings">Recordings</a><a href="/">Field Ops</a>
      {token && snapshot && <StaffInbox accessToken={token} />}</nav>
    <div className={styles.row}>
      <h1>Live monitor</h1>
      {token && <button onClick={() => void load()} type="button">Refresh</button>}
    </div>
    {error && <p className={styles.error} role="alert">{error}</p>}
    {sessionChecked && !token ? <p><a href="/">Sign in to Field Ops</a> with your admin account.</p> :
      !snapshot && !error && <p>Loading games…</p>}
    {token && snapshot && <>
      <small>Updated {new Date(snapshot.reportedAt).toLocaleTimeString()} · Refreshes every 10 seconds</small>
      {actionMessage && <p role="status">{actionMessage}</p>}
      <section className={styles.grid} aria-label="Pitches">
        {!snapshot.games.length && <p>No active games or games scheduled in the next 24 hours.</p>}
        {[...snapshot.games].sort((a, b) => priority(a) - priority(b)).map(game =>
          <GameCard key={game.kind + game.id} game={game} snapshot={snapshot.reportedAt} onAction={action} busy={busy} />)}
      </section>
      <details><summary>Staff contacts and text delivery · {snapshot.smsAvailable ? "Enabled" : "SMS off"}</summary>
        <div className={styles.list}>
          {!snapshot.smsAvailable && <p>Staff messages appear in the inbox. SMS is disabled here.</p>}
          {snapshot.staff.map((member, index) => <p key={index}>{member.name} · {member.role}
            {member.role === "admin" && (member.onDuty ? " · On duty" : " · Off duty")}
            {" · "}{!member.hasPhone ? "No verified number" : member.enabled ? "Texts enabled" : "Opted out"}</p>)}
          <h3>Pending and unsuccessful messages</h3>
          {!snapshot.delivery.length && <small>None in the past 48 hours.</small>}
          {snapshot.delivery.map((item, index) => <p key={index}>{item.name} · {item.title} · <strong>{state(item.status)}</strong>
            <small> · {new Date(item.created).toLocaleString()}</small></p>)}
        </div>
      </details>
      <details><summary>Recent staff changes</summary><div className={styles.list}>
        {snapshot.history.map((item, index) => <p key={index}>
          <strong>{item.venue} · {state(item.action)}</strong> · {item.actor ?? "System"}
          {(item.previous || item.assigned) && " · " + [item.previous, item.assigned].filter(Boolean).join(" → ")}
          {item.transferred && " · Laptop transferred"}{item.reason && " · " + item.reason}
          <small> · {new Date(item.created).toLocaleString()}</small>
        </p>)}
      </div></details>
    </>}
  </main>;
}
