import { app, BrowserWindow, dialog, ipcMain, Menu, powerMonitor, powerSaveBlocker, protocol, safeStorage, session, shell } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { gameSummary, matchesGame, describeGame, recordingPermission, grantFor, prepareGame, selectGame } from './games.mjs';
import { IdleUpdates } from './updates.mjs';
import { UploadQueue, recordingStat } from './upload-queue.mjs';
import { DesktopState } from '../desktop-state.mjs';
import { AgentClient, safeMessage, serverOrigin, PRODUCTION_ORIGIN, STAGING_ORIGIN } from '../agent-client.mjs';
import { ObsController } from '../obs-controller.mjs';
import { isDesktopDocument } from '../desktop-url.mjs';
import { obsProcessIdentity, openObs } from '../obs-process.mjs';
import { recordingDiskPolicy, requireRecordingSpace, SAFETY_RESERVE_BYTES } from './disk-policy.mjs';
import { initializeEnvironment, switchEnvironment, saveEnvironmentObsState, assertRecoveryEnvironment, assertCanForgetPairing } from '../desktop-environments.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));

const appOrigin = 'fieldrush://desktop';
protocol.registerSchemesAsPrivileged([{ scheme: 'fieldrush', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
if (!app.requestSingleInstanceLock()) app.quit();
let window, store, obs, agent, blocker, refreshTimer;
let operationBusy = false;
let quitting = false;
let latest = {};
let stateError = null;
let queue, updates, channel, linkTimer, qr, obsVersion, lastNetworkTest, installing = false;
let progress = null, reconnectAllowed = false, reconnectAt = 0;
let refreshing = null;

function trusted(event) {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
      !isDesktopDocument(event.senderFrame.url)) throw new Error('Untrusted app request.');
}
function handle(name, fn) {
  ipcMain.handle(name, async (event, value) => {
    trusted(event);
    try { return { ok: true, value: await fn(value) }; }
    catch (error) { return { ok: false, error: safeMessage(error) }; }
  });
}
async function operation(fn) {
  if (operationBusy || installing) throw new Error('Another setup step is running. Please wait.');
  operationBusy = true;
  agent?.stop();
  try {
    await queue.interrupt();
    const deadline = Date.now() + 45_000;
    while (agent?.busy && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    if (agent?.busy) throw new Error('Fieldrush is still syncing. Try again shortly.');
    return await fn();
  } finally {
    operationBusy = false;
    progress = null;
    if (store.value.pairing && !quitting) agent.start();
    await refresh();
  }
}

async function refresh() {
  if (refreshing) return refreshing;
  refreshing = refreshState().finally(() => { refreshing = null; });
  return refreshing;
}
async function refreshState() {
  if (!obs || !window || window.isDestroyed()) return;
  if (reconnectAllowed && !obs.connected && !operationBusy && !agent.busy && Date.now() > reconnectAt) {
    reconnectAt = Date.now() + 10_000;
    // Reconnect only after the user has connected once this session. Do not
    // reconfigure scenes or outputs when recovering a socket connection.
    await obs.connect({ password: store.value.obsPassword }).catch(() => {});
  }
  const status = await obs.status().catch(() => ({ connected: false, streaming: false, recording: false }));
  const owned = obs.getState();
  if (owned.target && owned.recordingStartedAt && !operationBusy && !agent.busy) {
    await obs.noteCoverage(status, agent.reachable).catch(() => { stateError = 'Could not save connection history. Check the disk.'; });
  }
  const outputUncertain = !status.connected && Boolean(owned.streamingOwned || owned.recordingOwned || owned.testStream ||
    owned.localTest || owned.outputSessionId || owned.recordIntent || owned.streamIntent);
  if ((status.streaming || status.recording || outputUncertain || operationBusy) && blocker === undefined) blocker = powerSaveBlocker.start('prevent-app-suspension');
  if (!status.streaming && !status.recording && !outputUncertain && !operationBusy && blocker !== undefined) { powerSaveBlocker.stop(blocker); blocker = undefined; }
  let freeBytes = null;
  if (store.value.recordingDirectory) {
    try { const space = await fs.statfs(store.value.recordingDirectory); freeBytes = space.bavail * space.bsize; } catch { /* shown as unavailable */ }
  }
  const diskPolicy = recordingDiskPolicy(store.value.server, !app.isPackaged);
  if (freeBytes !== null && freeBytes < SAFETY_RESERVE_BYTES && status.recording && owned.recordingOwned) {
    stateError = 'Recording stopped: less than 256 MB of disk space remains. Free space before restarting.';
    await obs.stopCurrent().catch(() => { stateError = 'Disk nearly full. Could not stop the recording automatically; stop OBS now.'; });
  }
  agent.freeBytes = freeBytes;
  const selected = agent.publicSession() || (store.value.selectedOffline && gameSummary(store.value.selectedOffline));
  const preparedGames = (store.value.preparedGames || []).map(game => ({ ...gameSummary(game), prepared: Boolean(grantFor(store.value, game)) }));
  const time = Date.now();
  const equipmentOK = status.connected && status.cameraAvailable && status.microphoneAvailable && status.configured;
  const fresh = stamp => equipmentOK && time - Date.parse(stamp) < 4 * 60 * 60_000;
  const networkOK = agent.reachable && !status.reconnecting;
  if ((!equipmentOK && store.value.lastLocalTest || (!equipmentOK || !networkOK) && store.value.lastStreamTest) && !operationBusy && !agent.busy) {
    await store.update({ ...(!equipmentOK ? { lastLocalTest: null } : {}), lastStreamTest: null });
  }
  latest = {
    server: store.value.server, development: !app.isPackaged,
    displayName: store.value.displayName || os.userInfo().username + '’s laptop',
    platform: process.platform, stagingOnly: channel === 'staging', quality: store.value.quality || '1080p',
    obsVersion, onBattery: powerMonitor.isOnBatteryPower(), lastNetworkTest,
    remainingMinutes: freeBytes == null ? null : Math.floor(Math.max(0, freeBytes - SAFETY_RESERVE_BYTES) * 8 /
      ((store.value.quality === '720p' ? 3160 : 6160) * 1000 * 60 * 1.1)),
    preparedGames, prepared: recordingPermission(store.value),
    link: store.value.pendingLink && qr ? { image: qr, expiresAt: store.value.pendingLink.expiresAt } : null,
    jobs: queue.summaries(), update: updates?.state, canUpdate: canUpdate(),
    recordingDirectory: store.value.recordingDirectory || '',
    cameraId: store.value.cameraId || '', microphoneId: store.value.microphoneId ?? null,
    hasObsPassword: Boolean(store.value.obsPassword),
    pairing: selected, reachable: agent.reachable, offlineOnly: Boolean(store.value.selectedOffline),
    status, freeBytes, diskPolicyLabel: diskPolicy.label, busy: operationBusy || installing, progress: progress || queue.progress, outputUncertain, outputHeld: Boolean(owned.target || owned.testStream || owned.localTest || owned.outputSessionId || owned.recordIntent || owned.streamIntent || owned.recordingOwned || owned.streamingOwned), canPauseUpload: Boolean(queue.current && queue.progress), hasRecovery: Boolean(store.value.recovery),
    error: stateError || agent.error || null,
    lastLocalTest: fresh(store.value.lastLocalTest) ? store.value.lastLocalTest : null,
    lastStreamTest: networkOK && fresh(store.value.lastStreamTest) ? store.value.lastStreamTest : null,
    version: app.getVersion(),
  };
  agent.minutesRemaining = latest.remainingMinutes;
  agent.onBattery = latest.onBattery;
  window.webContents.send('state-changed', latest);
  return latest;
}

async function checkFolder(folder) {
  if (!folder) throw new Error('Choose a backup folder first.');
  const space = await fs.statfs(folder);
  requireRecordingSpace(space.bavail * space.bsize, recordingDiskPolicy(store.value.server, !app.isPackaged));
  const test = path.join(folder, '.fieldrush-' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(test, 'Fieldrush', { flag: 'wx', mode: 0o600 });
    await fs.unlink(test);
  } catch { throw new Error('Choose a writable recording folder and check the drive.'); }
}

function outputsBusy() {
  const owned = obs.getState();
  return Boolean(latest.status?.recording || latest.status?.streaming || owned.target || owned.outputSessionId ||
    owned.recordIntent || owned.streamIntent || owned.localTest || owned.testStream || owned.streamingOwned || owned.recordingOwned);
}
function canUpdate() {
  return !quitting && !operationBusy && !agent.busy && !outputsBusy() && !queue.active && !queue.pending &&
    !store.value.pairing && !store.value.selectedOffline && !store.value.pendingLink && !store.value.pendingPair && !store.value.recovery;
}

async function preflight() {
  await queue.interrupt();
  await checkFolder(store.value.recordingDirectory);
  await obs.confirmFolder(store.value.recordingDirectory);
}

async function configureController() {
  if (store.value.cameraId && store.value.recordingDirectory) {
    await checkFolder(store.value.recordingDirectory);
    await obs.configure({ cameraId: store.value.cameraId, microphoneId: store.value.microphoneId ?? null,
      recordingDirectory: store.value.recordingDirectory, quality: store.value.quality });
    await obs.confirmFolder(store.value.recordingDirectory);
  }
}

async function requireKnownIdle() {
  const status = await obs.status(), owned = obs.getState();
  if (status.streaming || status.recording || owned.outputSessionId || owned.recordIntent || owned.streamIntent || owned.target || owned.testStream || owned.localTest || (!status.connected && (owned.recordingOwned || owned.streamingOwned))) {
    throw new Error('Reconnect OBS and stop the video and recording before changing this setup.');
  }
}

function createControllers() {
  const server = store.value.server;
  const controller = new ObsController({
    getProcessIdentity: obsProcessIdentity, recordingStat,
    workspaceId: store.value.workspaceId, savedState: store.value.obsState || {},
    saveState: value => saveEnvironmentObsState(store, server, value),
    allowedOverlayOrigins: [server],
  });
  obs = controller;
  agent = new AgentClient({ store, obs: controller, development: !app.isPackaged, onChange: () => void refresh() });
  queue = new UploadQueue(store, { development: !app.isPackaged });
  agent.version = app.getVersion();
  agent.onSession = async () => {
    const pair = store.value.pairing;
    if (!pair || grantFor(store.value, pair) || outputsBusy() || operationBusy) return;
    if (agent.nextPreparation > Date.now()) return;
    agent.nextPreparation = Date.now() + 60_000;
    try {
      // Includes 0.3 upgrades and lost authorization responses. Keep this
      // best-effort so an unavailable recording service does not block play.
      await prepareGame(agent);
      if (stateError?.startsWith('Paired. Offline preparation failed.')) stateError = null;
    } catch (error) { stateError = 'Paired. Offline preparation failed. ' + safeMessage(error); }
  };
  agent.beforeStart = async () => {
    await queue.interrupt();
    if (!(await controller.status()).recording) await preflight();
  };
}

async function onPaired() {
  qr = null;
  stateError = null;
  try { await prepareGame(agent); }
  catch (error) { stateError = 'Paired. Offline preparation failed. ' + safeMessage(error); }
}

async function pollLink() {
  if (quitting || installing || operationBusy || !store.value.pendingLink) return;
  try {
    await operation(async () => {
      if (await agent.pollLink()) await onPaired();
    });
  } catch (error) {
    stateError = safeMessage(error);
    if ([400, 401, 403, 404, 410].includes(error.status)) await store.update({ pendingLink: null });
  }
}

async function background() {
  if (quitting || installing || operationBusy) return;
  await refresh();
  if (quitting || installing || operationBusy || agent.busy || outputsBusy()) return;
  void updates?.check();
  await queue.pump();
}

app.whenReady().then(async () => {
  if (!['darwin', 'win32'].includes(process.platform)) { await dialog.showMessageBox({ message: 'Use a Mac or Windows laptop for Fieldrush Broadcaster.' }); app.quit(); return; }
  channel = app.isPackaged ? JSON.parse(await fs.readFile(path.join(app.getAppPath(), 'package.json'), 'utf8')).desktopChannel : null;
  store = new DesktopState(app.getPath('userData'), safeStorage, channel === 'stable' ? PRODUCTION_ORIGIN : STAGING_ORIGIN);
  // Never overwrite an existing encrypted setup when the keychain is locked.
  await store.load();
  if (channel === 'staging' && store.value.server !== STAGING_ORIGIN) throw new Error('Staging cannot open a production profile.');
  // Preserve legacy staging recordings and credentials within their original
  // environment. Invalid saved origins fail closed without overwriting evidence.
  await initializeEnvironment(store, !app.isPackaged);
  createControllers();
  if (channel === 'stable') {
    const { default: updaterModule } = await import('electron-updater');
    updates = new IdleUpdates(updaterModule.autoUpdater, canUpdate);
    updaterModule.autoUpdater.on('error', () => {
      if (installing) { installing = false; progress = null; }
    });
  }
  if (store.value.pendingLink && new URL(store.value.pendingLink.url).origin === store.value.server) {
    qr = await QRCode.toDataURL(store.value.pendingLink.url, { width: 240 });
  }

  protocol.handle('fieldrush', async request => {
    const url = new URL(request.url);
    if (url.hostname !== 'desktop' || request.method !== 'GET') return new Response('', { status: 403 });
    const pathname = url.pathname === '/' ? '/app.html' : url.pathname;
    const files = { '/app.html': ['app.html', 'text/html'], '/app.css': ['app.css', 'text/css'], '/app.js': ['app.js', 'text/javascript'] };
    try {
      if (pathname === '/Outfit.ttf' || pathname === '/PlusJakartaSans.ttf') {
        const fontDir = app.isPackaged ? path.join(process.resourcesPath, 'fonts') : path.resolve(directory, '../../../mobile/assets/fonts');
        return new Response(await fs.readFile(path.join(fontDir, pathname.slice(1))), { headers: { 'Content-Type': 'font/ttf' } });
      }
      const entry = files[pathname];
      if (!entry) return new Response('', { status: 404 });
      return new Response(await fs.readFile(path.join(directory, entry[0])), { headers: { 'Content-Type': entry[1], 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-src 'none'" } });
    } catch { return new Response('', { status: 404 }); }
  });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  window = new BrowserWindow({ width: 1120, height: 850, minWidth: 900, minHeight: 650, title: 'Fieldrush Broadcaster', backgroundColor: '#faf7ef', webPreferences: { preload: path.join(directory, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Fieldrush', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'quit' }] },
    { role: 'editMenu' }, { role: 'windowMenu' },
  ]));
  handle('state', refresh);
  handle('open-obs', async () => {
    try { await openObs(); }
    catch { await shell.openExternal('https://obsproject.com/download'); }
  });
  handle('open-referee', () => shell.openExternal(serverOrigin(store.value.server, !app.isPackaged) + '/'));
  handle('open-guide', () => shell.openExternal(serverOrigin(store.value.server, !app.isPackaged) + '/broadcast/setup'));
  handle('set-server', value => operation(async () => {
    if (channel === 'staging' && value !== STAGING_ORIGIN) throw new Error('This installer is for staging rehearsals only.');
    if (!await switchEnvironment({ store, obs, agent, server: value, development: !app.isPackaged })) return false;
    reconnectAllowed = false;
    obsVersion = lastNetworkTest = qr = null;
    stateError = null;
    createControllers();
    return true;
  }));
  handle('connect-obs', value => operation(async () => {
    const password = typeof value?.password === 'string' && value.password ? value.password : store.value.obsPassword;
    if (typeof password !== 'string' || !password || password.length > 1024) throw new Error('Enter the password from OBS → Tools → WebSocket Server Settings.');
    await obs.connect({ url: 'ws://127.0.0.1:4455', password });
    try { obsVersion = await obs.verifyInstallation(); }
    catch (error) { reconnectAllowed = false; await obs.disconnect(); throw error; }
    await store.update({ obsPassword: password });
    reconnectAllowed = true;
    const status = await obs.status();
    const held = obs.getState();
    if (!status.streaming && !status.recording && !held.outputSessionId && !held.target && !held.testStream && !held.localTest) await obs.prepareWorkspace();
    return await obs.listDevices();
  }));
  handle('devices', () => operation(() => obs.listDevices()));
  handle('choose-folder', () => operation(async () => {
    await requireKnownIdle();
    const result = await dialog.showOpenDialog(window, { title: 'Save match recordings', properties: ['openDirectory', 'createDirectory'], defaultPath: app.getPath('videos') });
    if (result.canceled) return null;
    await checkFolder(result.filePaths[0]);
    await store.update({ recordingDirectory: result.filePaths[0], lastLocalTest: null, lastStreamTest: null });
    return result.filePaths[0];
  }));
  handle('configure', value => operation(async () => {
    await requireKnownIdle();
    if (typeof value?.cameraId !== 'string' || !value.cameraId || (value.microphoneId !== null && typeof value.microphoneId !== 'string')) throw new Error('Select your USB camera and audio input.');
    if (!store.value.recordingDirectory) throw new Error('Choose a folder for the backup recording.');
    await store.update({ cameraId: value.cameraId, microphoneId: value.microphoneId, quality: value.quality === '720p' ? '720p' : '1080p', lastLocalTest: null, lastStreamTest: null });
    await configureController();
  }));
  handle('preview', async () => obs.preview());
  handle('local-test', () => operation(async () => {
    await store.update({ lastLocalTest: null });
    progress = 'Recording a 10-second camera test…'; void refresh();
    await preflight();
    const test = await obs.testRecording(10_000);
    await recordingStat(test.outputPath);
    await store.update({ lastLocalTest: new Date().toISOString() });
  }));
  handle('stream-test', () => operation(async () => {
    await store.update({ lastStreamTest: null });
    if (!store.value.pairing) throw new Error('Pair this laptop to a match first.');
    await preflight();
    progress = 'Preparing a private test. It will not appear on your match page…'; void refresh();
    let failure = null;
    try {
      const input = await agent.request('/api/broadcast-agent/test', { method: 'POST', body: { action: 'prepare' } });
      await obs.startTest(input);
      progress = 'Checking that live video reaches the server…'; void refresh();
      let verified = false;
      for (let attempt = 0; attempt < 15; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        const [remote, local] = await Promise.all([agent.request('/api/broadcast-agent/test'), obs.status()]);
        if (attempt >= 4 && remote.connected === true && local.streaming && local.recording && local.outputBytes > 0) { verified = true; break; }
      }
      if (!verified) throw new Error('The private test did not confirm a working stream. Check the camera and internet before kickoff.');
    } catch (error) { failure = error; }
    finally {
      try { if (obs.getState().testStream) await obs.stopTest(); }
      catch { failure = new Error('The private test could not stop locally. Stop OBS manually, then retry cleanup.'); }
      try { await agent.request('/api/broadcast-agent/test', { method: 'POST', body: { action: 'finish' } }); }
      catch { failure = new Error('Private test cleanup is incomplete. Reconnect and run the test again before starting a match.'); }
    }
    if (failure) throw failure;
    await store.update({ lastStreamTest: new Date().toISOString() });
  }));
  handle('practice-network', () => operation(async () => {
    lastNetworkTest = null;
    const response = await fetch(agent.origin + '/broadcast/setup', {
      method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000),
    });
    if (response.status >= 400) throw new Error('Field Ops is unavailable. Check the internet and try again.');
    lastNetworkTest = new Date().toISOString();
  }));
  handle('cancel-upload', () => {
    const id = queue.current;
    if (id) return operation(async () => { await queue.control(id, 'pause'); });
  });
  handle('job-action', value => operation(async () => {
    if (value?.action === 'locate') {
      const job = queue.jobs.find(item => item.id === value.id);
      if (!job) throw new Error('Recording not found.');
      shell.showItemInFolder(job.path);
      return;
    }
    await queue.control(value?.id, value?.action);
  }));
  handle('restart-recovery', () => operation(async () => {
    if (!store.value.recovery) return;
    assertRecoveryEnvironment(store.value.recovery, store.value.server);
    const answer = await dialog.showMessageBox(window, { type: 'warning', message: 'Forget this old upload attempt?',
      detail: 'Your local backup stays on this laptop. A new upload will need administrator review.',
      buttons: ['Keep upload', 'Start over'], cancelId: 0, defaultId: 0 });
    if (answer.response === 1) await store.update({ recovery: null });
  }));
  handle('recover-recording', () => operation(async () => {
    await requireKnownIdle();
    const game = store.value.pairing || store.value.selectedOffline;
    if (!game) throw new Error('Select the original game before recovery.');
    const pending = store.value.recovery;
    if (pending) assertRecoveryEnvironment(pending, store.value.server, game);
    const recordings = (obs.getState().recordings || []).filter(item => matchesGame(item, game));
    if (!recordings.length) throw new Error('No verified original recording is saved for this match.');
    const chosen = pending ? { filePaths: [pending.path] } : await dialog.showOpenDialog(window, {
      title: 'Choose the original full match recording', properties: ['openFile'], defaultPath: recordings.at(-1).path,
      filters: [{ name: 'Match recordings', extensions: ['mkv', 'mp4', 'mov'] }],
    });
    if (chosen.canceled) return;
    const manifest = recordings.find(item => item.path === chosen.filePaths[0]);
    if (!manifest) throw new Error('Choose an original recording from this match.');
    const consent = await dialog.showMessageBox(window, { type: 'question', message: 'Send this match backup for private review?',
      detail: describeGame(game) + '\n' + path.basename(manifest.path) + '\nOnly an admin can approve publication. Keep Broadcaster open to finish uploading.',
      buttons: ['Cancel', 'Upload privately'], cancelId: 0, defaultId: 0 });
    if (consent.response !== 1) return;
    if (!grantFor(store.value, game)) await prepareGame(agent);
    if (!manifest.size && !pending) Object.assign(manifest, await recordingStat(manifest.path));
    await queue.enqueue(manifest, grantFor(store.value, game), pending);
  }));
  handle('pair', value => operation(async () => {
    await store.update({ displayName: String(value?.displayName ?? '').trim() });
    const pairing = await agent.pair(value?.code, value?.displayName);
    await onPaired();
    return pairing;
  }));
  handle('show-link', value => operation(async () => {
    const name = String(value?.displayName ?? '').trim();
    const url = await agent.createLink(name);
    await store.update({ displayName: name });
    qr = await QRCode.toDataURL(url, { width: 240 });
    stateError = null;
  }));
  handle('close-link', () => operation(async () => {
    await store.update({ pendingLink: null });
    qr = null;
    stateError = null;
  }));
  handle('prepare-game', () => operation(async () => {
    await requireKnownIdle();
    await prepareGame(agent);
    stateError = null;
  }));
  handle('select-game', deviceKey => operation(async () => {
    await selectGame(agent, deviceKey);
    qr = null;
    stateError = null;
  }));
  handle('forget', () => operation(async () => {
    assertCanForgetPairing(store.value);
    await selectGame(agent, null, true);
    qr = null;
    stateError = null;
  }));
  handle('record-locally', () => operation(async () => {
    await requireKnownIdle();
    await preflight();
    const game = agent.publicSession() || store.value.selectedOffline;
    const permission = recordingPermission(store.value);
    if (!game || !permission.allowed) throw new Error(permission.reason);
    const answer = await dialog.showMessageBox(window, { type: 'question', message: 'Record this game locally?',
      detail: describeGame(game) + '\nThis recording will upload privately for administrator review. Match controls still need internet.',
      buttons: ['Cancel', 'Record locally'], cancelId: 0, defaultId: 0 });
    if (answer.response !== 1) return;
    const confirm = recordingPermission(store.value);
    if (!confirm.allowed) throw new Error(confirm.reason);
    await obs.startRecording({ deviceKey: game.deviceKey,
      fixtureId: game.matchKind === 'CLAN' ? game.matchId : null, openQueueGameId: game.matchKind === 'SOLO' ? game.matchId : null });
    await obs.noteCoverage(await obs.status(), false);
  }));
  handle('install-update', async () => {
    if (!updates || !canUpdate() || installing) throw new Error('Wait until setup, recordings and uploads finish.');
    installing = true;
    progress = 'Downloading and verifying the update…';
    await refresh();
    try {
      // macOS signature verification continues asynchronously until quit.
      // Hold the idle reservation until the native updater quits or fails.
      await updates.install();
      progress = 'Restarting Broadcaster…';
    } catch (error) { installing = false; progress = null; throw error; }
  });
  handle('stop-local', () => operation(async () => {
    const answer = await dialog.showMessageBox(window, { type: 'warning', message: 'Stop video on this laptop?', detail: 'This stops the live video and local recording. The match clock and scoring continue.', buttons: ['Keep broadcasting', 'Stop video and recording'], cancelId: 0, defaultId: 0 });
    if (answer.response === 1) {
      const wasTest = Boolean(obs.getState().testStream);
      await obs.stopCurrent();
      if (wasTest && store.value.pairing) await agent.request('/api/broadcast-agent/test', { method: 'POST', body: { action: 'finish' } });
    }
  }));
  handle('open-recordings', async () => {
    if (!store.value.recordingDirectory) throw new Error('Choose a recording folder first.');
    const error = await shell.openPath(store.value.recordingDirectory);
    if (error) throw new Error('Could not open your recording folder.');
  });
  window.on('close', event => {
    if (quitting) return;
    if (outputsBusy() || operationBusy || agent.busy) {
      event.preventDefault();
      void dialog.showMessageBox(window, { type: 'warning', message: 'Keep Fieldrush open during the match.', detail: 'Stop the video and recording before closing the app. You can minimize this window.', buttons: ['Keep open'] });
    }
  });
  app.on('before-quit', event => {
    if (!quitting && (outputsBusy() || operationBusy || agent.busy)) {
      event.preventDefault(); window.show();
      void dialog.showMessageBox(window, { message: 'Stop the stream and recording before quitting Fieldrush.', buttons: ['Keep open'] });
    } else { quitting = true; agent.stop(); queue.abort?.abort(); clearInterval(refreshTimer); clearInterval(linkTimer); }
  });
  await window.loadURL(appOrigin + '/');
  await refresh();
  refreshTimer = setInterval(() => void background().catch(error => { stateError = safeMessage(error); }), 2_000);
  linkTimer = setInterval(() => void pollLink(), 3_000);
  // OBS is connected only by an explicit user action. Merely opening the app
  // never switches scenes, accesses a camera, records, or starts a broadcast.
  if (store.value.pairing) agent.start();
}).catch(async () => { await dialog.showErrorBox('Fieldrush could not open', 'Restart Fieldrush. If the problem continues, reinstall the app.'); app.quit(); });

app.on('second-instance', () => { window?.show(); window?.focus(); });
app.on('window-all-closed', () => app.quit());
