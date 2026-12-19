const $ = id => document.getElementById(id);
let state = {}, busy = false, previewing = false, toastTimer;
function notice(message) { $('toast').textContent = message; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4500); }
function error(message) { $('error').textContent = message || ''; $('error').hidden = !message; }
async function invoke(action, value, message) {
  if (busy) return;
  busy = true; render(); error(null);
  try {
    const result = await window.fieldrush.invoke(action, value);
    if (!result.ok) throw new Error(result.error);
    if (message) notice(message);
    return result.value;
  } catch (e) { error(e.message); }
  finally { busy = false; render(); }
}
function fillDevices(devices) {
  if (!devices) return;
  for (const [id, list, chosen] of [['camera', devices.cameras, state.cameraId], ['microphone', devices.microphones, state.microphoneId]]) {
    const select = $(id), previous = select.value || chosen;
    select.replaceChildren(new Option(id === 'camera' ? 'Select your USB camera' : 'Choose an input or mute audio', ''));
    if (id === 'microphone') select.add(new Option('Mute all audio', '__mute__'));
    for (const device of list || []) select.add(new Option(device.name, device.id));
    if (id === 'microphone' && state.cameraId && chosen == null && !previous) select.value = '__mute__';
    else if (previous && [...select.options].some(option => option.value === previous)) select.value = previous;
    else if (id === 'camera') {
      const osmo = (list || []).find(device => /osmo|dji/i.test(device.name));
      if (osmo) select.value = osmo.id;
    }
  }
  $('devices-section').hidden = false;
}
function render(next) {
  if (next) {
    if (state.server && next.server !== state.server) {
      $('pair-code').value = '';
      $('camera').value = next.cameraId || '';
      $('microphone').value = next.microphoneId || '';
      $('preview').hidden = true; $('preview-empty').hidden = false;
    }
    if (state.server !== next.server || state.quality !== next.quality) $('quality').value = next.quality || '1080p';
    if (state.error && !next.error && $('error').textContent === state.error) error(null);
    state = next;
  }
  const status = state.status || {}, paired = state.pairing;
  document.querySelectorAll('button').forEach(button => { button.disabled = busy || state.busy; });
  $('progress-panel').hidden = !state.progress; $('progress').textContent = state.progress || '';
  $('pause-upload').hidden = !state.canPauseUpload; $('pause-upload').disabled = false;
  $('restart-recovery').hidden = !state.hasRecovery;
  const warning = [
    ...(state.outputUncertain ? ['OBS disconnected while video may still be running. Reconnect OBS before changing the match or closing Fieldrush.'] : (status.warnings || [])),
    ...(status.advisories || []),
  ].join(' ');
  $('warning').textContent = warning; $('warning').hidden = !warning;
  $('devices-section').hidden = !status.connected;
  $('connect').textContent = status.connected ? 'Reconnect' : 'Connect OBS';
  if (state.hasObsPassword) $('obs-password').placeholder = 'Saved securely — leave blank to reuse';
  if (!$('device-name').value) $('device-name').value = state.displayName || '';
  $('pair-form').hidden = Boolean(paired); $('paired').hidden = !paired;
  const production = state.server === 'https://field-ops-production.vercel.app';
  const local = ['http://127.0.0.1:3000', 'http://localhost:3000'].includes(state.server);
  $('environment-label').textContent = production ? 'PRODUCTION' : local ? 'LOCAL' : 'STAGING';
  $('environment-help').textContent = `${production ? 'Production broadcasts reach real players.' : local ? 'Local development is for testing.' : 'Staging is for rehearsals.'} Stop output and forget your pairing before switching.`;
  $('local-server').hidden = !state.development; $('local-server').disabled = !state.development;
  $('server').value = local ? 'http://127.0.0.1:3000' : state.server || 'https://ops-staging.field.bh';
  $('server').disabled = Boolean(state.stagingOnly || state.link || paired || busy || state.busy || state.outputUncertain || state.outputHeld || status.streaming || status.recording);
  $('configure').disabled = busy || state.busy || !status.connected || status.streaming || status.recording;
  $('choose-folder').textContent = state.recordingDirectory || 'Choose a folder on this laptop ›';
  $('disk').textContent = state.freeBytes == null ? 'Local recording keeps a copy if the internet drops.' : `${(state.freeBytes / 1024 ** 3).toFixed(1)} GB free · ${state.diskPolicyLabel || 'at least 5 GB needed'}`;
  $('match-name').textContent = paired?.matchLabel || (paired?.matchKind === 'SOLO' ? 'Solo match' : 'Clan match');
  $('match-details').textContent = details(paired);
  $('expires').textContent = paired ? `Pairing expires ${new Date(paired.expiresAt).toLocaleString()}` : '';
  $('connection').textContent = status.streaming ? '● Streaming' : status.recording ? '● Recording locally' : paired && state.reachable && status.configured ? 'Camera connected' : status.connected ? 'OBS connected' : 'Getting ready';
  $('connection').classList.toggle('live', status.streaming);
  $('video-status').textContent = status.streaming ? 'Live video sending' : status.configured ? 'Camera configured' : 'Camera not configured';
  $('recording-status').textContent = status.recording ? '● Backup recording' : 'Backup not recording';
  $('audio-level').style.width = `${Math.max(0, Math.min(1, status.audioLevel || 0)) * 100}%`;
  $('audio-label').textContent = ! $('microphone').value ? 'Select field audio or choose mute.' : $('microphone').value !== '__mute__' ? 'Check that the audio meter moves.' : 'Field audio is muted.';
  for (const [id, good] of [['check-camera', status.configured && status.cameraAvailable && status.microphoneAvailable], ['check-recording', state.lastLocalTest], ['check-pairing', paired && state.reachable], ['check-upload', state.lastStreamTest]]) $(id).classList.toggle('passed', Boolean(good));
  $('local-test').disabled = busy || state.busy || !status.configured || status.streaming || status.recording;
  $('stream-test').disabled = busy || state.busy || !status.configured || !paired || !state.reachable || status.streaming || status.recording;
  $('stop-local').hidden = !status.streaming && !status.recording && !state.outputHeld;
  $('forget').disabled = busy || state.busy || status.streaming || status.recording || state.outputUncertain || state.outputHeld;
  $('recover-recording').disabled = busy || state.busy || !paired || status.streaming || status.recording || state.outputUncertain || state.outputHeld;
  $('pair-form').querySelector('button').disabled = busy || state.busy || state.outputUncertain || state.outputHeld;
  renderOperations(status, paired);
  $('version').textContent = ['Fieldrush Broadcaster ' + (state.version || ''), state.platform === 'win32' ? 'Windows' : 'Mac', state.obsVersion && 'OBS ' + state.obsVersion].filter(Boolean).join(' · ');
  if (next?.error) error(next.error);
}
$('connect-form').addEventListener('submit', async event => { event.preventDefault(); const devices = await invoke('connect-obs', { password: $('obs-password').value }, 'OBS connected'); $('obs-password').value = ''; fillDevices(devices); });
$('pair-form').addEventListener('submit', async event => { event.preventDefault(); const paired = await invoke('pair', { code: $('pair-code').value, displayName: $('device-name').value }, 'Laptop paired to your match'); if (paired) $('pair-code').value = ''; });
$('configure').onclick = () => {
  if (!$('microphone').value) return error('Choose a microphone or explicitly mute field audio.');
  return invoke('configure', { cameraId: $('camera').value, microphoneId: $('microphone').value === '__mute__' ? null : $('microphone').value, quality: $('quality').value }, 'Camera setup saved');
};
$('show-link').onclick = () => invoke('show-link', { displayName: $('device-name').value });
$('save-game').onclick = () => invoke('select-game', null, 'Game saved on this laptop');
$('refresh-devices').onclick = async () => fillDevices(await invoke('devices'));
$('server').onchange = () => invoke('set-server', $('server').value);
for (const [id, action, message] of [
  ['open-obs', 'open-obs'], ['referee', 'open-referee'], ['open-controls', 'open-referee'], ['guide', 'open-guide'],
  ['choose-folder', 'choose-folder'], ['forget', 'forget', 'Pairing forgotten on this laptop'], ['open-recordings', 'open-recordings'],
  ['local-test', 'local-test', 'Local recording test passed'], ['stream-test', 'stream-test', 'Private stream test passed'],
  ['install-update', 'install-update'], ['record-locally', 'record-locally'], ['close-link', 'close-link'],
  ['practice-network', 'practice-network', 'Field Ops is reachable'], ['prepare-game', 'prepare-game', 'Offline recording prepared'],
  ['stop-local', 'stop-local'], ['recover-recording', 'recover-recording'], ['restart-recovery', 'restart-recovery'],
]) $(id).onclick = () => invoke(action, undefined, message);
$('pause-upload').onclick = () => window.fieldrush.invoke('cancel-upload');
window.fieldrush.onState(render);
void window.fieldrush.invoke('state').then(result => { if (result.ok) render(result.value); else error(result.error); });
setInterval(async () => {
  if (previewing || busy || !state.status?.configured) return;
  previewing = true;
  try {
    const result = await window.fieldrush.invoke('preview');
    if (result.ok && typeof result.value === 'string' && result.value.startsWith('data:image/')) {
      $('preview').src = result.value; $('preview').hidden = false; $('preview-empty').hidden = true;
    } else { $('preview').hidden = true; $('preview-empty').hidden = false; }
  } finally { previewing = false; }
}, 1500);

function details(game) {
  if (!game) return '';
  let kickoff = '';
  if (game.startsAt) {
    const date = new Date(game.startsAt);
    try {
      kickoff = date.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric',
        hour: 'numeric', minute: '2-digit', timeZone: game.timezone || 'UTC', timeZoneName: 'short' });
    } catch { kickoff = date.toUTCString(); }
  }
  return [game.city, game.venue, game.pitch, kickoff].filter(Boolean).join(' · ');
}
function timer(ms) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
}

function renderOperations(status, game) {
  const held = Boolean(status.recording || status.streaming || state.outputUncertain || state.outputHeld);
  const locked = busy || state.busy || held;
  const equipment = status.configured && status.cameraAvailable && status.microphoneAvailable;
  const timeLeft = state.remainingMinutes == null ? '' : 'About ' + state.remainingMinutes + ' min of disk space left';
  if (timeLeft) $('disk').textContent += ' · ' + timeLeft;
  $('capture').hidden = !held;
  $('capture-status').textContent = status.testing ? 'PRIVATE TEST' : status.reconnecting ? 'STREAM RECONNECTING' :
    status.streaming ? 'SENDING VIDEO' : status.recording ? 'RECORDING LOCALLY' : 'CHECK OBS';
  $('capture-game').textContent = status.testing ? 'Private camera check' : [game?.matchLabel, details(game)].filter(Boolean).join(' · ');
  $('capture-details').textContent = [status.recording ? 'Backup ' + timer(status.recordingMs || 0) : 'Backup not confirmed', timeLeft,
    status.offlineRecording && state.reachable && 'Use Start Stream in Field Ops to go live.'].filter(Boolean).join(' · ');
  if (status.reconnecting) {
    $('video-status').textContent = 'Stream reconnecting';
    $('connection').textContent = 'Reconnecting';
    $('connection').classList.toggle('live', false);
  }
  $('connection-help').textContent = status.connected ? 'OBS connected. If a device is missing, allow OBS camera and microphone access in ' +
    (state.platform === 'win32' ? 'Windows Settings → Privacy & security.' : 'System Settings → Privacy & Security.') : 'After installing OBS, open it and retry Connect OBS.';
  const prepared = state.prepared;
  $('prepared').textContent = prepared?.reason || (prepared?.prepared ? 'Offline recording prepared' : '');
  $('prepare-game').hidden = Boolean(prepared?.prepared || state.offlineOnly);
  $('prepare-game').disabled = locked || !state.reachable;
  $('record-locally').hidden = held;
  $('record-locally').disabled = locked || !equipment || !prepared?.allowed;
  $('save-game').disabled = locked || state.hasRecovery;
  $('choose-folder').disabled = $('quality').disabled = $('camera').disabled = $('microphone').disabled = locked;
  $('configure').disabled = locked || !status.connected;
  $('local-test').disabled ||= held;
  $('stream-test').disabled ||= held;
  $('practice-network').disabled = locked;
  $('practice-network').hidden = Boolean(game);
  $('stream-test').hidden = !game;
  $('open-controls').hidden = !game;
  if (state.offlineOnly) $('expires').textContent = 'Recording only. Pair again for live streaming.';
  if (state.stagingOnly) $('environment-help').textContent = 'Staging is for rehearsals. This build only connects to staging.';
  const stamp = value => value ? ' · ' + new Date(value).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  $('check-recording').textContent = 'Local recording test' + stamp(state.lastLocalTest);
  $('check-upload').textContent = 'Private stream test' + stamp(state.lastStreamTest);
  $('check-scoreboard').classList.toggle('passed', Boolean(status.overlayReady));
  $('check-power').textContent = state.onBattery ? 'Running on battery. Plug in your laptop.' : 'Laptop power connected';
  $('check-power').classList.toggle('passed', state.onBattery === false);
  $('check-network').textContent = 'Field Ops connection' + stamp(state.lastNetworkTest);
  $('check-network').classList.toggle('passed', Boolean(game ? state.reachable : state.lastNetworkTest));
  $('check-pairing').hidden = $('check-upload').hidden = !game;
  $('start-help').textContent = !game ? 'Rehearse with a local file and a connection check. Pair a game for a private stream test.' :
    !state.reachable ? 'Local video stays on this laptop until the connection returns. Match controls still need internet.' :
    'Use Start Stream on your phone. Check playback and the scoreboard. Start the match clock separately at kickoff.';

  const ready = equipment && status.overlayReady && state.lastLocalTest && state.lastStreamTest && state.reachable;
  $('next-step').textContent = held ? $('capture-status').textContent :
    !status.connected ? 'Connect OBS' : !equipment ? 'Set up your camera' :
    !game ? 'Choose your game' : ready ? 'Ready to stream' :
    !state.reachable && prepared?.allowed ? 'Record only' : 'Check before kickoff';
  $('next-help').textContent = game ? [game.matchLabel, details(game)].filter(Boolean).join(' · ') :
    'You can rehearse with a camera and a local recording before your first assignment.';

  $('show-link').hidden = Boolean(state.link);
  $('show-link').disabled = locked;
  $('link').hidden = !state.link;
  $('code-entry').hidden = Boolean(state.link);
  $('pair-form').querySelector('.inline button').disabled = locked || Boolean(state.link);
  if (state.link) {
    $('qr').src = state.link.image;
    $('qr-expiry').textContent = 'Scan before ' + new Date(state.link.expiresAt).toLocaleTimeString();
  } else $('qr').removeAttribute?.('src');
  $('saved-games').hidden = !state.preparedGames?.length;
  if (state.preparedGames?.length) {
    const buttons = state.preparedGames.map(item => {
      const button = document.createElement('button');
      button.className = 'secondary';
      button.textContent = [item.matchLabel, details(item), item.prepared ? 'Prepared' : 'Pairing saved'].filter(Boolean).join(' · ');
      button.disabled = locked || state.hasRecovery || Boolean(state.link);
      button.onclick = () => invoke('select-game', item.deviceKey);
      return button;
    });
    $('game-list').replaceChildren(...buttons);
  }
  $('update').hidden = !state.update;
  $('update-message').textContent = state.update?.error || 'Broadcaster ' + state.update?.version + ' is available between games.';
  $('install-update').hidden = !state.update?.version;
  $('install-update').disabled = !state.canUpdate || locked;
  if (state.jobs) renderJobs(state.jobs, locked);
}

function renderJobs(jobs, locked) {
  const names = {
    QUEUED: 'Waiting to upload', PAUSED: 'Paused', RETRYING: 'Retrying automatically',
    ACTION_REQUIRED: 'Needs attention', PROCESSING: 'Processing privately', PENDING_REVIEW: 'Awaiting admin review',
    ATTACHING: 'Admin approved, publishing', ATTACHED: 'Published', REJECTED: 'Rejected by admin',
    REUPLOAD_REQUESTED: 'Admin requested a new upload',
  };
  const rows = [...jobs].reverse().map(job => {
    const row = document.createElement('div');
    const add = (tag, text) => {
      const element = document.createElement(tag);
      element.textContent = text;
      row.append(element);
      return element;
    };
    add('strong', job.label);
    add('p', job.fileName);
    add('small', [job.progress || names[job.status] || 'Pending', job.reason].filter(Boolean).join(' · ')).dataset.status = job.status;
    const action = (label, name) => {
      const button = add('button', label);
      button.className = 'text';
      button.disabled = locked;
      button.onclick = () => invoke('job-action', { id: job.id, action: name });
    };
    if (['PAUSED', 'ACTION_REQUIRED', 'REUPLOAD_REQUESTED'].includes(job.status)) {
      action(job.status === 'PAUSED' ? 'Resume' : 'Retry upload', 'resume');
    } else if (['QUEUED', 'RETRYING'].includes(job.status)) action('Pause', 'pause');
    action('Locate original', 'locate');
    return row;
  });
  $('jobs').replaceChildren(...rows);
}
