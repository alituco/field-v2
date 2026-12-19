import styles from "@/components/broadcaster-laptop-panel.module.css";
import { BroadcasterDownload } from "@/components/broadcaster-download";

export default function BroadcastSetupPage() {
  return (
    <main className={styles.guide}>
      <a className={styles.guideLink} href="/">← Back to match day</a>
      <h1>Set up your pitch</h1>
      <p>Use one laptop and one Fieldrush camera per pitch. Your phone controls the game. Start the match clock at kickoff even if the camera is unavailable.</p>
      <BroadcasterDownload />
      <ol className={styles.steps}>
        <li><h2>Prepare your laptop</h2><p>Install Fieldrush Broadcaster and <a href="https://obsproject.com/download">OBS Studio</a>. Connect power and keep the lid open. Close other camera apps. Run a practice recording and check playback before leaving home.</p></li>
        <li><h2>Connect the camera</h2><p>Use a USB data cable and choose webcam mode. Select the camera and microphone. Check the entire pitch is visible and speak near the mic to test sound. Mute the laptop speakers.</p></li>
        <li><h2>Pair each game while online</h2><p>Sign in to Field Ops on your phone. Select an assigned game and open Camera setup &amp; stream. Scan the laptop QR code, then confirm the city, pitch and kickoff. Or enter a one-time code on the laptop within ten minutes. Prepare each game for offline recording before leaving reliable Wi-Fi.</p></li>
        <li><h2>Check the stream</h2><p>Test recording space, camera, audio and the private connection on the laptop. Select the right game on both devices. Start the stream from your phone and check the live player and scoreboard. Keep the laptop open during the match.</p></li>
        <li><h2>If something fails</h2><p>With poor internet, use local recording on the prepared laptop. Keep your phone online for the clock and score. If you change phones, sign back in. If the laptop fails, choose Replace laptop and wait for confirmation before pairing another one.</p></li>
        <li><h2>Keep the backup</h2><p>Confirm that recording has stopped and the file is saved. Reconnect to upload any offline or interrupted recording. You can prepare the next game while uploads finish. An admin reviews recovery uploads before publication. Keep the original until the correct replay is published.</p></li>
      </ol>
      <aside className={styles.guideNote}>Pairing lasts up to 24 hours and covers one game. When handing over a shift, ask an admin to reassign the match. Keep staff accounts and one-time codes private.</aside>
    </main>
  );
}
