"use client";

import { parseSoloCancellation, type SoloCancellation } from "@/lib/solo-cancellation";
import styles from "./solo-cancellation-fields.module.css";

export type CancellationDraft = Record<keyof SoloCancellation, string> | null;

export function cancellationDraft(policy?: SoloCancellation | null): CancellationDraft {
  if (!policy) return null;
  return {
    earlyHours: String(policy.earlyHours),
    lateHours: String(policy.lateHours),
    earlyRefundBps: String(policy.earlyRefundBps / 100),
    lateRefundBps: String(policy.lateRefundBps / 100),
    veryLateRefundBps: String(policy.veryLateRefundBps / 100),
  };
}

export function readCancellationDraft(draft: CancellationDraft): SoloCancellation | null {
  if (!draft) return null;
  function percent(value: string) {
    if (!/^\d+(?:\.\d{1,2})?$/.test(value)) throw new Error("Enter each refund percentage with up to two decimal places.");
    return Math.round(Number(value) * 100);
  }
  return parseSoloCancellation({
    earlyHours: draft.earlyHours === "" ? NaN : Number(draft.earlyHours),
    lateHours: draft.lateHours === "" ? NaN : Number(draft.lateHours),
    earlyRefundBps: percent(draft.earlyRefundBps),
    lateRefundBps: percent(draft.lateRefundBps),
    veryLateRefundBps: percent(draft.veryLateRefundBps),
  });
}

export function cancellationError(draft: CancellationDraft) {
  try { readCancellationDraft(draft); return null; }
  catch (error) { return error instanceof Error ? error.message : "Check the cancellation rules."; }
}

export function SoloCancellationFields({ scope, value, onChange, cityPolicy, disabled }: {
  scope: "city" | "game" | "schedule";
  value: CancellationDraft;
  onChange: (draft: CancellationDraft) => void;
  cityPolicy?: SoloCancellation | null;
  disabled: boolean;
}) {
  const error = cancellationError(value);
  const defaultPolicy = cityPolicy ?? { earlyHours: 24, lateHours: 10, earlyRefundBps: 10000, lateRefundBps: 5000, veryLateRefundBps: 0 };
  function field(key: keyof SoloCancellation, label: string) {
    const hours = key.endsWith("Hours");
    return <label>
      <span>{label}</span>
      <input type="number" required min={0} max={hours ? 8760 : 100} step={hours ? "any" : "0.01"}
        value={value?.[key] ?? ""} onChange={event => value && onChange({ ...value, [key]: event.target.value })} />
    </label>;
  }
  return <fieldset className={styles.policy} disabled={disabled}>
    <legend>Player cancellation refunds</legend>
    <select aria-label="Player cancellation refunds" value={value ? "custom" : "inherit"}
      onChange={event => onChange(event.target.value === "custom" ? cancellationDraft(defaultPolicy) : null)}>
      <option value="inherit">{scope === "city" ? "Use the published reliability policy" : "Use the field’s city default"}</option>
      <option value="custom">Set refunds for this {scope}</option>
    </select>
    {value ? <>
      <div className={styles.row}>
        {field("earlyHours", "Early cutoff (hours before kickoff)")}
        {field("earlyRefundBps", "At or before early cutoff (%)")}
        {field("lateHours", "Late cutoff (hours before kickoff)")}
        {field("lateRefundBps", "Between cutoffs, including late cutoff (%)")}
      </div>
      {field("veryLateRefundBps", "After late cutoff, before kickoff (%)")}
      {error && <p role="alert" className={styles.error}>{error}</p>}
    </> : cityPolicy ? <p>At least {cityPolicy.earlyHours} hours before kickoff, refund {cityPolicy.earlyRefundBps / 100}%.
      {" "}From {cityPolicy.lateHours} to under {cityPolicy.earlyHours} hours, refund {cityPolicy.lateRefundBps / 100}%.
      {" "}Closer to kickoff, refund {cityPolicy.veryLateRefundBps / 100}%.</p> : null}
    {value && <p>These cutoffs also determine which strike and replacement rules apply when a player cancels.</p>}
    {scope !== "game" && <p>Applies to newly created games{scope === "city" ? " that use the city default" : " on this schedule"}.</p>}
  </fieldset>;
}
