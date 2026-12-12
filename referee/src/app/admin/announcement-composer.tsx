"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { parseAnnouncement, type Announcement } from "@/lib/admin-announcements";
import type { AdminCity } from "@/lib/admin-cities";
import styles from "./fields-panel.module.css";

function readPending(key: string) {
  try { return parseAnnouncement(JSON.parse(sessionStorage.getItem(key) ?? "null")); }
  catch { return null; }
}

function remember(key: string, attempt: Announcement | null) {
  try {
    if (attempt) sessionStorage.setItem(key, JSON.stringify(attempt));
    else sessionStorage.removeItem(key);
  } catch { /* The in-memory retry still works when storage is blocked. */ }
}

type Props = {
  accessToken: string;
  adminId: string;
  cities: AdminCity[];
  onClose: (notice?: string) => void;
};

export function AnnouncementComposer({ accessToken, adminId, cities, onClose }: Props) {
  const storageKey = `fieldrush-announcement-pending:${adminId}`;
  const [review, setReview] = useState<Announcement | null>(() => readPending(storageKey));
  const [pending, setPending] = useState(Boolean(review));
  const [audience, setAudience] = useState("");
  const [hours, setHours] = useState(24);
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const available = cities.filter((city) => city.active && city.id !== "global");
  const target = review?.audience === "global" ? "all cities" :
    available.find((city) => city.id === review?.audience)?.displayName;

  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // The compose form is taller than the review, especially on phones.
    window.scrollTo(0, 0);
    heading.current?.focus({ preventScroll: true });
  }, [review, pending]);

  function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setConfirmed(false);
    try {
      setReview(parseAnnouncement({ publicationId: crypto.randomUUID(), audience, title, body: message, reason,
        expiresAt: new Date(Date.now() + hours * 3_600_000).toISOString() }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Review your announcement.");
    }
  }

  async function publish() {
    if (saving || !review || !target || !confirmed) return;
    if (Date.parse(review.expiresAt) <= Date.now()) {
      setError("This announcement has expired.");
      return;
    }
    setSaving(true);
    setError("");
    // A timeout can happen after commit. Freeze the exact payload before the
    // first request, including its ID and expiry, even across a tab refresh.
    remember(storageKey, review);
    try {
      const response = await fetch("/api/referee/admin/announcements", {
        method: "POST", cache: "no-store", signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "application/json", authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ ...review, confirmedAudience: review.audience }),
      });
      if (!pending && [400, 401, 403].includes(response.status)) {
        remember(storageKey, null);
        setError(response.status === 400 ? "Check the audience and expiry, then preview again." :
          "Sign in with an active admin account to publish.");
        setReview(null);
        return;
      }
      const result = await response.json();
      if (!response.ok || result?.id !== review.publicationId || result.audience !== review.audience ||
        !Number.isSafeInteger(result.recipients) || result.recipients < 0) throw new Error();
      remember(storageKey, null);
      onClose(`Announcement ${result.alreadyPublished ? "already published" : "published"} to ${target}. ` +
        `${result.recipients} ${result.recipients === 1 ? "player received" : "players received"} it in Activity. Phone delivery depends on device settings.`);
    } catch {
      setPending(true);
      setConfirmed(false);
    } finally { setSaving(false); }
  }

  const back = <button className={styles.back} type="button" disabled={saving} onClick={() => onClose()}>← All cities</button>;
  const alert = error ? <div className="admin-banner danger" role="alert">{error}</div> : null;
  const optIn = "Only players who opted into News and offers receive this in Activity. Players with phone alerts enabled may also see the message on their lock screen.";

  if (review) return <div className={styles.editor}>
    {back}
    <header><span className="admin-eyebrow">News and offers</span><h2 ref={heading} tabIndex={-1}>Review announcement</h2><p>{optIn}</p></header>
    {alert}
    {pending && <div className="admin-banner danger" role="alert">
      Publication is unconfirmed. The message may already be live. Retry with the same ID to avoid a duplicate.
    </div>}
    <article className={styles.card} aria-label="Player preview">
      <span className="admin-eyebrow">Player preview</span>
      <h3>{review.title}</h3><p>{review.body}</p>
    </article>
    <div className={styles.help}>
      <strong>{target ? `For opted-in players in ${target}` : "This audience is no longer available"}</strong>
      <br />Expires {new Date(review.expiresAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} in your local time.
      {pending && <div>Publication ID {review.publicationId}</div>}
    </div>
    {target && <label className={styles.toggle}>
      <input type="checkbox" checked={confirmed} disabled={saving} onChange={(event) => setConfirmed(event.target.checked)} />
      I confirm publication to opted-in players in {target}.
    </label>}
    <footer className={styles.editorFooter}>
      {!pending && <button type="button" className="admin-secondary-button" disabled={saving}
        onClick={() => { setReview(null); setError(""); }}>Edit announcement</button>}
      <button type="button" className="admin-primary-button" disabled={saving || !confirmed || !target} onClick={() => void publish()}>
        {saving ? "Publishing…" : pending ? "Retry same announcement" : "Publish announcement"}
      </button>
    </footer>
    {pending && <details className={styles.help}>
      <summary>Resolve without retrying</summary>
      <p>Clearing this recovery record cannot recall a published announcement. Check the publication ID before starting another.</p>
      <label className={styles.toggle}><input type="checkbox" checked={checked} disabled={saving}
        onChange={(event) => setChecked(event.target.checked)} />I checked this publication’s status.</label>
      <div><button type="button" className="admin-secondary-button" disabled={saving || !checked}
        onClick={() => { remember(storageKey, null); onClose(); }}>Clear recovery record</button></div>
    </details>}
  </div>;

  return <form className={styles.editor} onSubmit={preview}>
    {back}
    <header><span className="admin-eyebrow">News and offers</span><h2 ref={heading} tabIndex={-1}>New announcement</h2><p>{optIn}</p></header>
    {alert}
    <fieldset className={styles.formFields}><section>
      <div className={styles.row}>
        <label><span>Audience</span><select value={audience} required onChange={(event) => setAudience(event.target.value)}>
          <option disabled value="">Choose an audience</option>
          {available.map((city) => <option key={city.id} value={city.id}>{city.displayName}</option>)}
          <option value="global">All cities (global)</option>
        </select></label>
        <label><span>Expires after preview</span><select value={hours} onChange={(event) => setHours(Number(event.target.value))}>
          {[6, 24, 48, 72].map((value) => <option key={value} value={value}>{value} hours</option>)}
        </select></label>
      </div>
      <label><span>Title</span><input value={title} required minLength={2} maxLength={120} onChange={(event) => setTitle(event.target.value)} /></label>
      <label><span>Message</span><textarea rows={4} value={message} required minLength={2} maxLength={300} onChange={(event) => setMessage(event.target.value)} /></label>
      <label><span>Internal reason</span><textarea rows={2} value={reason} required minLength={10} maxLength={1000}
        onChange={(event) => setReason(event.target.value)} /><small>For the audit record only. Players never see this. Use at least 10 characters.</small></label>
    </section></fieldset>
    <footer className={styles.editorFooter}><p>Review the message and confirm the audience before publishing.</p>
      <button className="admin-primary-button" disabled={!audience} type="submit">Preview announcement</button>
    </footer>
  </form>;
}
