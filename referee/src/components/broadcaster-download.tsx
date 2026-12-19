"use client";

import { useState } from "react";
import { resolveFieldEnvironment } from "@/lib/app-environment";
import { createSupabaseBrowserClient } from "@/lib/supabase-browser";
import styles from "./broadcaster-laptop-panel.module.css";

export function BroadcasterDownload() {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const config = resolveFieldEnvironment();
  if (config.environment !== "staging" || config.error) return null;
  async function download(platform: string) {
    setBusy(true);
    setProgress("Checking your staff account…");
    try {
      const { data: { session } } = await createSupabaseBrowserClient().auth.getSession();
      if (!session) throw new Error("Sign in to Field Ops on this laptop, then return here.");
      const res = await fetch("/api/referee/broadcaster-download?platform=" + platform, {
        method: "POST", cache: "no-store", headers: { authorization: "Bearer " + session.access_token },
      });
      const file = await res.json();
      if (!res.ok) throw new Error(file.error ?? "Sign in again to download.");
      const data = new Uint8Array(file.size);
      let offset = 0;
      for (const url of file.urls) {
        setProgress("Downloading " + Math.floor(offset / file.size * 100) + "%");
        const part = await fetch(url, { cache: "no-store", referrerPolicy: "no-referrer" });
        if (!part.ok) throw new Error("Download interrupted. Please try again.");
        const chunk = new Uint8Array(await part.arrayBuffer());
        data.set(chunk, offset);
        offset += chunk.length;
      }
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
      const hash = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
      if (offset !== data.length || file.hash !== hash) throw new Error("The download failed verification. Please try again.");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([data], { type: "application/octet-stream" }));
      link.download = file.name;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      setProgress("Verified " + file.name + " · SHA-256 " + hash);
    } catch (e) { setProgress(e instanceof Error ? e.message : "Download unavailable."); }
    finally { setBusy(false); }
  }
  return <section className={styles.confirm}>
    <h2>Broadcaster for staging</h2>
    <p>For staff testing only. These builds lack public code signing and may be blocked by your operating system. Keep your security settings enabled.</p>
    <div className={styles.actions}>
      {[["mac-arm64", "Mac · Apple silicon"], ["mac-x64", "Mac · Intel"], ["win-x64", "Windows 11 · x64"]].map(([platform, title]) =>
        <button className="ghost-button" key={platform} type="button" disabled={busy} onClick={() => void download(platform)}>{title}</button>)}
    </div>
    <p role="status" style={{ overflowWrap: "anywhere" }}>{progress}</p>
    <a className={styles.guideLink} href="/">Sign in to Field Ops</a>
  </section>;
}
