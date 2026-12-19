export const playerPlatforms = ["ios", "android"] as const;
export type PlayerPlatform = typeof playerPlatforms[number];
export type AppUpdatePolicy = {
  platform: PlayerPlatform;
  mode: "normal" | "recommended" | "mandatory";
  target_version: string | null;
  target_build: number | null;
  revision: number;
};

export function isPlayerPlatform(value: unknown): value is PlayerPlatform {
  return value === "ios" || value === "android";
}

export function validAppVersion(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(value);
}

export function validBuildNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

export function readUpdatePolicy(value: unknown): AppUpdatePolicy | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { platform, mode, target_version, target_build, revision } = value as Record<string, unknown>;
  if (!isPlayerPlatform(platform) || !validBuildNumber(revision)) return null;
  if (mode === "normal") {
    if (target_version !== null || target_build !== null) return null;
  } else {
    if (mode !== "recommended" && mode !== "mandatory") return null;
    if (!validAppVersion(target_version) || !(target_build === null || validBuildNumber(target_build))) return null;
  }
  return { platform, mode, target_version, target_build, revision };
}

export function confirmationTarget(policy: AppUpdatePolicy) {
  return policy.mode === "mandatory"
    ? `${policy.platform}:${policy.target_version}${policy.target_build ? "+" + policy.target_build : ""}`
    : null;
}

export function readPolicyChange(body: unknown) {
  const policy = readUpdatePolicy(body);
  if (!policy) return null;
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some(key => key !== "confirmedTarget" && !Object.hasOwn(policy, key)) ||
      input.confirmedTarget !== confirmationTarget(policy)) return null;
  return policy;
}
