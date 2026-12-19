"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { RefereeFixture } from "@/lib/types";
import {
  assigned, exchange, lineupError, moved, opposite, place, requiresAgreement, reviewLabel, sameUnit,
  rosterSnapshot, startingLineup, teamMoves, teamName, teams, teamStats, unitFor,
  type Lineup, type Side, type Slot,
} from "@/lib/team-swaps";
import { formatPlayerSr } from "@/lib/open-queue-ratings";
import styles from "./team-swap-dialog.module.css";

const reasons = ["Balance teams", "Player request", "Attendance change", "Other reason"];
const icons = {
  arrow: "M4 12h16m-6-6 6 6-6 6",
  undo: "M9 5 3 11l6 6M3 11h11a6 6 0 0 1 6 6v2",
  swap: "M3 7h17m-5-5 5 5-5 5M21 17H4m5-5-5 5 5 5",
  tick: "m4 12 5 5L20 6",
  here: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6v6l4 2",
  close: "M5 5l14 14M19 5 5 19",
  lock: "M6 10h12a1 1 0 0 1 1 1v9H5v-9a1 1 0 0 1 1-1zm2 0V7a4 4 0 0 1 8 0v3",
};

function Icon({ name, size = 16 }: { name: keyof typeof icons; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

function ratingGap(line: Lineup) {
  const [white, black] = teams.map(side => teamStats(line, side).average);
  return white === null || black === null ? null : Math.abs(white - black);
}

function TeamHeader({ side, line, original }: { side: Side; line: Lineup; original: Lineup }) {
  const { booked, checkedIn, average } = teamStats(line, side);
  const before = teamStats(original, side).average;
  const change = before !== null && average !== null ? average - before : 0;
  const waiting = checkedIn < booked;
  return <div className={styles.teamTop}>
    <h3>
      <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" strokeLinejoin="round">
        <path d="M8 3c1 3.3 7 3.3 8 0l6 3-2 5-3-1v11H7V10l-3 1-2-5z" fill={side === "BLACK" ? "#202722" : "#fff"} stroke="#7c8a7e" strokeWidth="1.3" />
      </svg>
      {teamName(side)}
    </h3>
    <div className={waiting ? styles.waiting : styles.here}>
      <Icon name={waiting ? "clock" : "here"} size={15} />
      <strong>{checkedIn}/{booked}</strong> checked in
    </div>
    <div className={styles.average}>
      <strong>{formatPlayerSr(average)}</strong> avg SR
      {change !== 0 && <b>{change > 0 ? "+" : "−"}{Math.abs(change)}</b>}
    </div>
  </div>;
}

type Props = {
  fixture: RefereeFixture;
  accessToken: string;
  locked: boolean;
  onClose: () => void;
  onRefresh: () => void | Promise<void>;
  onSaved: () => void;
};

export function TeamSwapDialog({ fixture, accessToken, locked, onClose, onRefresh, onSaved }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<{ content: string; id: string } | null>(null);
  const [original] = useState(() => startingLineup(fixture));
  const [history, setHistory] = useState<Lineup[]>([]);
  const [selection, setSelection] = useState<Lineup>([]);
  const [reviewing, setReviewing] = useState(false);
  const [agreed, setAgreed] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const node = dialog.current!;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    node.showModal();
    return () => {
      node.close();
      document.body.style.overflow = overflow;
    };
  }, []);
  useEffect(() => { if (dialog.current) dialog.current.scrollTop = 0; }, [reviewing]);

  const line = history.at(-1) ?? original;
  const changes = moved(line);
  const unassigned = line.filter(p => !p.side);
  const expectedRoster = rosterSnapshot(original);
  const busy = locked || saving;
  const invalid = lineupError(line, fixture);
  const canReview = !invalid && changes.length > 0 && !selection.length;
  const ready = canReview && reason && changes.every(p => !requiresAgreement(p) || agreed.has(p.player.id));
  const oldGap = ratingGap(original), gap = ratingGap(line);
  const [first] = selection;
  const singleSide = first?.side && selection.every(p => p.side === first.side) ? first.side : null;
  const destination = singleSide ? opposite(singleSide) : null;
  const directMove = destination ? place(line, selection, destination) : null;
  const canMove = directMove && !lineupError(directMove, fixture, false);
  const selectedWhite = selection.filter(p => p.side === "WHITE").length;
  const selectedBlack = selection.length - selectedWhite;
  const helper = selection.length > 1
    ? "Keep parties together. Select " + Math.abs(selectedWhite - selectedBlack) + " more on " + (selectedWhite > selectedBlack ? "Black." : "White.")
    : first && destination
      ? "Tap a " + teamName(destination) + (first.player.role === "GK" ? " keeper" : " outfielder") + " to swap with " + first.player.displayName + "."
      : changes.length === 2 && changes.every(p => assigned(p.player))
        ? changes.map(p => p.player.displayName + " to " + teamName(p.side)).join(" · ")
        : changes.length ? (changes.length === 1 ? "1 player changing teams." : changes.length + " players changing teams.") + " Keep editing or review." : "Tap one player on each team.";

  function clearSelection() {
    setSelection([]);
    setError("");
  }

  function stage(next: Lineup) {
    const problem = lineupError(next, fixture, false);
    if (problem) { setError(problem); return; }
    setHistory(moved(next).length ? [...history, next] : []);
    setAgreed(new Set());
    clearSelection();
  }

  function choose(slot: Slot) {
    setError("");
    const group = unitFor(line, slot);
    if (selection.includes(slot)) {
      setSelection(selection.filter(p => !group.includes(p)));
      return;
    }
    if (!first || (singleSide === slot.side && selection.length === 1)) {
      setSelection(group);
      return;
    }
    const next = [...selection, ...group];
    const white = next.filter(p => p.side === "WHITE");
    if (white.length * 2 !== next.length) {
      setSelection(next);
      return;
    }
    if (white.filter(p => p.player.role === "GK").length !== next.filter(p => p.side === "BLACK" && p.player.role === "GK").length) {
      setError("Keepers can only swap with each other.");
      return;
    }
    stage(exchange(line, next));
  }

  async function save() {
    if (!reviewing || busy || !ready || !expectedRoster) return;
    const content = JSON.stringify({
      action: "rebalance", expectedRoster, moves: teamMoves(line, agreed),
      reason: notes.trim() ? reason + " — " + notes.trim() : reason,
    });
    if (request.current?.content !== content) request.current = { content, id: crypto.randomUUID() };
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/referee/open-queue-games/" + fixture.id + "/action", {
        method: "POST", headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json" },
        body: JSON.stringify({ ...JSON.parse(content), requestId: request.current.id }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error ?? "Could not save the team changes.");
      if (payload.ok !== true || payload.rebalance?.game_id !== fixture.id || payload.rebalance?.action !== "REBALANCE") {
        throw new Error("Team changes were not confirmed. Retry this same request.");
      }
      onSaved();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save the team changes.");
      setSaving(false);
    }
  }

  function playerButton(slot: Slot) {
    const { player, present, side } = slot;
    const picked = selection.includes(slot);
    const other = destination === side;
    const group = line.filter(p => sameUnit(p, slot));
    const isKeeper = player.role === "GK";
    const incompatible = other && selection.length === 1 && unitFor(line, slot).length === 1 && isKeeper !== (first.player.role === "GK");
    const mark = picked ? "tick" : incompatible ? "lock" : other || changes.includes(slot) ? "swap" : null;
    const sr = player.currentSr ?? player.ratingAtTeamAssignment;
    return <button key={player.id} type="button" disabled={busy} onClick={() => choose(slot)}
      className={styles.player} aria-pressed={picked} data-changed={changes.includes(slot)}
      data-waiting={!present} data-incompatible={incompatible}
      aria-label={[player.displayName, teamName(side), player.role, present ? "Checked in" : "Not checked in",
        group.length > 1 ? "Party of " + group.length : "", sr !== null ? formatPlayerSr(sr) + " SR" : ""].filter(Boolean).join(", ")}>
      <span className={styles.role} data-role={player.role}>{player.role}</span>
      <span className={styles.identity}>
        <strong>{player.displayName}</strong>
        {present ? <small>{sr === null ? "Checked in" : formatPlayerSr(sr) + " SR"}</small> : <small className={styles.late}>Not checked in</small>}
        {group.length > 1 && <small>Party of {group.length}</small>}
      </span>
      {mark && <span className={styles.mark}><Icon name={mark} size={15} /></span>}
    </button>;
  }

  function undo() {
    if (!selection.length) {
      setHistory(history.slice(0, -1));
      setAgreed(new Set());
    }
    clearSelection();
  }

  const reload = () => { onClose(); void onRefresh(); };
  return createPortal(
    <dialog className={styles.dialog} ref={dialog} aria-labelledby="swap-heading"
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
      <div className={styles.bar}>
        <strong><svg viewBox="0 0 28 22" width="25" height="22" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <rect x="1" y="2" width="26" height="18" rx="3" /><path d="M14 2v18M1 7h4v8H1m26-8h-4v8h4" /><circle cx="14" cy="11" r="3.4" />
        </svg>Field Ops</strong>
        <span>{fixture.venue} · {fixture.capacity ? fixture.capacity / 2 + "v" + fixture.capacity / 2 + " · " : ""}{fixture.timeSlot.split(" - ")[0]}</span>
        <button type="button" aria-label="Close team changes" disabled={busy} onClick={onClose}><Icon name="close" size={20} /></button>
      </div>
      <div className={styles.body}>
        <div className={styles.title}>
          <h2 id="swap-heading">{reviewing ? reviewLabel(changes) : "Swap players"}</h2>
          {reviewing
            ? <button type="button" disabled={busy} onClick={() => { setReviewing(false); setError(""); }}>Edit</button>
            : <button type="button" disabled={busy || (!history.length && !selection.length)} onClick={undo}><Icon name="undo" /> Undo</button>}
        </div>
        {!expectedRoster ? <div className={styles.issue} role="alert">Booking or attendance information is missing.
          <button type="button" onClick={reload}>Refresh roster</button></div> : <>
          <p className={styles.guide} role="status">{reviewing ? "Everyone keeps their booked position." : helper}</p>
          {!reviewing && unassigned.length > 0 && <div className={styles.unassigned}>
            <strong>Choose a team for every unassigned player.</strong>
            {unassigned.map(slot => <div key={slot.player.id}>
              <span>{slot.player.displayName} · {slot.player.role}</span>
              {teams.map(side => <button key={side} type="button" disabled={busy} onClick={() => {
                stage(place(line, unitFor(line, slot), side));
              }} aria-label={"Assign " + slot.player.displayName + " to " + teamName(side)}>{teamName(side)}</button>)}
            </div>)}
          </div>}
          <div className={styles.board} data-editing={!reviewing}>
            {teams.map(side => <section key={side} aria-label={teamName(side) + " team"} className={styles.team}>
              <TeamHeader side={side} line={line} original={original} />
              {!reviewing && line.filter(p => p.side === side)
                .sort((a, b) => Number(b.present) - Number(a.present) || Number(b.player.role === "GK") - Number(a.player.role === "GK")
                  || Number(b.player.role === "DEF") - Number(a.player.role === "DEF"))
                .map(playerButton)}
            </section>)}
          </div>
          <div className={styles.summary} aria-live="polite">
            <span><Icon name="here" />{line.filter(p => p.present).length}/{line.length} checked in</span>
            <span>SR gap {oldGap !== gap && oldGap !== null && <>{oldGap}<Icon name="arrow" size={14} /></>}<b>{formatPlayerSr(gap)}</b></span>
          </div>
          {reviewing && <div className={styles.review}>
            <strong>{changes.some(requiresAgreement) ? "Confirm checked-in players agreed" : "Team changes"}</strong>
            <div className={styles.people}>
              {changes.map(slot => {
                const { player, side, present } = slot;
                const consent = requiresAgreement(slot);
                const Tag = consent ? "label" : "div";
                return <Tag key={player.id}>
                  {consent ? <input type="checkbox" disabled={busy} aria-label={player.displayName + " agreed to move"}
                    checked={agreed.has(player.id)} onChange={() => {
                      const next = new Set(agreed);
                      if (next.has(player.id)) next.delete(player.id);
                      else next.add(player.id);
                      setAgreed(next);
                    }} /> : <Icon name={present ? "here" : "clock"} size={19} />}
                  <span className={styles.identity}><strong>{player.displayName}</strong>
                    <small className={!present ? styles.late : ""}>{!present ? "Not checked in" : player.role}</small></span>
                  <span className={styles.path}>{teamName(assigned(player))}<Icon name="arrow" size={14} />{teamName(side)}</span>
                </Tag>;
              })}
            </div>
            <label className={styles.reason}>Reason<select value={reason} onChange={event => setReason(event.target.value)} disabled={busy} required>
              <option value="">Choose a reason</option>
              {reasons.map(label => <option key={label}>{label}</option>)}
            </select></label>
            <label>Notes (optional)<textarea value={notes} onChange={event => setNotes(event.target.value)}
              placeholder="Add a note" rows={2} maxLength={500} disabled={busy} /></label>
            <small>{fixture.teamsAssignedAt
              ? "Saving will notify " + (changes.length === 1 ? "the player" : "the " + changes.length + " players") + " changing teams."
              : "Saving will publish the updated teams to all booked players."}</small>
          </div>}
          <div className={styles.footer}>
            {error && <div role="alert" className={styles.issue}>{error}
              {reviewing && <button type="button" disabled={busy} onClick={reload}>Refresh roster</button>}
            </div>}
            {!reviewing && invalid && !unassigned.length && <div role="alert" className={styles.issue}>{invalid}</div>}
            {reviewing ? <button key="save" type="button" onClick={() => void save()} className={styles.primary} disabled={busy || !ready}>{saving ? "Saving…" : "Save team changes"}</button>
              : first ? <>
                {canMove && destination && <button type="button" className={styles.primary} disabled={busy} onClick={() => stage(directMove)}>Move to {teamName(destination)}</button>}
                <button type="button" className={canMove ? styles.cancel : styles.primary} disabled={busy} onClick={clearSelection}>Cancel selection</button>
              </> : <button type="button" className={styles.primary} disabled={busy || !canReview} onClick={() => setReviewing(true)}>{reviewLabel(changes)}<Icon name="arrow" size={18} /></button>}
          </div>
        </>}
      </div>
    </dialog>, document.body,
  );
}
