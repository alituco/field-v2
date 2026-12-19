import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
const execute = promisify(execFile);

const obsMac = '/Applications/OBS.app';
const obsWindows = path.win32.join(process.env.ProgramFiles || 'C:\\Program Files', 'obs-studio', 'bin', '64bit', 'obs64.exe');
const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const listener = [
  "$ErrorActionPreference = 'Stop'",
  '$owners = @(Get-NetTCPConnection -LocalPort 4455 -State Listen | Select-Object -ExpandProperty OwningProcess -Unique)',
  'if ($owners.Count -ne 1) { exit 1 }',
  '$obs = Get-Process -Id $owners[0]',
  '@{id=$obs.Id; ticks=$obs.StartTime.ToUniversalTime().Ticks.ToString(); path=$obs.Path} | ConvertTo-Json -Compress',
].join('; ');

export async function openObs() {
  if (process.platform === 'darwin') {
    await fs.access(obsMac);
    await execute('/usr/bin/open', ['-a', obsMac]);
  } else {
    await fs.access(obsWindows);
    await new Promise((resolve, reject) => {
      const child = spawn(obsWindows, [], { cwd: path.win32.dirname(obsWindows), detached: true, stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  }
}

// Read-only OS evidence, never a renderer-provided “I restarted” assertion.
// PID alone can be reused; include launch time and the exact installed binary.
export async function obsProcessIdentity(run = execute, platform = process.platform) {
  try {
    if (platform === 'win32') {
      const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', listener],
        { timeout: 4500, windowsHide: true, maxBuffer: 65536 });
      const info = JSON.parse(stdout);
      if (!Number.isSafeInteger(info.id) || info.id < 1 || !/^\d{15,20}$/.test(info.ticks) ||
          info.path?.toLowerCase() !== obsWindows.toLowerCase()) return null;
      return [info.id, info.ticks, obsWindows].join(':');
    }
    const { stdout } = await run('/usr/sbin/lsof', ['-nP', '-a', '-iTCP:4455', '-sTCP:LISTEN', '-Fp'], { timeout: 2000, maxBuffer: 65536, env: { ...process.env, LC_ALL: 'C' } });
    const pids = [...new Set(stdout.split('\n').filter(line => /^p\d+$/.test(line)).map(line => line.slice(1)))];
    if (pids.length !== 1) return null;
    const result = await run('/bin/ps', ['-p', pids[0], '-o', 'lstart=', '-o', 'comm='], { timeout: 2000, maxBuffer: 65536, env: { ...process.env, LC_ALL: 'C' } });
    const match = result.stdout.trim().match(/^([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\/Applications\/OBS\.app\/Contents\/MacOS\/OBS)$/);
    return match ? `${pids[0]}:${match[1].replace(/\s+/g, ' ')}:${match[2]}` : null;
  } catch { return null; }
}
