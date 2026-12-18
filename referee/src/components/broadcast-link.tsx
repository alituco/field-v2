"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import styles from "./broadcaster-laptop-panel.module.css";

type Preview = {
  link: string;
  displayName: string;
  expiresAt: string;
  match: { matchId: string; matchKind: string; city: string; pitch: string; timezone: string; startsAt?: string };
};

export function BroadcastLink({ accessToken, matchKind, matchId, onPaired }: {
  accessToken: string; matchKind: string; matchId: string; onPaired: () => void;
}) {
  const [scanning, setScanning] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const lastPreview = useRef("");
  const requestLink = useCallback(async (link: string, confirm = false) => {
    setScanning(false);
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/referee/broadcast-pairing", {
        method: "POST", headers: { "Content-Type": "application/json", authorization: "Bearer " + accessToken },
        body: JSON.stringify({ matchKind, matchId, link, confirm }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Could not confirm this laptop.");
      if (confirm && data.ok) {
        history.replaceState(null, "", location.pathname + location.search);
        setPreview(null);
        onPaired();
      } else if (!confirm && data.match?.matchId === matchId && data.match.matchKind === matchKind) {
        setPreview({ ...data, link });
      } else throw new Error("This game changed. Check the match and scan again.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not confirm laptop. Try a pairing code.");
    } finally { setBusy(false); }
  }, [accessToken, matchKind, matchId, onPaired]);

  useEffect(() => {
    const link = new URLSearchParams(location.hash.slice(1)).get("link");
    if (link && lastPreview.current !== link) {
      lastPreview.current = link;
      void requestLink(link);
    }
  }, [requestLink]);

  useEffect(() => {
    if (!scanning) return;
    let disposed = false;
    let stream: MediaStream | undefined;
    let timer: number;
    const stop = () => stream?.getTracks().forEach(track => track.stop());
    async function scan() {
      try {
        const decoder = await import("jsqr");
        if (disposed) return;
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
        const player = video.current;
        if (!player || disposed) { stop(); return; }
        player.srcObject = stream;
        await player.play();
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) throw new Error();
        function read() {
          if (disposed || !player || !context) return;
          if (player.readyState >= 2 && player.videoWidth) {
            canvas.width = Math.min(900, player.videoWidth);
            canvas.height = Math.round(player.videoHeight * canvas.width / player.videoWidth);
            context.drawImage(player, 0, 0, canvas.width, canvas.height);
            const frame = context.getImageData(0, 0, canvas.width, canvas.height);
            const qr = decoder.default(frame.data, frame.width, frame.height, { inversionAttempts: "dontInvert" });
            if (qr) {
              stop();
              setScanning(false);
              try {
                const url = new URL(qr.data);
                const link = new URLSearchParams(url.hash.slice(1)).get("link");
                if (url.origin !== location.origin || url.pathname !== "/" || !link) throw new Error();
                void requestLink(link);
              } catch { setError("Use the QR code from Broadcaster in the same environment."); }
              return;
            }
          }
          timer = window.setTimeout(read, 160);
        }
        read();
      } catch {
        stop();
        if (!disposed) {
          setScanning(false);
          setError("Camera unavailable. Allow camera access in your browser or use a pairing code below.");
        }
      }
    }
    void scan();
    return () => { disposed = true; clearTimeout(timer); stop(); };
  }, [scanning, requestLink]);

  return <div className={styles.scanner}>
    {scanning ? <>
      <video ref={video} muted playsInline aria-label="Scan the laptop QR code" />
      <button className="ghost-button" type="button" onClick={() => setScanning(false)}>Cancel scan</button>
    </> : preview ? <div className={styles.confirm}>
      <strong>Pair {preview.displayName}?</strong>
      <p>{preview.match.city} · {preview.match.pitch}<br />
        {preview.match.startsAt && new Intl.DateTimeFormat("en", { timeZone: preview.match.timezone,
          month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(preview.match.startsAt))}</p>
      <div className={styles.actions}>
        <button type="button" className="ghost-button" disabled={busy} onClick={() => {
          history.replaceState(null, "", location.pathname + location.search);
          setPreview(null); setError("");
        }}>Cancel</button>
        <button type="button" className="primary-button" disabled={busy}
          onClick={() => void requestLink(preview.link, true)}>Confirm game</button>
      </div>
    </div> : <button type="button" className="primary-button" disabled={busy}
      onClick={() => { setError(""); setScanning(true); }}>{busy ? "Checking laptop…" : "Scan laptop QR code"}</button>}
    {error && <p className={styles.error} role="alert">{error}</p>}
  </div>;
}
