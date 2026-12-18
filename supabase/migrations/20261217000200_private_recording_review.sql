-- A laptop's upload capability survives disconnect, expiry and handover. It
-- authorizes neither live control nor publication and is never sent to players.
create table public.broadcast_upload_grants (
  device_key text primary key references public.broadcast_device_credentials(device_key) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  owner_profile_id uuid not null references public.referee_profiles(profile_id),
  match_kind text not null check (match_kind in ('SOLO','CLAN')),
  match_id uuid not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  expires_at timestamptz not null,
  extended_by uuid, extended_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.broadcast_upload_grants enable row level security;
revoke all on public.broadcast_upload_grants from public,anon,authenticated;
grant select on public.broadcast_upload_grants to service_role;

alter table public.broadcast_recording_recoveries
  drop constraint broadcast_recording_recoveries_status_check,
  add constraint broadcast_recording_recoveries_status_check check (status in
    ('PREPARING','UPLOADING','PENDING_REVIEW','REJECTED','REUPLOAD_REQUESTED','ATTACHING','ATTACHED','FAILED')),
  add column recording_stopped_at timestamptz,
  add column fingerprint text check (fingerprint ~ '^[a-f0-9]{64}$'),
  add column connection_gaps jsonb not null default '[]'::jsonb,
  add column clock_uncertainty_ms integer,
  add column reviewed_by uuid,
  add column reviewed_at timestamptz,
  add column review_reason text,
  add column previewed_by uuid,
  add column previewed_at timestamptz,
  add column preview_id uuid,
  add column preview_video_id text;
create index broadcast_reviews_by_status on public.broadcast_recording_recoveries(status,created_at desc);
-- Require a fresh review even when an older build stopped mid-attachment.
update public.broadcast_recording_recoveries set status='PENDING_REVIEW',upload_url=null
  where status='ATTACHING';

-- Remove the original referee-authorized publication path, including direct RPCs.
drop function public.attach_broadcast_recovery(text,uuid,timestamptz,double precision,text);
drop function public.reserve_broadcast_recovery_attachment(text,uuid,timestamptz,double precision,text);
drop function public.begin_broadcast_recovery(text,timestamptz,text,bigint);
drop function public.store_broadcast_recovery_upload(text,uuid,text,text);
drop function public.broadcast_recovery_context(text);

create function public.authorize_broadcast_upload(credential_hash text,upload_hash text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  context jsonb;
  permission public.broadcast_upload_grants%rowtype;
  start_time timestamptz;
  end_time timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-broadcast-pairing',0));
  context:=public.broadcast_device_session(credential_hash);
  if upload_hash is null or upload_hash !~ '^[a-f0-9]{64}$' or
    exists(select 1 from public.broadcast_device_credentials where token_hash=upload_hash) then
    raise exception 'Use a separate recording credential.';
  end if;
  if context->>'matchStatus'='CANCELLED' then raise exception 'This match is cancelled.'; end if;
  start_time:=(context->>'startsAt')::timestamptz;
  end_time:=(context->>'endsAt')::timestamptz;
  if context->>'matchKind'='SOLO' then
    select starts_at,ends_at into start_time,end_time from public.open_queue_games where id=(context->>'matchId')::uuid;
  end if;
  start_time:=coalesce(start_time,now());
  end_time:=coalesce(end_time,start_time+interval '2 hours');
  insert into public.broadcast_upload_grants(device_key,token_hash,owner_profile_id,match_kind,match_id,starts_at,ends_at,expires_at)
    values(context->>'deviceKey',upload_hash,(context->>'ownerId')::uuid,context->>'matchKind',
      (context->>'matchId')::uuid,start_time,end_time,end_time+interval '7 days')
    on conflict(device_key) do nothing;
  select * into permission from public.broadcast_upload_grants where device_key=context->>'deviceKey';
  if permission.token_hash is distinct from upload_hash then
    raise exception 'This laptop has already prepared a recording credential for this match.';
  end if;
  return jsonb_build_object('deviceKey',permission.device_key,'matchKind',permission.match_kind,'matchId',permission.match_id,
    'startsAt',permission.starts_at,'endsAt',permission.ends_at,'expiresAt',permission.expires_at);
end;
$$;

-- Keep status reads available after the upload deadline. Expired upload
-- capabilities cannot prepare or resume uploads until an admin extends them.
create function public.broadcast_upload_session(credential_hash text,inspect_only boolean default false)
returns jsonb language plpgsql security definer set search_path='' as $$
declare permission public.broadcast_upload_grants%rowtype;
begin
  select * into permission from public.broadcast_upload_grants where token_hash=credential_hash;
  if permission.device_key is null then
    -- 0.3.0 uses the live device credential. Never accept a disconnected
    -- live credential as an upload capability.
    return public.broadcast_device_session(credential_hash)||jsonb_build_object('legacy',true);
  end if;
  if permission.expires_at<=now() and (inspect_only is not true or permission.expires_at<now()-interval '90 days') then
    raise exception 'Upload access expired. Ask an admin to extend it in Recordings.' using errcode='42501';
  end if;
  if not exists(select 1 from public.referee_profiles where profile_id=permission.owner_profile_id
    and is_active and fieldrush_private.staff_identity_is_active(profile_id)) then
    raise exception 'Staff access is unavailable.' using errcode='42501';
  end if;
  return jsonb_build_object('deviceKey',permission.device_key,'matchKind',permission.match_kind,'matchId',permission.match_id,
    'ownerId',permission.owner_profile_id,'expiresAt',permission.expires_at,'legacy',false,
    'startsAt',permission.starts_at,'endsAt',permission.ends_at);
end;
$$;

create function public.begin_broadcast_recovery(credential_hash text,recorded_started_at timestamptz,input_file_name text,
    input_size bigint,recorded_stopped_at timestamptz,input_fingerprint text,gaps jsonb,uncertainty_ms integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare context jsonb; attempt public.broadcast_recording_recoveries%rowtype; paired_at timestamptz;
  game_id_to_use uuid; kind text; game_status text;
begin
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-broadcast-pairing',0));
  context:=public.broadcast_upload_session(credential_hash);
  kind:=context->>'matchKind';
  game_id_to_use:=(context->>'matchId')::uuid;
  select created_at into paired_at from public.broadcast_device_credentials where device_key=context->>'deviceKey';
  if recorded_started_at is null or recorded_started_at>now()+interval '2 minutes' or recorded_started_at<paired_at-interval '2 minutes'
    or (context->>'legacy'='false' and (recorded_stopped_at is null or input_fingerprint is null
      or recorded_started_at<(context->>'startsAt')::timestamptz-interval '2 hours'
      or recorded_started_at>(context->>'endsAt')::timestamptz+interval '2 hours'))
    or (recorded_stopped_at is not null and (recorded_stopped_at<=recorded_started_at or recorded_stopped_at>now()+interval '2 minutes'
      or recorded_stopped_at>recorded_started_at+interval '6 hours'))
    or jsonb_typeof(gaps) is distinct from 'array' or jsonb_array_length(gaps)>500 or uncertainty_ms<0 then
    raise exception 'Choose the original recording with its saved times and fingerprint for this pairing.';
  end if;
  if input_file_name is null or char_length(input_file_name) not between 1 and 180 or input_file_name ~ '[[:cntrl:]]'
    or strpos(input_file_name,'/')>0 or strpos(input_file_name,chr(92))>0 or lower(input_file_name) !~ '\.(mkv|mp4|mov)$'
    or input_size is null or input_size not between 1 and 21474836480 then raise exception 'Choose a recording of at most 20 GiB.'; end if;
  -- Offline files can arrive before the referee confirms the final score.
  -- They never reserve a pitch or change an existing replay.
  if kind='SOLO' then
    select status into game_status from public.open_queue_games where id=game_id_to_use;
    insert into public.open_queue_broadcasts(game_id,needs_review) values(game_id_to_use,true) on conflict(game_id) do update set needs_review=true
      where open_queue_broadcasts.status<>'REPLAY_READY' and open_queue_broadcasts.recovery_upload_id is null;
  else
    select status into game_status from public.fixtures where id=game_id_to_use;
    insert into public.fixture_broadcasts(fixture_id,needs_review) values(game_id_to_use,true) on conflict(fixture_id) do update set needs_review=true
      where fixture_broadcasts.status<>'REPLAY_READY' and fixture_broadcasts.recovery_upload_id is null;
  end if;
  if game_status is null or game_status='CANCELLED' then raise exception 'The game is unavailable.'; end if;

  select * into attempt from public.broadcast_recording_recoveries where device_key=context->>'deviceKey'
    and recording_started_at=recorded_started_at and file_name=input_file_name and file_size=input_size
    and fingerprint is not distinct from input_fingerprint and recording_stopped_at is not distinct from recorded_stopped_at
    and status in ('PREPARING','UPLOADING','PENDING_REVIEW','ATTACHING','ATTACHED','REJECTED')
    order by created_at desc limit 1 for update;
  if attempt.id is not null then
    if (attempt.status='PREPARING' and attempt.created_at<now()-interval '2 minutes')
      or (attempt.status='UPLOADING' and attempt.expires_at<=now()) then
      update public.broadcast_recording_recoveries set status='FAILED',upload_url=null where id=attempt.id;
    elsif attempt.status='PREPARING' then raise exception 'This upload is being prepared. Try again in a moment.';
    else return to_jsonb(attempt); end if;
  end if;
  if (select count(*) from public.broadcast_recording_recoveries
      where device_key=context->>'deviceKey' and created_at>now()-interval '24 hours')>=8 then
    raise exception 'Too many recording attempts. Ask an organizer for help.';
  end if;
  insert into public.broadcast_recording_recoveries(device_key,match_kind,match_id,recording_started_at,recording_stopped_at,
      file_name,file_size,original_replay,fingerprint,connection_gaps,clock_uncertainty_ms)
    values(context->>'deviceKey',kind,game_id_to_use,recorded_started_at,recorded_stopped_at,
      input_file_name,input_size,'{}',input_fingerprint,gaps,uncertainty_ms) returning * into attempt;
  return to_jsonb(attempt);
end;
$$;

create function public.store_broadcast_recovery_upload(credential_hash text,recovery_id uuid,video_id text,upload_destination text)
returns void language plpgsql security definer set search_path='' as $$
declare context jsonb;
begin
  context:=public.broadcast_upload_session(credential_hash);
  if video_id is null or upload_destination is null or video_id !~ '^[a-f0-9]{32}$' or upload_destination !~ '^https://upload\.(videodelivery\.net|cloudflarestream\.com)/' then raise exception 'Invalid recording upload destination.'; end if;
  update public.broadcast_recording_recoveries set provider_video_id=video_id,upload_url=upload_destination,status='UPLOADING'
    where id=recovery_id and device_key=context->>'deviceKey' and status='PREPARING' and expires_at>now();
  if not found then raise exception 'This recovery upload is no longer available.'; end if;
end;
$$;

create function public.extend_broadcast_upload(actor_id uuid,target_device text)
returns timestamptz language plpgsql security definer set search_path='' as $$
declare expiry timestamptz;
begin
  if not exists(select 1 from public.referee_profiles where profile_id=actor_id and role='admin'
    and is_active and fieldrush_private.staff_identity_is_active(profile_id)) then
    raise exception 'Admin referee access required.' using errcode='42501';
  end if;
  update public.broadcast_upload_grants set expires_at=now()+interval '7 days', extended_at=now(), extended_by=actor_id
    where device_key=target_device and expires_at<now()+interval '24 hours'
    returning expires_at into expiry;
  if expiry is null then raise exception 'This upload does not need an extension.'; end if;
  return expiry;
end;
$$;

-- Bind each review to a short-lived preview of this exact file and a locked
-- snapshot of the replay it will replace. A changed source needs a fresh review.
create function public.review_broadcast_recording(actor_id uuid,recovery_id uuid,decision text,video_id text,
  preview_key uuid default null,reason text default null,provider_duration double precision default null,
  replay_url text default null,confirm_replace boolean default false,positions jsonb default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  attempt public.broadcast_recording_recoveries%rowtype;
  snapshot jsonb;
  current_video text;
  game_status text;
  broadcast_status text;
  kickoff timestamptz;
  final_whistle timestamptz;
  recording_end timestamptz;
  goals jsonb;
  current_positions jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-broadcast-pairing',0));
  if not exists(select 1 from public.referee_profiles where profile_id=actor_id and role='admin'
    and is_active and fieldrush_private.staff_identity_is_active(profile_id)) then
    raise exception 'Admin referee access required.' using errcode='42501';
  end if;
  select * into attempt from public.broadcast_recording_recoveries where id=recovery_id for update;
  if attempt.id is null or video_id is null or attempt.provider_video_id is distinct from video_id
    or attempt.status not in ('PENDING_REVIEW','ATTACHING','ATTACHED') then
    raise exception 'This recording is unavailable for review.';
  end if;
  if decision in ('reserve','finalize') and attempt.status='ATTACHED' then
    return jsonb_build_object('attached',true,'uploadId',attempt.id);
  end if;

  if attempt.match_kind='SOLO' then
    select to_jsonb(b) into snapshot from public.open_queue_broadcasts b where game_id=attempt.match_id for update;
    select video_url,status into current_video,game_status from public.open_queue_games where id=attempt.match_id for update;
    select min(occurred_at) filter(where event_type='MATCH_STARTED'),max(occurred_at) filter(where event_type='MATCH_ENDED'),
      jsonb_agg(jsonb_build_object('id',id,'minute',minute,'second',second) order by occurred_at) filter(where event_type='GOAL'
        and fieldrush_private.is_credited_replay_goal(attempt.match_kind,attempt.match_id,id))
      into kickoff,final_whistle,goals from public.open_queue_events where game_id=attempt.match_id;
  else
    select to_jsonb(b) into snapshot from public.fixture_broadcasts b where fixture_id=attempt.match_id for update;
    select video_url,status into current_video,game_status from public.fixtures where id=attempt.match_id for update;
    select min(created_at) filter(where event_type='MATCH_STARTED'),max(created_at) filter(where event_type='MATCH_ENDED'),
      jsonb_agg(jsonb_build_object('id',id,'minute',minute,'second',second) order by created_at) filter(where event_type='GOAL'
        and fieldrush_private.is_credited_replay_goal(attempt.match_kind,attempt.match_id,id))
      into kickoff,final_whistle,goals from public.fixture_events where fixture_id=attempt.match_id;
  end if;
  if snapshot is null or game_status is null then raise exception 'This game is unavailable.'; end if;
  broadcast_status:=snapshot->>'status';
  snapshot:=jsonb_build_object('activeVideoId',snapshot->>'active_video_id','replayUrl',snapshot->>'replay_hls_url',
    'liveInputId',snapshot->>'live_input_id','recoveryUploadId',snapshot->>'recovery_upload_id','gameVideoUrl',current_video,
    'needsReview',snapshot->'needs_review','streamRequestedAt',snapshot->>'stream_requested_at',
    'streamStartedAt',snapshot->>'stream_started_at','streamStoppedAt',snapshot->>'stream_stopped_at');
  if decision='preview' then
    if provider_duration is null or not (provider_duration>0 and provider_duration<=21600) then
      raise exception 'Wait for the recording to finish processing.';
    end if;
    if attempt.status='ATTACHING' and (snapshot is distinct from attempt.original_replay
        or attempt.verified_duration is distinct from provider_duration) then
      raise exception 'The reserved recording changed. Check the match before continuing.';
    end if;
    update public.broadcast_recording_recoveries set preview_id=gen_random_uuid(),previewed_by=actor_id,
      previewed_at=now(),preview_video_id=video_id, verified_duration=provider_duration,
      original_replay=case when status='PENDING_REVIEW' then snapshot else original_replay end
      where id=attempt.id returning * into attempt;
    select scan.goal_positions into current_positions from public.replay_goal_scans scan
      where scan.match_id=attempt.match_id and scan.source_type=attempt.match_kind and scan.video_id=attempt.provider_video_id;
    return jsonb_build_object('previewKey',attempt.preview_id,'uploadId',attempt.id,'gameStatus',game_status,
      'kickoff',kickoff,'finalWhistle',final_whistle,'duration',provider_duration,'status',attempt.status,
      'existingReplay',coalesce(current_video,snapshot->>'replayUrl'),'goals',coalesce(goals,'[]'::jsonb),
      'positions',coalesce(current_positions,'{}'::jsonb),'needsReview',snapshot->'needsReview',
      'isCurrent',coalesce(snapshot->>'recoveryUploadId'=attempt.id::text,false));
  end if;
  if preview_key is null or attempt.preview_id is distinct from preview_key or attempt.previewed_by is distinct from actor_id
    or attempt.previewed_at<now()-interval '1 hour' or attempt.preview_video_id is distinct from video_id then
    raise exception 'Open a fresh preview of this recording first.';
  end if;

  if decision in ('reject','request') and attempt.status='PENDING_REVIEW' then
    if reason is null or char_length(trim(reason)) not between 1 and 500 then raise exception 'Provide a reason for the referee.'; end if;
    update public.broadcast_recording_recoveries set status=case when decision='reject' then 'REJECTED' else 'REUPLOAD_REQUESTED' end,
      reviewed_by=actor_id,reviewed_at=now(),review_reason=trim(reason),upload_url=null where id=attempt.id returning * into attempt;
    return jsonb_build_object('status',attempt.status,'uploadId',attempt.id);
  end if;

  if decision='align' and attempt.status='ATTACHED' then
    if snapshot->>'recoveryUploadId' is distinct from attempt.id::text or snapshot->>'activeVideoId' is distinct from video_id then
      raise exception 'This upload is no longer the current replay.';
    end if;
    if jsonb_typeof(positions) is distinct from 'object' or exists(
      select 1 from jsonb_each(positions) pos where jsonb_typeof(pos.value)<>'number'
        or not (pos.value::text::numeric>=0 and pos.value::text::numeric<attempt.verified_duration)
        or not exists(select 1 from jsonb_array_elements(goals) g where g->>'id'=pos.key)) then
      raise exception 'Use a valid position within this replay for each goal.';
    end if;
    insert into public.replay_goal_scans(source_type,match_id,video_id,status,goal_positions)
      values(attempt.match_kind,attempt.match_id,attempt.provider_video_id,'scanned',positions)
      on conflict on constraint replay_goal_scans_pkey do update set status='scanned',goal_positions=excluded.goal_positions;
    return jsonb_build_object('status','ATTACHED','uploadId',attempt.id,'positions',positions);
  end if;

  if decision is null or decision not in ('reserve','finalize') or (decision='finalize' and attempt.status<>'ATTACHING') then
    raise exception 'Choose an available review action.';
  end if;
  if game_status<>'FINAL' then raise exception 'Confirm the final score before publishing this recording.'; end if;
  if broadcast_status in ('STARTING','LIVE','STOPPING') then raise exception 'Wait for the broadcast to stop.'; end if;
  if snapshot is distinct from attempt.original_replay then raise exception 'The replay changed. Preview the recording again.'; end if;
  if coalesce(current_video,snapshot->>'replayUrl') is not null and confirm_replace is not true then
    raise exception 'Confirm replacement of the current replay first.';
  end if;
  if provider_duration is null or provider_duration is distinct from attempt.verified_duration
    or replay_url is null or replay_url !~ ('^https://customer-[a-z0-9-]+\.cloudflarestream\.com/'||video_id||'/manifest/video\.m3u8$')
    or (attempt.status='ATTACHING' and attempt.publication_replay_url is distinct from replay_url) then
    raise exception 'The reviewed recording changed. Preview it again.';
  end if;
  if kickoff is null or final_whistle is null or final_whistle<kickoff then
    raise exception 'Match start and finish times are required to align this recording.';
  end if;
  recording_end:=attempt.recording_started_at+make_interval(secs=>provider_duration);
  if attempt.recording_started_at>kickoff or recording_end<final_whistle or attempt.recording_stopped_at<final_whistle then
    raise exception 'This file does not cover the complete match. Request a complete recording.';
  end if;
  if exists(select 1 from public.broadcast_recording_recoveries
    where match_kind=attempt.match_kind and match_id=attempt.match_id and status='ATTACHING' and id<>attempt.id) then
    raise exception 'Finish the reserved replay replacement first.';
  end if;
  if decision='reserve' then
    update public.broadcast_recording_recoveries set status='ATTACHING',attachment_started_at=coalesce(attachment_started_at,now()),
      reviewed_by=coalesce(reviewed_by,actor_id),reviewed_at=coalesce(reviewed_at,now()),publication_replay_url=replay_url
      where id=attempt.id;
    return jsonb_build_object('reserved',true,'uploadId',attempt.id);
  end if;

  -- Supply an explicit empty goal map even if the scanner is disabled. A
  -- pending scan created by the normal publication trigger takes precedence.
  if attempt.match_kind='SOLO' then
    update public.open_queue_broadcasts set status='REPLAY_READY',active_video_id=attempt.provider_video_id,
      replay_hls_url=replay_url,stream_started_at=attempt.recording_started_at,stream_stopped_at=recording_end,
      recording_ready_at=now(),error_message=null,recovery_upload_id=attempt.id,needs_review=false where game_id=attempt.match_id;
    update public.open_queue_games set video_url=replay_url where id=attempt.match_id;
  else
    update public.fixture_broadcasts set status='REPLAY_READY',active_video_id=attempt.provider_video_id,
      replay_hls_url=replay_url,stream_started_at=attempt.recording_started_at,stream_stopped_at=recording_end,
      recording_ready_at=now(),error_message=null,recovery_upload_id=attempt.id,needs_review=false where fixture_id=attempt.match_id;
    update public.fixtures set video_url=replay_url where id=attempt.match_id;
  end if;
  insert into public.replay_goal_scans(source_type,match_id,video_id,status,goal_positions)
    values(attempt.match_kind,attempt.match_id,attempt.provider_video_id,'unmatched','{}') on conflict do nothing;
  update public.broadcast_recording_recoveries set status='ATTACHED',attached_at=now(),upload_url=null where id=attempt.id;
  return jsonb_build_object('attached',true,'uploadId',attempt.id);
end;
$$;

-- Cloudflare may finalize a recording segment during a temporary disconnect.
-- A ready segment is not an acknowledgement that the laptop stopped streaming.
create or replace function public.sync_broadcast_replay(kind text,target_id uuid,video_id text,replay_url text,ready_at timestamptz,expected_requested_at timestamptz,recording_started_at timestamptz default null,expected_input_id text default null)
returns boolean language plpgsql security definer set search_path='' as $$
declare broadcast jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-broadcast-pairing',0));
  if kind='SOLO' then select to_jsonb(b) into broadcast from public.open_queue_broadcasts b where game_id=target_id for update;
  elsif kind='CLAN' then select to_jsonb(b) into broadcast from public.fixture_broadcasts b where fixture_id=target_id for update;
  else raise exception 'Invalid match kind.'; end if;
  if broadcast is null or broadcast->>'stream_stopped_at' is null
    or (broadcast->>'needs_review')::boolean is true or (broadcast->>'checking_segments')::boolean is true
    or exists(select 1 from public.broadcast_device_credentials where device_key=broadcast->>'device_key' and offline_started_at is not null)
    or broadcast->>'recovery_upload_id' is not null
    or exists(select 1 from public.broadcast_recording_recoveries r where r.provider_video_id=sync_broadcast_replay.video_id)
    or exists(select 1 from public.broadcast_recording_recoveries where match_kind=kind and match_id=target_id and status='ATTACHING')
    or (broadcast->>'stream_requested_at')::timestamptz is distinct from expected_requested_at
    or (broadcast->>'active_video_id' is not null and broadcast->>'active_video_id'<>video_id)
    or (recording_started_at is not null and recording_started_at<expected_requested_at-interval '1 minute')
    or (expected_input_id is not null and broadcast->>'live_input_id' is distinct from expected_input_id) then return false; end if;
  if kind='SOLO' then
    update public.open_queue_broadcasts set status='REPLAY_READY',active_video_id=video_id,replay_hls_url=replay_url,recording_ready_at=ready_at,stream_started_at=coalesce(recording_started_at,stream_started_at),error_message=null where game_id=target_id;
    update public.open_queue_games set video_url=replay_url where id=target_id;
  else
    update public.fixture_broadcasts set status='REPLAY_READY',active_video_id=video_id,replay_hls_url=replay_url,recording_ready_at=ready_at,stream_started_at=coalesce(recording_started_at,stream_started_at),error_message=null where fixture_id=target_id;
    update public.fixtures set video_url=replay_url where id=target_id;
  end if;
  return true;
end;
$$;

revoke all on function public.authorize_broadcast_upload(text,text),public.broadcast_upload_session(text,boolean),
  public.begin_broadcast_recovery(text,timestamptz,text,bigint,timestamptz,text,jsonb,integer),
  public.store_broadcast_recovery_upload(text,uuid,text,text),public.extend_broadcast_upload(uuid,text),
  public.review_broadcast_recording(uuid,uuid,text,text,uuid,text,double precision,text,boolean,jsonb),
  public.sync_broadcast_replay(text,uuid,text,text,timestamptz,timestamptz,timestamptz,text) from public,anon,authenticated;
grant execute on function public.authorize_broadcast_upload(text,text),public.broadcast_upload_session(text,boolean),
  public.begin_broadcast_recovery(text,timestamptz,text,bigint,timestamptz,text,jsonb,integer),
  public.store_broadcast_recovery_upload(text,uuid,text,text),public.extend_broadcast_upload(uuid,text),
  public.review_broadcast_recording(uuid,uuid,text,text,uuid,text,double precision,text,boolean,jsonb),
  public.sync_broadcast_replay(text,uuid,text,text,timestamptz,timestamptz,timestamptz,text) to service_role;

-- Return only display fields. Upload destinations, hashes and private provider
-- identifiers stay out of the browser, including the admin list.
create function public.list_broadcast_recordings(actor_id uuid,queue_name text,offset_rows integer,
    target_match uuid default null,target_upload uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  if not exists(select 1 from public.referee_profiles where profile_id=actor_id and role='admin'
    and is_active and fieldrush_private.staff_identity_is_active(profile_id)) then
    raise exception 'Admin referee access required.' using errcode='42501';
  end if;
  if queue_name not in ('queue','history','access') then raise exception 'Unknown recording queue.'; end if;
  with items as (
    select r.device_key,r.match_kind,r.match_id,r.created_at,r.status,
      jsonb_build_object('uploadId',r.id,'status',r.status,'start',r.recording_started_at,'end',r.recording_stopped_at,
        'name',r.file_name,'size',r.file_size,'fingerprint',r.fingerprint,'gaps',r.connection_gaps,
        'clockUncertaintyMs',r.clock_uncertainty_ms,'reason',r.review_reason,'reviewedAt',r.reviewed_at,
        'reviewer',(select display_name from public.referee_profiles where profile_id=r.reviewed_by)) as detail
    from public.broadcast_recording_recoveries r
    where (target_match is null or r.match_id=target_match) and queue_name<>'access' and
      (case when target_upload is not null then r.id=target_upload
       when queue_name='queue' then r.status in ('PENDING_REVIEW','ATTACHING')
       else r.status not in ('PENDING_REVIEW','ATTACHING') end)
    union all
    select u.device_key,u.match_kind,u.match_id,u.expires_at,'ACCESS',
      jsonb_build_object('status','ACCESS','deviceKey',u.device_key,'expiresAt',u.expires_at,'start',u.starts_at,'end',u.ends_at)
    from public.broadcast_upload_grants u where queue_name='access'
      and u.expires_at<now()+interval '24 hours' and (target_match is null or u.match_id=target_match)
  ), paged as (
    select i.* from items i where
      (i.match_kind='SOLO' and exists(select 1 from public.open_queue_games g where g.id=i.match_id))
      or (i.match_kind='CLAN' and exists(select 1 from public.fixtures f where f.id=i.match_id))
    order by i.created_at desc,i.device_key limit 21 offset greatest(offset_rows,0)
  )
  select jsonb_agg(i.detail||jsonb_build_object(
      'game',public.broadcast_match_context(actor_id,i.match_kind,i.match_id,true),
      'referee',p.display_name,'laptop',d.display_name,
      'history',coalesce((select jsonb_agg(jsonb_build_object('start',h.started_at,'end',h.stopped_at,'reason',h.reason)
        order by h.stopped_at) from public.broadcast_attempt_history h
        where h.match_id=i.match_id and h.match_kind=i.match_kind),'[]'::jsonb))
    order by i.created_at desc,i.device_key)
    into result from paged i left join public.broadcast_device_credentials c on c.device_key=i.device_key
    left join public.broadcast_upload_grants u on u.device_key=i.device_key
    left join public.referee_profiles p on p.profile_id=coalesce(u.owner_profile_id,c.owner_profile_id)
    left join public.broadcast_devices d on d.device_key=i.device_key;
  return coalesce(result,'[]'::jsonb);
end;
$$;
revoke all on function public.list_broadcast_recordings(uuid,text,integer,uuid,uuid) from public,anon,authenticated;
grant execute on function public.list_broadcast_recordings(uuid,text,integer,uuid,uuid) to service_role;
notify pgrst,'reload schema';
