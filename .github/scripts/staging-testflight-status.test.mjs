import assert from 'node:assert/strict';
import test from 'node:test';
import { checkBuilds } from './staging-testflight-status.mjs';

test('Apple availability requires the correct staging app, active build and internal group', async () => {
  const app = { id: 'test', attributes: { bundleId: 'com.alialtaraif.field.staging' } };
  const detail = { type: 'buildBetaDetails', id: 'd1' };
  const internal = { type: 'betaGroups', id: 'g1' };
  const build = {
    attributes: { version: '123', expired: false, processingState: 'VALID' },
    relationships: { buildBetaDetail: { data: detail }, betaGroups: { data: [internal] } },
  };
  const group = { name: 'admins', isInternalGroup: true };
  const beta = { internalBuildState: 'IN_BETA_TESTING' };
  const get = async (path, query) => {
    if (path === 'apps') {
      assert.equal(query['filter[bundleId]'], 'com.alialtaraif.field.staging');
      return { data: [app] };
    }
    assert.equal(path, 'builds');
    assert.equal(query['filter[app]'], 'test');
    return { data: [build], included: [{ ...internal, attributes: group }, { ...detail, attributes: beta }] };
  };
  const available = async () => (await checkBuilds(get, 'admins'))[0].available;
  assert.equal(await available(), true);
  assert.equal((await checkBuilds(get, 'other'))[0].available, false);
  for (const [object, field, value] of [
    [group, 'isInternalGroup', false],
    [beta, 'internalBuildState', 'READY_FOR_BETA_TESTING'],
    [build.attributes, 'expired', true],
    [build.attributes, 'processingState', 'PROCESSING'],
    [build.relationships.betaGroups, 'data', []],
  ]) {
    const original = object[field];
    object[field] = value;
    assert.equal(await available(), false);
    object[field] = original;
  }
  app.attributes.bundleId = 'com.alialtaraif.field';
  await assert.rejects(available, /Wrong app/);
});
