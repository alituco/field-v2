// Read only build status and group membership. Never read tester accounts or
// change distribution. This runs inside the protected staging upload step.
import { sign } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const bundle = 'com.alialtaraif.field.staging';
const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');

async function apple(path, filters) {
  const now = Math.floor(Date.now() / 1000);
  const env = process.env;
  const header = encode({ alg: 'ES256', kid: env.APP_STORE_CONNECT_KEY_ID, typ: 'JWT' });
  const claims = encode({ iss: env.APP_STORE_CONNECT_ISSUER_ID, iat: now, exp: now + 120, aud: 'appstoreconnect-v1' });
  const payload = header + '.' + claims;
  const signature = sign('sha256', Buffer.from(payload), {
    key: env.APP_STORE_CONNECT_PRIVATE_KEY,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  const url = new URL('https://api.appstoreconnect.apple.com/v1/' + path);
  url.search = new URLSearchParams(filters);
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + payload + '.' + signature },
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error('App Store Connect status unavailable', { cause: response.status });
  return response.json();
}

export async function checkBuilds(get, group) {
  const apps = await get('apps', { 'filter[bundleId]': bundle, 'fields[apps]': 'bundleId' });
  if (apps.data.length !== 1 || apps.data[0].attributes.bundleId !== bundle) throw new Error('Wrong app');
  const app = apps.data[0].id;
  const result = await get('builds', {
    'filter[app]': app, sort: '-uploadedDate', limit: '3',
    include: 'buildBetaDetail,betaGroups',
    'fields[builds]': 'version,expired,processingState,buildBetaDetail,betaGroups',
    'fields[buildBetaDetails]': 'internalBuildState',
    'fields[betaGroups]': 'name,isInternalGroup',
  });
  const resolve = ref => result.included?.find(v => v.type === ref?.type && v.id === ref?.id)?.attributes;
  return result.data.map(row => {
    const { version, expired, processingState } = row.attributes;
    const internal = resolve(row.relationships?.buildBetaDetail?.data)?.internalBuildState ?? 'UNKNOWN';
    const assigned = (row.relationships?.betaGroups?.data ?? []).some(ref => {
      const value = resolve(ref);
      return value?.isInternalGroup === true && value.name === group;
    });
    return {
      version, processingState, internal, assigned,
      available: expired === false && processingState === 'VALID' && internal === 'IN_BETA_TESTING' && assigned,
    };
  });
}

async function report() {
  const { GITHUB_REF, FIELD_ENVIRONMENT, IOS_STAGING_BUNDLE_ID, TESTFLIGHT_INTERNAL_GROUP } = process.env;
  if (GITHUB_REF !== 'refs/heads/staging' || FIELD_ENVIRONMENT !== 'staging' ||
      IOS_STAGING_BUNDLE_ID !== bundle || !/^\d+$/.test(process.argv[2])) throw new Error('Wrong target');
  const start = Date.now();
  const seen = new Set();
  do {
    const rows = await checkBuilds(apple, TESTFLIGHT_INTERNAL_GROUP || 'admins');
    for (const row of rows) {
      if (seen.has(JSON.stringify(row))) continue;
      if (!/^\d+$/.test(row.version) || !/^[A-Z_]+$/.test(row.processingState) || !/^[A-Z_]+$/.test(row.internal)) continue;
      console.log('Field Staging build', row.version, row.processingState, row.internal,
        'internal group assigned', row.assigned, 'available', row.available);
      seen.add(JSON.stringify(row));
    }
    const current = rows.find(row => row.version === process.argv[2]);
    if (current?.available) return;
    if (current && (['FAILED','INVALID'].includes(current.processingState) ||
      ['EXPIRED','MISSING_EXPORT_COMPLIANCE','PROCESSING_EXCEPTION'].includes(current.internal))) break;
    if (Date.now() - start >= 360000) break;
    await sleep(30000);
  } while (true);
  console.log('::warning::Internal availability has not been confirmed for the uploaded staging build.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  report().catch(error => {
    const status = Number.isInteger(error.cause) ? ' (HTTP ' + error.cause + ')' : '';
    console.log('::warning::Could not confirm staging TestFlight availability' + status + '. Check App Store Connect.');
  });
}
