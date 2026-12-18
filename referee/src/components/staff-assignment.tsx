"use client";

import { useState } from "react";
import type { AssignableFixture, RefereeAssignmentsResponse } from "@/lib/types";
import styles from "./staff-ops.module.css";

export function StaffAssignment({ game, referees, accessToken, onSaved }: {
  game: AssignableFixture;
  referees: RefereeAssignmentsResponse["referees"];
  accessToken: string;
  onSaved: (notice: string) => Promise<void>;
}) {
  const [ref, setRef] = useState(game.assignedRefereeId ?? "");
  const [camera, setCamera] = useState(game.cameraLabel ?? "");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const live = game.status === "LIVE";
  const changed = ref !== (game.assignedRefereeId ?? "") || camera.trim() !== (game.cameraLabel ?? "");
  const handover = Boolean(live || game.paired || game.assignedRefereeId && ref !== game.assignedRefereeId);
  const selected = referees.find(item => item.profileId === ref);
  async function save() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/referee/assignments", {
        method: "POST", headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          fixtureId: game.id, matchKind: game.matchKind, refereeId: ref || null, revision: game.revision ?? null,
          cameraLabel: camera.trim(), reason, confirmHandover: confirmed,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not save the assignment.");
      await onSaved([selected ? selected.displayName + " is assigned." : "Assignment removed.",
        result.transferred && "The paired laptop stayed connected.", result.warning].filter(Boolean).join(" "));
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "Check your connection and refresh.");
    } finally {
      setBusy(false);
    }
  }

  return <div className={styles.form}>
    <p>{[game.city, game.venue, game.fieldId && "Pitch " + game.fieldId.slice(0, 6).toUpperCase(),
      game.matchDate, game.timeSlot, game.timezone].filter(Boolean).join(" · ")}</p>
    <label>Assigned official
      <select disabled={busy} value={ref} onChange={e => { setRef(e.target.value); setConfirmed(false); }}>
        <option value="" disabled={live}>Unassigned</option>
        {referees.map(r => <option key={r.profileId} value={r.profileId}>{r.displayName} · {r.email}</option>)}
      </select>
    </label>
    {ref && <label>Fieldrush camera
      <input disabled={busy || live && Boolean(game.cameraLabel)} placeholder="Camera label" maxLength={48}
        value={camera} onChange={e => { setCamera(e.target.value); setConfirmed(false); }} />
    </label>}
    {handover && changed && <>
      <label>Reason for this change
        <input maxLength={300} value={reason} disabled={busy} onChange={e => setReason(e.target.value)} />
      </label>
      <label className={styles.check}>
        <input type="checkbox" disabled={busy} checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
        {ref ? "Confirm " + (selected?.displayName ?? "referee") + " on " + game.venue + (game.paired ? ". Keep the paired laptop connected." : ".")
          : "Remove this referee and disconnect any idle laptop."}
      </label>
    </>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    <button className={styles.primary} type="button" onClick={() => void save()} disabled={busy || !changed ||
      (Boolean(ref) && (!selected || !camera.trim())) || (handover && (!confirmed || reason.trim().length < 3))}>
      {busy ? "Saving…" : !ref && game.assignedRefereeId ? "Remove assignment" : "Save assignment"}
    </button>
  </div>;
}
