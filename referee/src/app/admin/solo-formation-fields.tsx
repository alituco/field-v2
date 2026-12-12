"use client";

import { SOLO_TEAM_SIZES, soloTeamSize, type SoloFormation } from "@/lib/admin-solo-games";
import styles from "./solo-formation-fields.module.css";

export function SoloFormationFields({ value, onChange, disabled = false, minimumPlayers = 2, lockSize = false }: {
  value: SoloFormation;
  onChange: (value: SoloFormation) => void;
  disabled?: boolean;
  minimumPlayers?: number;
  lockSize?: boolean;
}) {
  const size = soloTeamSize(value);
  const outfield = size - 1;
  const counts = Array.from({ length: size }, (_, index) => index);
  function setSplit(outfieldCount: number, defendersPerSide: number) {
    onChange({ goalkeepersPerSide: 1, defendersPerSide, attackersPerSide: outfieldCount - defendersPerSide });
  }

  return (
    <fieldset className={styles.fields} disabled={disabled}>
      <legend>Formation per team</legend>
      <div className={styles.row}>
        <label>
          <span>Team size</span>
          <select aria-label="Team size" disabled={lockSize} value={size} onChange={event => {
            const nextOutfield = Number(event.target.value) - 1;
            setSplit(nextOutfield, Math.min(value.defendersPerSide, nextOutfield));
          }}>
            {SOLO_TEAM_SIZES.map(count =>
              <option key={count} value={count} disabled={count * 2 < minimumPlayers}>{count}v{count}</option>
            )}
          </select>
        </label>
        <label><span>Goalkeepers</span><select aria-label="Goalkeepers per team" value={value.goalkeepersPerSide} disabled><option value={1}>1</option></select></label>
        <label>
          <span>Defenders</span>
          <select aria-label="Defenders per team" value={value.defendersPerSide} onChange={event => setSplit(outfield, Number(event.target.value))}>
            {counts.map(count => <option key={count} value={count}>{count}</option>)}
          </select>
        </label>
        <label>
          <span>Attackers</span>
          <select aria-label="Attackers per team" value={value.attackersPerSide} onChange={event => setSplit(outfield, outfield - Number(event.target.value))}>
            {counts.map(count => <option key={count} value={count}>{count}</option>)}
          </select>
        </label>
      </div>
      <p>{size * 2} spots total. Each team has one keeper and {outfield} outfield players.
        {minimumPlayers > 10 && ` The saved minimum of ${minimumPlayers} players limits smaller formats.`}
      </p>
    </fieldset>
  );
}
