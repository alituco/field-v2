import test from 'node:test';
import assert from 'node:assert/strict';
import { obsProcessIdentity } from '../src/obs-process.mjs';

test('OBS process evidence binds the listening PID, launch time and binary', async () => {
  const run = async (cmd, args) => {
    assert.ok(args.every(arg => typeof arg === 'string'));
    if (cmd.endsWith('lsof')) return { stdout: 'p123\nf9\np123\nf10\n' };
    assert.equal(args[1], '123');
    return { stdout: 'Sun Oct 18 11:20:30 2026 /Applications/OBS.app/Contents/MacOS/OBS\n' };
  };
  assert.equal(await obsProcessIdentity(run, 'darwin'), '123:Sun Oct 18 11:20:30 2026:/Applications/OBS.app/Contents/MacOS/OBS');
});
test('ambiguous, missing or foreign listeners never prove OBS restarted', async () => {
  for (const stdout of ['', 'p12\np13\n']) assert.equal(await obsProcessIdentity(async () => ({ stdout })), null);
  assert.equal(await obsProcessIdentity(async cmd => ({ stdout: cmd.endsWith('lsof') ? 'p123\n' : 'Sun Oct 18 11:20:30 2026 /tmp/not-obs\n' }), 'darwin'), null);
  assert.equal(await obsProcessIdentity(async () => { throw new Error('not running'); }), null);
});

test('Windows restart evidence requires the exact OBS path and listen PID with launch ticks', async () => {
  const path = (process.env.ProgramFiles || 'C:\\Program Files') + '\\obs-studio\\bin\\64bit\\obs64.exe';
  let data = { id: 555, ticks: '638444444444444444', path };
  const run = async (program, args) => {
    assert.match(program, /WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    assert.ok(args.includes('-NoProfile'));
    assert.match(args.at(-1), /Get-NetTCPConnection -LocalPort 4455/);
    return { stdout: JSON.stringify(data) };
  };
  assert.equal(await obsProcessIdentity(run, 'win32'), '555:638444444444444444:' + path);
  data.path = 'C:\\tmp\\obs64.exe';
  assert.equal(await obsProcessIdentity(run, 'win32'), null);
  data = { id: 555, path };
  assert.equal(await obsProcessIdentity(run, 'win32'), null);
});
