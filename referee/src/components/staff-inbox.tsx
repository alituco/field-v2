"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import styles from "./staff-ops.module.css";

type Shift = { kind: string; id: string; label: string; address?: string; arrived: boolean; canArrive: boolean };
type Message = { id: string; kind: string; targetId: string; title: string; description: string; read: boolean;
  created: string; withdrawn: boolean; admin: boolean; review: boolean; incidentId?: string; acknowledged: boolean };
type Inbox = { shifts: Shift[]; messages: Message[]; isAdmin: boolean; onDuty: boolean;
  smsAvailable: boolean; smsEnabled: boolean; phone?: string };

const keyOf = (shift: Shift) => shift.kind + ":" + shift.id;

export function StaffInbox({ accessToken, onSelectGame, refreshGames }: {
  accessToken: string;
  onSelectGame?: (key: string) => void;
  refreshGames?: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [inbox, setInbox] = useState<Inbox | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [consent, setConsent] = useState(false);
  const [requested, setRequested] = useState(false);
  const previous = useRef<string | null>(null);
  const generation = useRef(0);
  const reload = useCallback(async () => {
    const id = ++generation.current;
    try {
      const result = await fetch("/api/referee/ops", { cache: "no-store",
        headers: { Authorization: "Bearer " + accessToken } });
      const data = await result.json() as Inbox;
      if (!result.ok || !Array.isArray(data.shifts) || !Array.isArray(data.messages)) throw new Error();
      if (id !== generation.current) return;
      setInbox(data);
      const identity = data.shifts.map(s => keyOf(s) + s.label).sort().join("|");
      if (previous.current !== null && previous.current !== identity) void refreshGames?.();
      previous.current = identity;
      if (onSelectGame) {
        const url = new URL(window.location.href);
        const requestedGame = url.searchParams.get("game");
        const shift = data.shifts.find(s => keyOf(s) === requestedGame);
        if (requestedGame || url.searchParams.get("inbox")) {
          url.searchParams.delete("game");
          url.searchParams.delete("inbox");
          window.history.replaceState(window.history.state, "", url);
          if (shift) onSelectGame(keyOf(shift));
          else {
            if (requestedGame) setNotice("That game is no longer in your active assignments.");
            dialog.current?.showModal();
          }
        }
      }
    } catch {
      if (id === generation.current) {
        setInbox(null);
        setError("Could not load your inbox. Try again.");
      }
    }
  }, [accessToken, onSelectGame, refreshGames]);

  useEffect(() => {
    setInbox(null);
    previous.current = null;
    void reload();
    const timer = window.setInterval(() => { if (!document.hidden) void reload(); }, 20_000);
    window.addEventListener("focus", reload);
    return () => { generation.current++; window.clearInterval(timer); window.removeEventListener("focus", reload); };
  }, [reload]);

  async function act(action: string, options: Record<string, unknown> = {}) {
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await fetch("/api/referee/ops", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + accessToken },
        body: JSON.stringify({ action, ...options }),
      });
      const body = await result.json();
      if (!result.ok) throw new Error(body.error || "Unable to save.");
      if (action === "request") { setRequested(true); setNotice("Check your phone for a verification code."); }
      if (action === "confirm" || action === "disable") {
        setRequested(false); setConsent(false); setPhone(""); setCode("");
        setNotice(action === "disable" ? "Text alerts are off." : "Phone verified. Text alerts are on.");
      }
      await reload();
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Check your connection.");
    } finally {
      setBusy(false);
    }
  }
  function openGame(shift: Shift) {
    const key = keyOf(shift);
    if (!onSelectGame) { window.location.assign("/?game=" + key); return; }
    onSelectGame(key);
    dialog.current?.close();
    void refreshGames?.();
  }
  const unread = inbox?.messages.filter(m => !m.read && !m.withdrawn).length || 0;

  return <>
    <button type="button" className={styles.inboxButton} aria-label={"Staff inbox, " + unread + " unread"} onClick={() => {
      setError(""); setNotice(""); dialog.current?.showModal(); void reload();
    }}>
      Inbox{unread > 0 && <b>{unread}</b>}
    </button>
    <dialog className={styles.dialog} ref={dialog} aria-label="Staff inbox">
      <div className={styles.inboxHeading}><h2>Inbox</h2>
        <button type="button" onClick={() => dialog.current?.close()}>Close</button>
      </div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!inbox ? <button type="button" onClick={() => { setError(""); void reload(); }}>Refresh inbox</button> : <>
        <details className={styles.preferences}>
          <summary>Text alerts · {inbox.smsEnabled && inbox.smsAvailable ? "On" : "Off"}{inbox.isAdmin && (inbox.onDuty ? " · On duty" : " · Off duty")}</summary>
          <div className={styles.form}>
            {inbox.isAdmin && <label className={styles.check}>
              <input type="checkbox" checked={inbox.onDuty} disabled={busy} onChange={() => void act(inbox.onDuty ? "duty_off" : "duty_on")} />
              On duty for admin text alerts
            </label>}
            {inbox.smsEnabled && <button disabled={busy} type="button" onClick={() => void act("disable")}>
              Stop texts to {inbox.phone}
            </button>}
            {!inbox.smsAvailable ? <p>SMS is disabled here. All alerts still appear in your inbox.</p> : <>
              <label>{inbox.smsEnabled ? "Change number" : "Staff phone"}
                <input type="tel" autoComplete="tel" value={phone} placeholder="+1 or +973" disabled={busy || requested}
                  maxLength={24} onChange={e => setPhone(e.target.value)} />
              </label>
              {!requested ? <>
                <label className={styles.check}>
                  <input type="checkbox" disabled={busy} checked={consent} onChange={e => setConsent(e.target.checked)} />
                  I agree to Fieldrush shift and match alerts by SMS. Message frequency varies. Message and data rates may apply.
                  Reply STOP or turn off texts here.
                </label>
                <button type="button" disabled={busy || !consent || !phone.trim()} onClick={() => void act("request", { phone, consent })}>Send code</button>
              </> : <>
                <label>Verification code<input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={10} value={code}
                  onChange={e => setCode(e.target.value)} /></label>
                <button type="button" disabled={busy || code.length < 4} onClick={() => void act("confirm", { phone, code })}>Verify and enable texts</button>
                <button type="button" disabled={busy} onClick={() => { setRequested(false); setCode(""); }}>Change or resend</button>
              </>}
            </>}
          </div>
        </details>
        {inbox.shifts.length > 0 && <h3>My shifts</h3>}
        {inbox.shifts.map(shift => <article key={keyOf(shift)} className={styles.message}>
          <strong>{shift.label}</strong>{shift.address && <small>{shift.address}</small>}
          <div className={styles.actions}>
            <button type="button" onClick={() => openGame(shift)}>Open game</button>
            {shift.arrived ? <small>Checked in</small> : shift.canArrive &&
              <button type="button" disabled={busy} onClick={() => void act("arrive", { kind: shift.kind, id: shift.id })}>At venue</button>}
          </div>
        </article>)}
        <div className={styles.row}><h3>Messages</h3>
          {unread > 0 && <button disabled={busy} type="button" onClick={() => void act("read")}>Mark all read</button>}
        </div>
        {!inbox.messages.length && <p>No new messages.</p>}
        {inbox.messages.map(message => {
          const shift = inbox.shifts.find(s => s.kind === message.kind && s.id === message.targetId);
          return <article key={message.id} className={styles.message}>
            <strong>{!message.read && !message.withdrawn && "● "}{message.title}</strong>
            <span>{message.description}</span>
            <small>{new Date(message.created).toLocaleString()}{message.withdrawn ? " · Closed" : message.acknowledged ? " · Acknowledged" : ""}</small>
            {!message.withdrawn && <div className={styles.actions}>
              {message.incidentId && !message.acknowledged &&
                <button disabled={busy} type="button" onClick={() => void act("ack", { id: message.incidentId })}>Acknowledge</button>}
              {message.admin ? <a href={message.review ? "/admin/recordings?matchId=" + message.targetId : "/admin/monitor"}>
                {message.review ? "Review recording" : "Open monitor"}</a> :
                shift ? <button type="button" onClick={() => openGame(shift)}>Open game</button> : null}
            </div>}
          </article>;
        })}
      </>}
    </dialog>
  </>;
}
