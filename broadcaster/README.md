# Fieldrush Broadcaster

Use one Mac or Windows 11 x64 laptop and a Fieldrush USB camera per active
pitch. Each laptop has its own OBS workspace and controls one game at a time.
The referee runs match controls in Field Ops on a phone. The score and clock
remain independent of the video.

## Installation and rehearsal

1. Download the correct installer through Field Ops. Mac downloads are separate
   for Intel and Apple Silicon. Windows installs per user. Staging installers
   are private rehearsal builds. The Mac staging build uses ad-hoc signing and
   the Windows staging installer is unsigned. Testers may encounter OS warnings.
2. Install OBS Studio in its standard location. The app opens OBS or the
   official download page. Use a current OBS release with the WebSocket
   recording folder and camera controls. Connect the Osmo with a USB-C data
   cable and select **Webcam** on the camera.
3. In OBS open **Tools → WebSocket Server Settings**. Enable authentication
   on port 4455. Enter the password in Broadcaster once and press **Connect OBS**.
   The encrypted local store uses macOS Keychain or Windows DPAPI. Opening
   Broadcaster alone never takes over OBS, starts a stream or records video.
4. Select the camera and field microphone or choose **Mute all audio**. Check
   the preview and meter. If access is denied, allow OBS to use the camera and
   microphone under the OS privacy settings, then refresh devices.
5. Choose 1080p at 30 fps, or 720p at 30 fps for slower links. Pick a writable
   folder and save. Production requires 5 GiB available before starting. Both
   builds stop owned output below the 256 MiB safety reserve. Leave extra space
   for overtime. Keep the laptop plugged in and its lid open.
6. Run the ten-second test and **Check Field Ops connection** before assignment.
   The connection check verifies reachability only. For a private stream test,
   first pair to an assigned match, then choose **Test private stream**. This
   checks that the provider receives the test without a public match broadcast.

## Prepare and run games

- Select **Show pairing QR code**. Scan with a phone, sign in to Field Ops and
  confirm the assigned city, pitch and venue-local time. Alternatively, use the
  short pairing code from the game page. Pairing automatically requests separate
  permission to record offline. If preparation fails, reconnect and retry.
- To prepare another game while online, choose **Save this game and pair another**.
  Switch back using the saved pitch and local kickoff time. Stop output before
  changing games. Recheck the camera and private test after equipment changes.
- On the phone choose **Start Stream**. Broadcaster starts the backup before
  sending video. Verify the live player and scoreboard. Start the match clock
  separately at kickoff. Use one Field Ops login to resume on another phone.
- If internet is down, select a prepared game and confirm **Record locally**.
  Local starts are available from two hours before scheduled kickoff through
  two hours after the scheduled finish. The phone still needs internet for match
  controls. A local-only recording uses a blank overlay. Once online, a fresh
  **Start Stream** command for that game can add a live feed to the same file.
- During a streaming interruption, OBS retries and the backup continues.
  Leave OBS and Broadcaster open. Use **Stop video and recording** locally
  when the game finishes if the phone cannot reach the laptop.

## Recordings and disruptions

Broadcaster records game and attempt identifiers, UTC start and stop, connection
gaps, file details and clock uncertainty where available. Offline recordings and
backups with gaps enter a private queue. **Recover a recording** lets you submit
an original completed backup from the selected game. Every uploaded replay
requires an admin decision in Field Ops. Publication requires a final result.

- Keep the app open to upload. Transfers pause during setup and capture, then
  resume through TUS. The app persists the upload link and fingerprint in
  encrypted storage and asks the service for the verified byte offset on resume.
  It rechecks expired links and retains jobs across restarts and game changes.
- An upload credential lasts through seven days after the scheduled finish.
  After expiration, ask an admin to extend access and choose **Retry upload**.
  A live pairing is unnecessary for a prepared backup. Legacy 0.3.0 transfers
  need the original pairing to migrate through **Recover a recording**.
- Check the admin decision under **Recordings**. If an admin requests another
  upload, restore the original file and retry. Broadcaster never deletes local
  recordings, scans personal folders or publishes a replay from the laptop.
- If OBS disconnects, reconnect before changing games. Keep the same profile,
  collection, recording folder and stream destination. Broadcaster refuses to
  adopt unrelated recordings. For an uncertain command, restart OBS, reconnect,
  verify no output is running, then select **Stop video and recording**.
  Restart verification uses the listening PID, launch time and installed OBS
  path. Unconfirmed files stay flagged for manual inspection.
- For laptop replacement use the signed-in phone and confirm the replacement in
  Field Ops. Keep any local footage on the original laptop for review.

## Environments and upgrades

The private staging app uses a separate installation identity and only connects
to [staging Field Ops](https://ops-staging.field.bh). A new signed stable install
defaults to [production Field Ops](https://field-ops-production.vercel.app).
An upgrade keeps the existing environment and encrypted state. Stop any output
and save or forget the selected game before changing environments. OBS profiles,
sessions, upload permissions and jobs stay with their original servers. Uploads
resume when you return to that environment. Localhost is available only in an
unpackaged development session.

Stable builds check the configured HTTPS release feed when idle and offer
**Update and restart** between games. They require a verified signed installer.
Updates never install on quit. Staging does not use the public updater.

## Development and packaging

Run these from the broadcaster directory.

```sh
npm ci
npm test
npm start
```

The staging workflow sets `FIELDRUSH_DESKTOP_CHANNEL=staging` and runs
`npm run package:mac:staging` on macOS or `npm run package:win:staging`
on Windows. The installers live under `dist/`. A staging package must stay
in private storage. The scripts do not publish releases.

For a stable Mac build use `npm run package:mac` with a full Developer ID
Application identity in `CSC_NAME` and either Apple API credentials
(`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) or Apple ID,
app-specific password and team ID. This generates signed DMGs and matching
update ZIPs for both Mac architectures. The Windows command
`npm run package:win` needs `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` and
`WIN_PUBLISHER_NAME` for Authenticode and update verification.

Keep secrets out of source control. Stable packaging defaults to the approved
GitHub Releases feed for `alituco/fieldrush-broadcaster-releases`. To change
the feed at build time set `FIELDRUSH_RELEASE_FEED` to a public HTTPS endpoint.
Publish only approved signed artifacts, checksums, release notes and matching
update manifests. Never upload application source or local settings.

## Before distribution

Deploy the matching broadcast, recording review and staff migrations and Field
Ops endpoints. The legacy CLI is excluded from desktop packaging. Supabase and
Cloudflare provider credentials remain on the server.

Verify fresh installation and upgrades on clean Windows 11 x64, Intel Mac and
Apple Silicon Mac accounts. Exercise a physical camera and microphone, the
scoreboard at both presets, private tests, a full game, a second active pitch,
network loss and reconnection, laptop replacement, pause and restart, and admin
review. Test altered installers and failed updates. Mocked tests do not measure
field bandwidth, USB stability, OS trust prompts or camera runtime.
