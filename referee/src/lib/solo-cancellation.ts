export type SoloCancellation = {
  earlyHours: number;
  lateHours: number;
  earlyRefundBps: number;
  lateRefundBps: number;
  veryLateRefundBps: number;
};

const hours = ["earlyHours", "lateHours"] as const;
const rates = ["earlyRefundBps", "lateRefundBps", "veryLateRefundBps"] as const;
const keys = new Set<string>([...hours, ...rates]);

/** A null override explicitly restores inheritance. Omitted keys are left alone on updates. */
export function parseSoloCancellation(input: unknown): SoloCancellation | null {
  if (input === null) return null;
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !keys.has(key))) {
    throw new Error("Invalid cancellation settings.");
  }
  const policy = input as SoloCancellation;
  if (hours.some(key => !Number.isFinite(policy[key]) || policy[key] < 0 || policy[key] > 8760)) {
    throw new Error("Enter cancellation cutoffs between 0 and 8,760 hours.");
  }
  if (policy.earlyHours <= policy.lateHours) {
    throw new Error("The first cancellation cutoff must be more hours before kickoff than the second.");
  }
  if (rates.some(key => !Number.isInteger(policy[key]) || policy[key] < 0 || policy[key] > 10000)) {
    throw new Error("Enter refunds from 0% to 100% with up to two decimal places.");
  }
  return policy;
}
