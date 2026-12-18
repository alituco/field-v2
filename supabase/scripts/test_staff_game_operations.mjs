// Disposable PostgreSQL only. No production/staging APIs, messages, credentials or media.
import { createBroadcastFixture } from "./broadcast_recording_fixture.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
const { PGlite } = createRequire(import.meta.url)(process.env.PGLITE_MODULE || "@electric-sql/pglite");
const db = new PGlite();
const query = (sql,...args) => db.query(sql,args);
const value = async (sql,...args) => Object.values((await query(sql,...args)).rows[0])[0];
const migration = async file => db.exec(await readFile(new URL("../migrations/"+file,import.meta.url),"utf8"));
try {
  await createBroadcastFixture(db);
  await db.exec(`
    create table replay_goal_scans(source_type text,match_id uuid,video_id text,status text,goal_positions jsonb,primary key(source_type,match_id,video_id));
    create schema cron;
    create function cron.schedule(text,text,text) returns integer language sql as 'select 1';
    create or replace function fieldrush_private.staff_identity_is_active(uuid) returns boolean language sql as
      'select exists(select 1 from public.referee_profiles where profile_id=$1 and is_active)';
    alter table referee_profiles add column email text;
    alter table open_queue_games add column timezone text default 'Asia/Bahrain',add column location_city text,
      add column location_address text,add column white_score integer,add column black_score integer;
    alter table fixtures add column home_score integer,add column away_score integer;
    alter table fixture_referee_assignments add primary key(fixture_id),add column assigned_by uuid;
    alter table open_queue_referee_assignments add primary key(game_id),add column assigned_by uuid;
    create table fixture_clock_states(fixture_id uuid,status text,started_at timestamptz,accumulated_seconds int);
    create table open_queue_clock_states(game_id uuid,status text,started_at timestamptz,accumulated_seconds int);
    alter table fixture_broadcasts add column updated_at timestamptz;
    alter table open_queue_broadcasts add column updated_at timestamptz;
  `);
  await migration("20261217000100_broadcast_operations.sql");
  await migration("20261217000200_private_recording_review.sql");
  await migration("20261217000300_staff_game_operations.sql");
  const admin=randomUUID(),ref=randomUUID(),replacement=randomUUID(),inactive=randomUUID();
  for(const id of [admin,ref,replacement,inactive]) {
    await query("insert into profiles values($1)",id);
    await query("insert into referee_profiles(profile_id,display_name,role,is_active) values($1,'Staff',$2,$3)",
      id,id===admin?"admin":"referee",id!==inactive);
  }
  for(const role of ["anon","authenticated"]) {
    for(const name of ["ops_monitor(uuid)","ops_inbox(uuid)","ops_action(uuid,text,uuid,text,text)",
        "ops_assign(uuid,text,uuid,uuid,text,uuid,text,boolean)","ops_sms_claim()","ops_sms_finish(uuid,uuid,text,text)"]) {
      assert.equal(await value("select has_function_privilege($1,$2,'execute')",role,name),false);
    }
  }
  const a=randomUUID(),b=randomUUID(),adjacent=randomUUID(),extra=randomUUID();
  for(const id of [a,b,adjacent,extra]){
    await query(`insert into open_queue_games(id,status,venue,starts_at,ends_at,field_id,location_city)
      values($1,'OPEN','Pitch 1',now()+$2*interval '1 minute',now()+($2+60)*interval '1 minute',gen_random_uuid(),$3)`,
      id,id===adjacent?75:15,id===adjacent?"Phoenix":"Bahrain");
  }
  const stale=randomUUID();
  await query(`insert into open_queue_games(id,status,venue,starts_at,ends_at)
    values($1,'CANCELLED','July',now()-interval '90 days',now()-interval '89 days')`,stale);
  await query("insert into open_queue_broadcasts(game_id,status) values($1,'STARTING')",stale);
  const action=(who,name,item=null,phone=null)=>query("select ops_action($1,$2,$3,'SOLO',$4)",who,name,item,phone);
  const inbox=(who)=>value("select ops_inbox($1)",who);
  const monitor=()=>value("select ops_monitor($1)",admin);
  const assign=(game,who,cam,revision=null,reason=null,actor=admin)=>value(
    "select ops_assign($1,'SOLO',$2,$3,$4,$5,$6,$7)",actor,game,who,cam,revision,reason,!!reason);
  const revision=(game)=>value("select revision from open_queue_referee_assignments where game_id=$1",game);
  const scan=()=>query("select fieldrush_private.ops_scan()");
  const claim=()=>value("select ops_sms_claim()");
  const finish=(m,outcome,sid=null)=>query("select ops_sms_finish($1,$2,$3,$4)",m.id,m.ticket,outcome,sid);
  await assert.rejects(value("select ops_monitor($1)",ref),/staff access/);
  await assert.rejects(assign(a,ref,"A",null,null,ref),/staff access/);
  await assert.rejects(assign(a,inactive,"A"),/staff access/);
  await assert.rejects(assign(a,ref,null),/camera/);
  const phone="+12025550101";
  await action(ref,"request",null,phone);
  await assert.rejects(action(ref,"request",null,phone),/Too many/);
  await assert.rejects(action(ref,"verify",null,"+97330000000"),/code/);
  await action(ref,"check",null,phone);
  await action(ref,"verify",null,phone);
  assert.equal((await inbox(ref)).smsEnabled,true);
  await assign(a,ref,"Kit 1");
  await assert.rejects(assign(a,replacement,"Kit 2"),/changed/);
  await assert.rejects(assign(b,ref,"Kit 2"),/referee already/);
  await assert.rejects(assign(b,replacement,"  KIT  1 "),/camera already/);
  const first=await claim();
  assert.equal(first.phone,phone);
  assert.equal(await claim(),null);
  await finish(first,"RETRY");
  await db.exec("update fieldrush_private.ops_messages set sms_next_at=now()");
  const second=await claim();
  assert.notEqual(second.ticket,first.ticket);
  await finish(first,"FAILED");
  await finish(second,"ACCEPTED","SM-test");
  await db.exec("update fieldrush_private.ops_messages set sms_next_at=now()");
  const poll=await claim();
  assert.equal(poll.phone,null);
  assert.equal(poll.providerId,"SM-test");
  await finish(poll,"DELIVERED");
  assert.equal(await claim(),null);
  await scan(); await scan();
  assert.equal((await inbox(ref)).messages.length,2);
  assert.ok((await inbox(ref)).messages[0].description.includes("Asia/Bahrain"));
  await assert.rejects(action(replacement,"arrive",a),/your upcoming/);
  await action(ref,"arrive",a);
  assert.equal((await inbox(ref)).shifts[0].arrived,true);
  assert.equal(await claim(),null);
  const change=await assign(adjacent,ref,"Kit 1");
  assert.match(change.warning,/travel/);
  await assert.rejects(query("update open_queue_games set starts_at=starts_at-interval '1 minute' where id=$1",adjacent),/overlapping/);
  await query("update open_queue_games set status='CANCELLED' where id=$1",adjacent);
  assert.equal((await inbox(ref)).shifts.length,1);
  assert.match((await inbox(ref)).messages[0].title,/cancelled/);
  await action(ref,"disable");
  assert.equal(await claim(),null);
  await assign(b,replacement,"Kit 2");
  await query("update open_queue_games set status='LIVE' where id in ($1,$2)",a,extra);
  await scan();
  assert.equal((await monitor()).games.some(g=>g.id===stale),false,"Ignore abandoned historical game without reservation");
  assert.equal((await monitor()).games.find(g=>g.id===extra).issues.length,0,"No camera alert on game-only kickoff");
  const key="paired-"+a;
  await query("insert into broadcast_devices(device_key,display_name,last_seen_at,metadata) values($1,'Laptop',now(),'{\"recording\":true}')",key);
  await query(`insert into broadcast_device_credentials(device_key,owner_profile_id,match_kind,open_queue_game_id,token_hash,expires_at,pitch_key,reservation_active)
    values($1,$2,'SOLO',$3,repeat('a',64),now()+interval '1 hour','field:1',true)`,key,ref,a);
  await query(`insert into broadcast_upload_grants(device_key,owner_profile_id,match_kind,match_id,token_hash,starts_at,ends_at,expires_at)
    values($1,$2,'SOLO',$3,repeat('b',64),now(),now()+interval '1 hour',now()+interval '1 day')`,key,ref,a);
  await query("insert into open_queue_broadcasts(game_id,status,stream_started_at,device_key) values($1,'LIVE',now(),$2)",a,key);
  await assert.rejects(assign(b,null,null,await revision(b)),/Confirm the change/);
  await assign(b,null,null,await revision(b),"Shift cancelled");
  await assert.rejects(assign(a,null,null,await revision(a)),/replacement/);
  await assert.rejects(assign(a,replacement,"Kit 1",await revision(a)),/handover/);
  assert.equal((await assign(a,replacement,"Kit 1",await revision(a),"Shift change")).transferred,true);
  assert.equal(await value("select owner_profile_id from broadcast_device_credentials"),replacement);
  assert.equal(await value("select owner_profile_id from broadcast_upload_grants"),ref);
  assert.equal(await value("select status from open_queue_broadcasts where device_key is not null"),"LIVE");
  assert.equal((await inbox(ref)).shifts.length,0);
  await assert.rejects(query("select broadcast_match_context($1,'SOLO',$2)",ref,a),/not assigned/);
  await db.exec("update open_queue_broadcasts set stream_started_at=now()-interval '5 minutes' where status='LIVE'");
  await query("update broadcast_devices set obs_streaming=true");
  await query("update open_queue_broadcasts set status='STARTING' where game_id=$1",a);
  await scan();
  assert.equal(await value("select count(*)::int from fieldrush_private.ops_incidents where code='FEED' and notified_at is not null"),0);
  await db.exec("update fieldrush_private.ops_incidents set opened_at=now()-interval '61 seconds' where code='FEED'");
  await scan();
  assert.equal(await value("select count(*)::int from fieldrush_private.ops_incidents where code='FEED' and notified_at is not null"),1);
  await query("update open_queue_broadcasts set status='LIVE' where game_id=$1",a);
  await scan();
  await query("update broadcast_devices set last_seen_at=now()-interval '61 seconds'");
  await scan(); await scan();
  let incident=(await monitor()).games.find(g=>g.id===a).issues[0];
  assert.match(incident.title,/reporting/);
  await db.exec("update fieldrush_private.ops_incidents set notified_at=now()-interval '6 minutes' where urgent");
  await scan(); await scan();
  assert.equal((await inbox(admin)).messages.filter(m=>m.title.includes("Still needs")).length,1);
  await assert.rejects(action(ref,"ack",incident.id),/no longer active/);
  await action(replacement,"ack",incident.id);
  assert.equal((await monitor()).games.find(g=>g.id===a).issues[0].acknowledged,true);
  await db.exec(`update broadcast_devices set metadata='{"offlineRecording":true}'`);
  await scan();
  assert.deepEqual((await monitor()).games.find(g=>g.id===a).issues.map(i=>i.title),
    ["Review the interrupted recording"],"Declared offline capture suppresses outages while retaining review");
  await query(`insert into broadcast_recording_recoveries(device_key,match_kind,match_id,recording_started_at,file_name,file_size,original_replay,status)
    values($1,'SOLO',$2,now(),'local.mkv',1000,'{}','PENDING_REVIEW')`,key,a);
  assert.match((await inbox(admin)).messages[0].title,/review/);
  await db.exec("update broadcast_recording_recoveries set status='ATTACHED'");
  assert.match((await inbox(ref)).messages[0].title,/approved/);
  await query("insert into fixtures(id,status,venue,match_date,time_slot,away_clan_id) values($1,'SCHEDULED','Legacy',current_date+3,'18:00',gen_random_uuid())",extra);
  await query("select ops_assign($1,'CLAN',$2,$3,'C3',null,null,false)",admin,extra,ref);
  await query("update fixtures set status='CANCELLED' where id=$1",extra);
  assert.match((await inbox(ref)).messages[0].title,/cancelled/);
  await assign(b,ref,"Kit B");
  await query("delete from open_queue_games where id=$1",b);
  assert.match((await inbox(ref)).messages[0].title,/removed/);
  console.log("Staff assignments, handover, reminders, SMS leases, monitoring, escalation, reviews and permissions passed.");
} finally { await db.close(); }
