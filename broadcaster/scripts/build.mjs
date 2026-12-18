import { buildOptions } from './build-options.mjs';
import { build, Platform, Arch } from 'electron-builder';

const [target, mode = 'stable'] = process.argv.slice(2);
const staging = mode === 'staging';
const mac = target === 'mac';
if (!['stable', 'staging'].includes(mode) || !['mac', 'win'].includes(target) ||
    process.platform !== (mac ? 'darwin' : 'win32')) {
  throw new Error('Build the installer on its target platform.');
}
const config = buildOptions(mac, staging);
await build({ targets: mac ? Platform.MAC.createTarget(null, Arch.arm64, Arch.x64)
  : Platform.WINDOWS.createTarget('nsis', Arch.x64), config, publish: 'never' });
