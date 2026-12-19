"use client";

import { useEffect, useState } from "react";
import { LoadingSkeleton } from "@/components/loading-skeleton";
import {
  confirmationTarget, playerPlatforms, readUpdatePolicy, validAppVersion, validBuildNumber,
  type AppUpdatePolicy, type PlayerPlatform,
} from "@/lib/admin-app-updates";
import { resolveFieldEnvironment } from "@/lib/app-environment";
import styles from "./app-updates-panel.module.css";

const platforms = { ios: "iOS", android: "Android" };
const modes = {
  normal: { label: "Normal", detail: "Players can continue without a prompt." },
  recommended: { label: "Recommended", detail: "Players can update now or choose Later." },
  mandatory: { label: "Mandatory", detail: "Players must update to continue using the app." },
};
const endpoint = "/api/referee/admin/app-updates";

function targetLabel(policy: AppUpdatePolicy) {
  return (policy.target_version ?? "") + (policy.target_build ? ` (build ${policy.target_build})` : "");
}

export function AppUpdatesPanel({ accessToken }: { accessToken: string }) {
  return <div className={styles.panel}>
    <p>Update prompts work in <strong>Fieldrush 1.0.5 and later</strong>. Players on 1.0.4 or earlier will not see them.
      The app checks when it opens or returns to the foreground.</p>
    <div className={styles.grid}>
      {playerPlatforms.map(platform =>
        <PlatformSettings key={platform} platform={platform} accessToken={accessToken} />)}
    </div>
  </div>;
}

function PlatformSettings({ platform, accessToken }: { platform: PlayerPlatform; accessToken: string }) {
  const [reload, setReload] = useState(0);
  const [initial, setInitial] = useState<AppUpdatePolicy | null>(null);
  const [error, setError] = useState(false);
  const name = platforms[platform];
  useEffect(() => {
    const controller = new AbortController();
    setInitial(null);
    setError(false);
    async function load() {
      const response = await fetch(`${endpoint}?platform=${platform}`, {
        headers: { authorization: `Bearer ${accessToken}` }, cache: "no-store", signal: controller.signal,
      });
      if (!response.ok) throw new Error();
      const policy = readUpdatePolicy((await response.json()).policy);
      if (policy?.platform !== platform) throw new Error();
      if (!controller.signal.aborted) setInitial(policy);
    }
    void load().catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [accessToken, platform, reload]);

  const refresh = () => setReload(value => value + 1);
  if (error) return <section className={styles.card}>
    <p role="alert">Could not load {name} settings. Check your admin access and try again.</p>
    <button className="admin-secondary-button" type="button" onClick={refresh}>Reload {name}</button>
  </section>;
  if (!initial) return <LoadingSkeleton label={`Loading ${name} settings`} layout="form" />;
  return <PolicyForm initial={initial} accessToken={accessToken} onReload={refresh} />;
}

function PolicyForm({ initial, accessToken, onReload }: {
  initial: AppUpdatePolicy; accessToken: string; onReload: () => void;
}) {
  const [saved, setSaved] = useState(initial);
  const [mode, setMode] = useState(saved.mode);
  const [version, setVersion] = useState(saved.target_version ?? "");
  const [build, setBuild] = useState(saved.target_build?.toString() ?? "");
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const name = platforms[saved.platform];
  const normal = mode === "normal";
  const mandatory = mode === "mandatory";
  const target: AppUpdatePolicy = {
    ...saved, mode, target_version: normal ? null : version,
    target_build: !normal && build !== "" ? Number(build) : null,
  };
  const dirty = saved.mode !== mode || target.target_version !== saved.target_version ||
    (!normal && build !== (saved.target_build?.toString() ?? ""));
  const invalidVersion = !normal && !validAppVersion(version);
  const invalidBuild = !normal && build !== "" && (!/^[1-9]\d*$/.test(build) || !validBuildNumber(Number(build)));
  const disabled = saving || !dirty || !!error || invalidVersion || invalidBuild || (mandatory && !confirmed);

  function edited() {
    setConfirmed(false);
    setNotice("");
  }
  function reset(policy: AppUpdatePolicy) {
    setMode(policy.mode);
    setVersion(policy.target_version ?? "");
    setBuild(policy.target_build?.toString() ?? "");
    edited();
  }

  async function save() {
    if (disabled) return;
    setSaving(true);
    setNotice("");
    try {
      const response = await fetch(endpoint, {
        method: "POST", cache: "no-store",
        headers: { authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...target, confirmedTarget: confirmed ? confirmationTarget(target) : null }),
      });
      if (response.status === 409) {
        setError("Another admin changed these settings. Reload to review the latest version.");
        return;
      }
      if (!response.ok) throw new Error();
      const policy = readUpdatePolicy((await response.json()).policy);
      if (policy?.platform !== target.platform || policy.revision !== target.revision + 1) throw new Error();
      setSaved(policy);
      reset(policy);
      setNotice(`${name} settings saved.`);
    } catch {
      setError("Could not confirm the save. Reload to check the current settings.");
    } finally {
      setSaving(false);
      setConfirmed(false);
    }
  }

  const production = resolveFieldEnvironment().environment === "production";
  const source = saved.platform === "ios" ? "the App Store" : "Google Play";
  return <form className={styles.card} aria-label={`${name} updates`}
    onSubmit={event => { event.preventDefault(); void save(); }}>
    <header>
      <h2>{name}</h2>
      <span className={styles.badge} data-mode={saved.mode}>
        Saved · <span>{modes[saved.mode].label}{saved.target_version && " · " + targetLabel(saved)}</span>
      </span>
    </header>
    <fieldset disabled={saving || !!error} aria-label={`${name} update mode`}>
      {(Object.keys(modes) as AppUpdatePolicy["mode"][]).map(id =>
        <label className={styles.option} key={id}>
          <input type="radio" name={saved.platform} value={id} checked={mode === id}
            onChange={() => { setMode(id); edited(); }} />
          <span><strong>{modes[id].label}</strong><small>{modes[id].detail}</small></span>
        </label>)}
      {!normal && <>
        <div className={styles.targets}>
          <label className="admin-modal-field"><span>Target version</span>
            <input value={version} placeholder="1.0.6" required maxLength={29} autoCapitalize="off"
              autoComplete="off" spellCheck={false} aria-invalid={invalidVersion && !!version}
              onChange={event => { setVersion(event.target.value); edited(); }} />
          </label>
          <label className="admin-modal-field"><span>Build (optional)</span>
            <input value={build} inputMode="numeric" maxLength={10} autoComplete="off"
              aria-invalid={invalidBuild} onChange={event => { setBuild(event.target.value); edited(); }} />
          </label>
        </div>
        {invalidVersion && version ? <p role="alert">Enter three numbers without leading zeros, such as 1.0.6.</p>
          : invalidBuild ? <p role="alert">Enter a positive whole build number up to 2147483647.</p>
          : <p>Players on older versions see the prompt. Enter a build to include earlier builds of this version too.</p>}
        {mandatory && dirty && !invalidVersion && !invalidBuild &&
          <label className={styles.confirm}>
            <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
            <span>I verified that <strong>{name} {targetLabel(target)}</strong> is available
              {production ? ` on ${source} to all players in every supported region.` : " to all testers in this environment."}</span>
          </label>}
      </>}
    </fieldset>
    {error ? <>
      <p role="alert">{error}</p>
      <button type="button" className="admin-secondary-button" onClick={onReload}>Reload {name}</button>
    </> : <footer>
      {notice && <span role="status">{notice}</span>}
      {dirty && <button type="button" className="admin-secondary-button" onClick={() => reset(saved)} disabled={saving}>Discard</button>}
      <button type="submit" className="admin-primary-button" disabled={disabled}>
        {saving ? "Saving…" : normal && dirty ? `Turn off ${name} prompts` : mandatory && dirty ? `Require ${name} update` : `Save ${name}`}
      </button>
    </footer>}
  </form>;
}
