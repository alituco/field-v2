"use client";

import { useRef, useState } from "react";
import type { RefereeFixture } from "@/lib/types";
import { soloGameReadiness, soloMinimumHint } from "@/lib/solo-game-readiness";
import { TeamSwapDialog } from "./team-swap-dialog";
import styles from "./season-zero-operations.module.css";

export function SeasonZeroRebalancePanel({ fixture, accessToken, submitting, onSaved }: {
  fixture: RefereeFixture; accessToken: string; submitting?: string | null; onSaved: () => void | Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const request = useRef<{ content: string; id: string } | null>(null);
  const beforeKickoff = ["OPEN", "FULL"].includes(fixture.status) &&
    (!fixture.clock || (fixture.clock.status === "NOT_STARTED" && !fixture.clock.startedAt && fixture.clock.accumulatedSeconds === 0));
  if (!beforeKickoff) return null;
  const players = fixture.players;
  const hasPriorTeam = (team: string) => ["WHITE", "BLACK"].includes(team);
  const retainedTeams = players.some(player => hasPriorTeam(player.clanId));
  const rules = soloGameReadiness(fixture, players.length);
  const validRosterSize = rules.minimumReached;
  const canEdit = retainedTeams && fixture.operationalState === "NORMAL" && validRosterSize;
  const locked = saving || Boolean(submitting);

  async function assign() {
    if (locked || fixture.teamsAssignedAt || fixture.operationalState !== "NORMAL" || !validRosterSize) return;
    const content = JSON.stringify({ action: "assign_teams" });
    if (request.current?.content !== content) request.current = { content, id: crypto.randomUUID() };
    setSaving(true); setError(null); setNotice(null);
    try {
      const response = await fetch(`/api/referee/open-queue-games/${fixture.id}/action`, {
        method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "assign_teams", requestId: request.current.id }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error ?? "Could not assign the booked players.");
      if (payload.ok !== true || payload.assignment?.game_id !== fixture.id || payload.assignment?.action !== "ASSIGN") throw new Error("Assignment was not acknowledged. Retry this same request before starting the game.");
      request.current = null;
      setNotice(`Booked players assigned. Review the refreshed teams and starters before kickoff. ${soloMinimumHint(fixture)}`);
      await onSaved();
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not assign the booked players."); }
    finally { setSaving(false); }
  }

  return <section className={styles.panel} aria-labelledby="season-zero-rebalance-title">
    <header><div><span>BEFORE KICKOFF</span><h2 id="season-zero-rebalance-title">Rebalance assigned teams</h2></div>
      {canEdit && !editing ? <button className={styles.secondary} disabled={locked} type="button" onClick={() => { setEditing(true); setError(null); setNotice(null); }}>Swap players</button> : null}</header>
    <p className={styles.hint}>Swap outfielders across positions before kickoff. Players keep their booked role and parties stay together.</p>
    {!fixture.teamsAssignedAt ? <>
      <p className={styles.hint}>{fixture.players.length} booked players. At least {rules.minimumPlayers} and at most {rules.capacity} are needed. Assigning teams keeps parties together and leaves the clock stopped.</p>
      {retainedTeams ? <p className={styles.hint}>The roster changed. Confirm to fill open slots or use Swap players to adjust teams.</p> : null}
      <button className={styles.primary} type="button" disabled={locked || fixture.operationalState !== "NORMAL" || !validRosterSize} onClick={() => void assign()}>{saving ? "Confirming booked players…" : retainedTeams ? "Confirm roster without moving players" : "Assign booked players to teams"}</button>
    </> : null}
    <p className={styles.hint}>{soloMinimumHint(fixture)}</p>
    {!canEdit ? <p className={styles.hint}>Team moves need {rules.minimumPlayers}–{rules.capacity} booked players, at least one retained team assignment and an available match.</p> : null}
    {notice ? <p className={styles.notice} role="status">{notice}</p> : null}
    {error ? <p role="alert" className={styles.error}>{error}</p> : null}
    {editing && canEdit ? <TeamSwapDialog
      fixture={fixture} accessToken={accessToken} locked={locked}
      onClose={() => setEditing(false)}
      onRefresh={onSaved}
      onSaved={() => {
        setEditing(false);
        setNotice(fixture.teamsAssignedAt ? "Teams updated. Only players changing teams will be notified." : "Updated teams published to the roster.");
        void onSaved();
      }}
    /> : null}
  </section>;
}
