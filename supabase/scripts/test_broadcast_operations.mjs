import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { createBroadcastFixture } from "./broadcast_recording_fixture.mjs";

const { PGlite } = createRequire(import.meta.url)(process.env.PGLITE_MODULE || "@electric-sql/pglite");
const db = new PGlite();
const digest = () => createHash("sha256").update(randomUUID()).digest("hex");
const value = async (sql, ...params) => Object.values((await db.query(sql, params)).rows[0])[0];
const exec = async (sql, ...params) => db.query(sql, params);

try {
  await createBroadcastFixture(db);
  await db.exec(`
    alter table public.open_queue_games add column market_city_id text, add column timezone text;
    alter table public.broadcast_commands add column available_at timestamptz default now();
    insert into public.fieldrush_cities values ('phoenix','Phoenix','America/Phoenix'),('bahrain','Bahrain','Asia/Bahrain');
  `);
  await db.exec(await readFile(new URL("../migrations/20261217000100_broadcast_operations.sql", import.meta.url), "utf8"));
  const games = Array.from({ length: 11 }, (_, i) => ({
    actor: randomUUID(), id: randomUUID(), field: randomUUID(), code: digest(), token: digest(), city: i % 2 ? 'phoenix' : 'bahrain',
  }));
  games[10].field = games[0].field;
  for (const g of games) {
    await exec("insert into profiles values ($1)", g.actor);
    await exec("insert into referee_profiles(profile_id,display_name,role,is_active) values ($1,'Ref','referee',true)", g.actor);
    await exec("insert into fields values ($1,'Pitch A',$2) on conflict do nothing", g.field, g.city);
    await exec(`insert into open_queue_games(id,status,venue,field_id,market_city_id,timezone,starts_at,ends_at)
      select $1,'LIVE','Same venue',$2,id,timezone,now(),now()+interval '1 hour' from fieldrush_cities where id=$3`, g.id,g.field,g.city);
    await exec("insert into open_queue_referee_assignments values ($1,$2)", g.id,g.actor);
    await exec("insert into open_queue_broadcasts(game_id,status) values ($1,'READY')", g.id);
    await exec("select confirm_broadcast_link($1,'SOLO',$2,$3,$4,'Test laptop',now()+interval '10 minutes')",g.actor,g.id,g.code,g.token);
    const s = await value("select broadcast_device_session($1)",g.token);
    assert.equal(s.pitchKey, "field:" + g.field);
    assert.equal(s.city.toLowerCase(), g.city);
    assert.equal(s.timezone, g.city === 'phoenix' ? 'America/Phoenix' : 'Asia/Bahrain');
    g.device = s.deviceKey;
    await exec("update broadcast_devices set obs_connected=true,last_seen_at=now() where device_key=$1",g.device);
  }
  const [a,b] = games;
  const start = g => value("select reserve_broadcast_start($1,'SOLO',$2)",g.actor,g.id);
  await Promise.all(games.slice(0,10).map(start));
  assert.equal(await start(a),a.device);
  assert.equal(await value("select count(*)::int from broadcast_commands"),10);
  await assert.rejects(start(games[10]), /pitch already/);
  await assert.rejects(exec("select confirm_broadcast_link($1,'SOLO',$2,$3,$4,'Replay',now()+interval '10 minutes')",b.actor,b.id,a.code,digest()), /already used/);
  await assert.rejects(exec("select confirm_broadcast_link($1,'SOLO',$2,$3,$4,'Expired',now()-interval '1 second')",a.actor,a.id,digest(),digest()), /expired/);
  const attempt = await value("select attempt_id from open_queue_broadcasts where game_id=$1",a.id);
  const command = await value("update broadcast_commands set status='CLAIMED' where device_key=$1 returning id",a.device);
  assert.equal(await value("select lease_broadcast_input($1,$2,$3)",b.device,command,attempt),false);
  assert.equal(await value("select lease_broadcast_input($1,$2,$3)",a.device,command,attempt),true);
  const replace = (actor,finish=false,id=null) => value("select replace_broadcast_laptop($1,'SOLO',$2,$3,$4,$5)",actor,a.id,a.device,finish,id);
  await assert.rejects(replace(b.actor), /not assigned/);
  await assert.rejects(replace(a.actor), /activation/);
  await exec("update broadcast_device_credentials set activating_until=null where device_key=$1", a.device);
  await exec("update open_queue_broadcasts set live_input_id='inputA',status='LIVE',stream_started_at=now() where game_id=$1",a.id);
  assert.equal((await replace(a.actor)).inputId,"inputA");
  await assert.rejects(value("select broadcast_device_session($1)",a.token), /disconnected/);
  await assert.rejects(replace(a.actor,true,"inputB"),/incomplete/);
  await assert.rejects(start(games[10]), /pitch already/);
  await assert.rejects(exec("select create_broadcast_pairing($1,'SOLO',$2,$3)",a.actor,a.id,digest()), /existing broadcast|Disconnect/);
  assert.equal((await replace(a.actor)).inputId,"inputA");
  await replace(a.actor,true,"inputA");
  assert.equal(await value("select needs_review and live_input_id is null and device_key is null and attempt_id<>$2 from open_queue_broadcasts where game_id=$1",a.id,attempt),true);
  assert.equal(await value("select count(*)::int from broadcast_attempt_history where live_input_id='inputA'"),1);
  await exec("select confirm_broadcast_link($1,'SOLO',$2,$3,$4,'New laptop',now()+interval '5 minutes')",a.actor,a.id,digest(),digest());
  const newDevice = await value("update broadcast_devices set obs_connected=true,last_seen_at=now() where display_name='New laptop' returning device_key");
  await assert.rejects(exec("select reserve_paired_broadcast($1,'SOLO',$2,$3)",a.actor,a.id,a.device),/laptop changed/);
  assert.equal(await value("select status from open_queue_broadcasts where game_id=$1",a.id),"READY");
  assert.equal(await value("select reserve_paired_broadcast($1,'SOLO',$2,$3)",a.actor,a.id,newDevice),newDevice);
  await exec("select queue_broadcast_stop($1,'SOLO',$2,$3,0)",a.actor,a.id,attempt);
  assert.equal(await value("select status from open_queue_broadcasts where game_id=$1",a.id),"STARTING");
  await exec("update open_queue_broadcasts set live_input_id='inputB' where game_id=$1",b.id);
  for (const delay of [30,0,30]) await exec("select queue_broadcast_stop($1,'SOLO',$2,attempt_id,$3) from open_queue_broadcasts where game_id=$2",b.actor,b.id,delay);
  assert.equal(await value("select count(*)::int from broadcast_commands where device_key=$1 and action='STOP_STREAM' and available_at<=now()",b.device),1);
  assert.equal(await value("select count(*)::int from open_queue_broadcasts where status='STARTING'"),9);
  assert.equal(await value("select count(*)::int from open_queue_games where status='LIVE'"),11);
  const third = games[2];
  await exec("update referee_profiles set role='admin' where profile_id=$1",a.actor);
  const forced = await value("select begin_broadcast_device_revocation($1,$2)",a.actor,third.device);
  assert.equal(forced.replacing,true);
  await exec("select replace_broadcast_laptop($1,'SOLO',$2,$3,true,null)",a.actor,third.id,third.device);
  assert.equal(await value("select status='READY' and not needs_review from open_queue_broadcasts where game_id=$1",third.id),true);
  await db.exec("set role authenticated");
  await assert.rejects(exec("select * from broadcast_attempt_history"),/permission denied/);
  await assert.rejects(replace(a.actor),/permission denied/);
  console.log("Ten active pitches, overrun, QR expiry/reuse, provider lease, replacement, delayed and duplicate stops passed.");
} finally { await db.close(); }
