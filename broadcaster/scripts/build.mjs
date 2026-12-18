import { build, Platform, Arch } from 'electron-builder';

const [target, mode = 'stable'] = process.argv.slice(2);
const staging = mode === 'staging';
const mac = target === 'mac';
if (!['stable', 'staging'].includes(mode) || !['mac', 'win'].includes(target) ||
    process.platform !== (mac ? 'darwin' : 'win32')) {
  throw new Error('Build the installer on its target platform.');
}
const env = process.env;
if (staging !== (env.FIELDRUSH_DESKTOP_CHANNEL === 'staging')) {
  throw new Error('Set FIELDRUSH_DESKTOP_CHANNEL=staging only when packaging a private staging build.');
}
const config = { extraMetadata: { desktopChannel: mode }, forceCodeSigning: !staging };
if (staging) {
  // Isolate the app, OS credentials and updater from the public release.
  config.appId = 'gg.fieldrush.broadcaster.staging';
  config.productName = 'Fieldrush Broadcaster Staging';
  config.extraMetadata.name = 'field-broadcaster-staging';
  config.publish = null;
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  if (mac) config.mac = { identity: '-', hardenedRuntime: false, notarize: false };
  else config.win = { signAndEditExecutable: false };
} else {
  const url = new URL(env.FIELDRUSH_RELEASE_FEED || 'https://github.com/alituco/fieldrush-broadcaster-releases/releases/latest/download/');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Use a public HTTPS update feed.');
  config.publish = [{ provider: 'generic', url: url.href }];
  if (mac) {
    if (!env.CSC_NAME?.trim().startsWith('Developer ID Application:')) throw new Error('Set CSC_NAME to a Developer ID Application certificate.');
    const identity = env.CSC_NAME.trim().slice('Developer ID Application:'.length).trim();
    if (!identity) throw new Error('Include the complete signing identity and team ID.');
    // electron-builder expects a qualifier without the certificate prefix.
    config.mac = { identity, type: 'distribution' };
    if (!(env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER) &&
        !(env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID)) {
      throw new Error('Configure Apple notarization credentials first.');
    }
  } else {
    if (!env.WIN_CSC_LINK || !env.WIN_CSC_KEY_PASSWORD || !env.WIN_PUBLISHER_NAME?.trim()) {
      throw new Error('Configure the Windows signing certificate, password and verified publisher name first.');
    }
    config.win = { publisherName: env.WIN_PUBLISHER_NAME.trim() };
  }
}
await build({ targets: mac ? Platform.MAC.createTarget(null, Arch.arm64, Arch.x64)
  : Platform.WINDOWS.createTarget('nsis', Arch.x64), config, publish: 'never' });
