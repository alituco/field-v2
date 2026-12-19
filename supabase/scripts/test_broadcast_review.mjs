// Disposable database. No remote calls or provider credentials required.
import { createBroadcastFixture } from "./broadcast_recording_fixture.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
const require = createRequire(import.meta.url);
const { PGlite } = require(process.env.PGLITE_MODULE || "@electric-sql/pglite");
const db = new PGlite();
const hash = value => createHash("sha256").update(value).digest("hex");
const query = (sql,...args) => db.query(sql,args);
const value = async (sql,...args) => Object.values((await query(sql,...args)).rows[0])[0];
const migration = async file => db.exec(await readFile(new URL("../migrations/"+file,import.meta.url),"utf8"));
try {
  await createBroadcastFixture(db);
  await db.exec("create table replay_goal_scans(source_type text,match_id uuid,video_id text,status text,goal_positions jsonb,primary key(source_type,match_id,video_id))");
  await db.exec("create function fieldrush_private.is_credited_replay_goal(text,uuid,uuid) returns boolean language sql as 'select true'");
  await migration("20261217000100_broadcast_operations.sql");
  await migration("20261217000200_private_recording_review.sql");
  const ref=randomUUID(),admin=randomUUID();
  for(const id of [ref,admin]) {
    await query("insert into profiles values($1)",id);
    await query("insert into referee_profiles(profile_id,display_name,phone,role,is_active) values($1,'Staff','phone',$2,true)",id,id===ref?"referee":"admin");
  }
  for(const role of ["anon","authenticated"]) {
    assert.equal(await value("select has_table_privilege($1,'public.broadcast_upload_grants','SELECT')",role),false);
    assert.equal(await value("select has_function_privilege($1,'public.review_broadcast_recording(uuid,uuid,text,text,uuid,text,double precision,text,boolean,jsonb)','EXECUTE')",role),false);
  }
  assert.equal(await value("select to_regprocedure('public.attach_broadcast_recovery(text,uuid,timestamptz,double precision,text)')"),null);
  for(const kind of ["SOLO","CLAN"]) {
    const id=randomUUID(), live=hash(id), key="paired-"+id, upload=hash(live), uid=hash(upload).slice(0,32);
    const [game,broadcast,events,fk,time,assign]=kind==="SOLO"?
      ["open_queue_games","open_queue_broadcasts","open_queue_events","game_id","occurred_at","open_queue_referee_assignments"]:
      ["fixtures","fixture_broadcasts","fixture_events","fixture_id","created_at","fixture_referee_assignments"];
    await query("insert into "+game+"(id,status,venue) values($1,'LIVE','Pitch 1')",id);
    await query("insert into "+assign+"("+fk+",referee_id) values($1,$2)",id,ref);
    await query("insert into broadcast_devices(device_key,display_name) values($1,'Laptop')",key);
    await query("insert into broadcast_device_credentials(device_key,owner_profile_id,match_kind,"+fk.replace(/^game_id$/,"open_queue_game_id")+",token_hash,expires_at,pitch_key,created_at) values($1,$2,$3,$4,$5,now()+interval '1 day','pitch',now()-interval '8 hours')",key,ref,kind,id,live);
    if(kind==="SOLO") await query("update open_queue_games set starts_at=now()-interval '3 hours',ends_at=now()-interval '10 minutes' where id=$1",id);
    else await query("update fixtures set match_date=(now() at time zone 'UTC')::date,time_slot=to_char(now() at time zone 'UTC','HH24:MI') where id=$1",id);
    const auth=await value("select authorize_broadcast_upload($1,$2)",live,upload);
    assert.equal(auth.matchId,id);
    assert.deepEqual(await value("select authorize_broadcast_upload($1,$2)",live,upload),auth);
    await assert.rejects(query("select authorize_broadcast_upload($1,$2)",live,hash("different")),/already prepared/);
    await assert.rejects(query("select broadcast_device_session($1)",upload),/expired|disconnected/);
    await query("update broadcast_device_credentials set revoked_at=now(),expires_at=now() where device_key=$1",key);
    await query("delete from "+assign+" where "+fk+"=$1",id);
    await assert.rejects(query("select broadcast_upload_session($1)",live),/expired|disconnected/);
    assert.equal((await value("select broadcast_upload_session($1)",upload)).matchId,id);
    await query("update broadcast_upload_grants set expires_at=now()-interval '1 day' where device_key=$1",key);
    await assert.rejects(query("select broadcast_upload_session($1)",upload),/expired/);
    assert.equal((await value("select broadcast_upload_session($1,true)",upload)).matchId,id);
    await assert.rejects(query("select extend_broadcast_upload($1,$2)",ref,key),/Admin/);
    await query("select extend_broadcast_upload($1,$2)",admin,key);
    await query("update referee_profiles set is_active=false where profile_id=$1",ref);
    await assert.rejects(query("select broadcast_upload_session($1)",upload),/Staff/);
    await query("update referee_profiles set is_active=true where profile_id=$1",ref);
    const start=new Date(Date.now()-4*3600000),end=new Date(Date.now()-300000);
    const begin=()=>value("select begin_broadcast_recovery($1,$2,'backup.mp4',999999,$3,$4,'[]',250)",upload,start,end,hash("file"));
    await assert.rejects(query("select begin_broadcast_recovery($1,now()-interval '6 hours','backup.mp4',999999,now()-interval '5 hours',$2,'[]',250)",upload,hash("early")),/saved times/);
    const expired=await begin();
    await query("select store_broadcast_recovery_upload($1,$2,$3,'https://upload.videodelivery.net/expired')",upload,expired.id,hash(id+"old").slice(0,32));
    await query("update broadcast_recording_recoveries set expires_at=now()-interval '1 hour' where id=$1",expired.id);
    const first=await begin();
    assert.notEqual(first.id,expired.id);
    const store=async(attempt,video)=>{
      await query("select store_broadcast_recovery_upload($1,$2,$3,'https://upload.cloudflarestream.com/tus/private')",upload,attempt.id,video);
      assert.equal((await begin()).id,attempt.id);
      await query("update broadcast_recording_recoveries set status='PENDING_REVIEW',upload_url=null where id=$1",attempt.id);
    };
    const review=(action,attempt,video,preview=null,confirm=false,actor=admin,positions=null,duration=14100)=>
      value("select review_broadcast_recording($1,$2,$3,$4,$5,'Needs review',$6,$7,$8,$9)",actor,attempt.id,action,video,preview,duration,
        "https://customer-test.cloudflarestream.com/"+video+"/manifest/video.m3u8",confirm,positions);
    const old=hash("first"+id).slice(0,32);
    await store(first,old);
    assert.equal(await value("select needs_review from "+broadcast+" where "+fk+"=$1",id),true);
    assert.equal(await value("select video_url from "+game+" where id=$1",id),null);
    await assert.rejects(review("preview",first,old,null,false,ref),/Admin/);
    await assert.rejects(review("reserve",first,old),/fresh preview/);
    const list=await value("select list_broadcast_recordings($1,'queue',0,$2)",admin,id);
    assert.equal(list[0].uploadId,first.id);
    assert.equal(list[0].game.matchId,id);
    assert.equal(JSON.stringify(list).includes(old),false);
    assert.equal(JSON.stringify(list).includes(upload),false);
    await assert.rejects(query("select list_broadcast_recordings($1,'queue',0)",ref),/Admin/);
    const preview=await review("preview",first,old);
    await assert.rejects(review("reserve",first,old,preview.previewKey),/final score/);
    assert.equal((await review("request",first,old,preview.previewKey)).status,"REUPLOAD_REQUESTED");
    const next=await begin();
    assert.notEqual(next.id,first.id);
    await store(next,uid);
    await query("update "+game+" set status='FINAL' where id=$1",id);
    await query("insert into "+events+"("+fk+",event_type,"+time+") values($1,'MATCH_STARTED',now()-interval '3 hours'),($1,'MATCH_ENDED',now()-interval '15 minutes'),($1,'GOAL',now()-interval '2 hours')",id);
    await query("update "+broadcast+" set stream_stopped_at=now() where "+fk+"=$1",id);
    assert.equal(await value("select sync_broadcast_replay($1,$2,'partial','bad-url',now(),null)",kind,id),false);
    assert.equal(await value("select sync_broadcast_replay($1,$2,$3,'bad-url',now(),null)",kind,id,uid),false);
    const short=await review("preview",next,uid,null,false,admin,null,5000);
    await assert.rejects(review("reserve",next,uid,short.previewKey,false,admin,null,5000),/complete match/);
    let ready=await review("preview",next,uid);
    await assert.rejects(review("reserve",next,uid,short.previewKey),/fresh preview/);
    await assert.rejects(review("reserve",next,old,ready.previewKey),/unavailable/);
    await query("update "+game+" set video_url='original' where id=$1",id);
    await assert.rejects(review("reserve",next,uid,ready.previewKey,true),/replay changed/);
    ready=await review("preview",next,uid);
    await assert.rejects(review("reserve",next,uid,ready.previewKey),/Confirm replacement/);
    assert.equal((await review("reserve",next,uid,ready.previewKey,true)).reserved,true);
    assert.equal(await value("select video_url from "+game+" where id=$1",id),"original");
    await assert.rejects(query("update "+game+" set video_url='stale' where id=$1",id),/reserved/);
    assert.equal((await review("reserve",next,uid,ready.previewKey,true)).reserved,true);
    assert.equal((await review("finalize",next,uid,ready.previewKey,true)).attached,true);
    assert.equal((await review("finalize",next,uid,ready.previewKey,true)).attached,true);
    assert.equal(await value("select needs_review from "+broadcast+" where "+fk+"=$1",id),false);
    assert.match(await value("select video_url from "+game+" where id=$1",id),new RegExp(uid));
    assert.equal(await value("select sync_broadcast_replay($1,$2,'late','bad-url',now(),null)",kind,id),false);
    assert.deepEqual(await value("select goal_positions from replay_goal_scans where video_id=$1",uid),{});
    await assert.rejects(review("align",next,uid,ready.previewKey,false,admin,{[randomUUID()]:2}),/valid position/);
    const positions={[ready.goals[0].id]:6360};
    await review("align",next,uid,ready.previewKey,false,admin,positions);
    assert.deepEqual(await value("select goal_positions from replay_goal_scans where video_id=$1",uid),positions);
    console.log(kind+" private recording review and independent upload checks passed.");
  }
} finally { await db.close(); }
