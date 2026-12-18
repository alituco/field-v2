import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
test('every relative desktop import is included in the distributable', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const pending = [pkg.main], seen = new Set();
  while (pending.length) {
    const source = pending.pop(); if (seen.has(source)) continue; seen.add(source);
    assert.ok(pkg.build.files.includes(source) || (source.startsWith('src/desktop/') && pkg.build.files.includes('src/desktop/**/*')), `Missing packaged file: ${source}`);
    const text = await fs.readFile(path.join(root, source), 'utf8');
    for (const [, imported] of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      if (imported.startsWith('.')) pending.push(path.normalize(path.join(path.dirname(source), imported)));
    }
  }
  assert.equal(pkg.build.files.includes('src/index.mjs'), false);
  assert.equal(pkg.build.files.some(file => file.includes('.env')), false);
  assert.equal(pkg.build.mac.hardenedRuntime, true);
  assert.equal(pkg.build.mac.notarize, true);
});

test('bundled fonts retain their license notices', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const fonts = pkg.build.extraResources.find(resource => resource.to === 'fonts');
  assert.ok(fonts);
  for (const font of ['Outfit', 'PlusJakartaSans']) {
    assert.ok(fonts.filter.includes(`${font}.ttf`));
    assert.ok(fonts.filter.includes(`${font}-LICENSE.txt`));
    assert.ok((await fs.readFile(path.resolve(root, fonts.from, `${font}-LICENSE.txt`), 'utf8')).trim());
  }
});

test('builder validates both platforms and release channels, separating staging from signed deployments', async () => {
  const { buildOptions } = await import('../scripts/build-options.mjs');
  const { getConfig, validateConfiguration } = await import('app-builder-lib/out/util/config/config.js');
  for (const mac of [true, false]) {
    assert.throws(() => buildOptions(mac, false, {}), /signing|certificate/);
    assert.throws(() => buildOptions(mac, true, {}), /CHANNEL/);
    for (const staging of [true, false]) {
      const env = staging ? { FIELDRUSH_DESKTOP_CHANNEL: 'staging' } : {
        CSC_NAME: 'Developer ID Application: Fieldrush (ABCDEF1234)',
        APPLE_API_KEY: 'key', APPLE_API_KEY_ID: 'id', APPLE_API_ISSUER: 'issuer',
        WIN_CSC_LINK: 'certificate', WIN_CSC_KEY_PASSWORD: 'password', WIN_PUBLISHER_NAME: 'Fieldrush',
      };
      const options = buildOptions(mac, staging, env);
      const config = await getConfig(root, null, options);
      await validateConfiguration(config, { isEnabled: false });
      assert.equal(config.forceCodeSigning, !staging);
      assert.equal(config.appId, 'gg.fieldrush.broadcaster' + (staging ? '.staging' : ''));
      assert.equal(config.extraMetadata.desktopChannel, staging ? 'staging' : 'stable');
      if (staging) assert.ok(!config.publish);
      else assert.equal(new URL(config.publish[0].url).origin, 'https://github.com');
      if (mac) assert.equal(config.mac.notarize, !staging);
      if (!mac && !staging) assert.equal(config.win.signtoolOptions.publisherName, 'Fieldrush');
    }
  }
});
