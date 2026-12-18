-- Broadcast controls stay independent of the match clock. A saved field represents one pitch.
alter table public.open_queue_broadcasts
  add column attempt_id uuid not null default gen_random_uuid(),
  add column checking_segments boolean not null default false,
  add column needs_review boolean not null default false;
alter table public.fixture_broadcasts
  add column attempt_id uuid not null default gen_random_uuid(),
  add column checking_segments boolean not null default false,
  add column needs_review boolean not null default false;
alter table public.broadcast_device_credentials add column replacement_pending boolean not null default false,
  add column offline_started_at timestamptz,
  add column activating_until timestamptz;

create table public.broadcast_attempt_history (
  attempt_id uuid primary key,
  match_kind text not null check (match_kind in ('SOLO','CLAN')),
  match_id uuid not null,
  device_key text not null,
  operator_id uuid not null,
  changed_by uuid not null,
  pitch_key text not null,
  live_input_id text,
  active_video_id text,
  started_at timestamptz,
  stopped_at timestamptz not null default now(),
  reason text not null
);
create index broadcast_previous_match on public.broadcast_attempt_history(match_kind,match_id,stopped_at);
alter table public.broadcast_attempt_history enable row level security;
revoke all on public.broadcast_attempt_history from public,anon,authenticated;
grant select,insert on public.broadcast_attempt_history to service_role;

-- Use the existing staff authorization and game status checks on every request.
do $migration$
declare d text; anchor text;
begin
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-broadcast-pairing',0));
  d:=pg_get_functiondef('public.broadcast_match_context(uuid,text,uuid,boolean)'::regprocedure);
  anchor:=$a$'pitchKey','venue:'||lower(regexp_replace(trim(game->>'venue'),'\s+',' ','g'))$a$;
  if position(anchor in d)=0 then raise exception 'Unexpected pitch context'; end if;
  execute replace(d,anchor,$b$
    'pitchKey',coalesce('field:'||(game->>'field_id'),'venue:'||lower(regexp_replace(trim(game->>'venue'),'\s+',' ','g'))),
    'pitch',coalesce((select name from public.fields where id=(game->>'field_id')::uuid),game->>'venue'),
    'city',coalesce((select display_name from public.fieldrush_cities where id=game->>'market_city_id'),
      game->>'location_city',case when kind='CLAN' then 'Bahrain' else 'Unmapped' end),
    'timezone',coalesce(game->>'timezone','Asia/Bahrain'),
    'startsAt',case when kind='SOLO' then (game->>'starts_at')::timestamptz
      else public.fixture_start_at((game->>'match_date')::date,game->>'time_slot') end,
    'endsAt',case when kind='SOLO' then (game->>'ends_at')::timestamptz
      else public.fixture_end_at((game->>'match_date')::date,game->>'time_slot') end$b$);

  update public.broadcast_device_credentials c set pitch_key='field:'||g.field_id::text
    from public.open_queue_games g where c.open_queue_game_id=g.id and g.field_id is not null
      and (c.revoked_at is null or c.reservation_active or c.test_input_id is not null);

  -- Block even a previously issued code while cleanup of an earlier device is unresolved.
  d:=pg_get_functiondef('public.create_broadcast_pairing(uuid,text,uuid,text)'::regprocedure);
  anchor:='where revoked_at is null and match_kind=kind';
  if position(anchor in d)=0 then raise exception 'Unexpected pairing guard'; end if;
  execute replace(d,anchor,'where (revoked_at is null or reservation_active or replacement_pending) and match_kind=kind');
  d:=pg_get_functiondef('public.redeem_broadcast_pairing(text,text,text)'::regprocedure);
  anchor:='where revoked_at is null';
  if position(anchor in d)=0 then raise exception 'Unexpected redemption guard'; end if;
  execute replace(d,anchor,'where (revoked_at is null or reservation_active or replacement_pending)');
  d:=pg_get_functiondef('public.begin_broadcast_device_revocation(uuid,text)'::regprocedure);
  anchor:='update public.broadcast_device_credentials set revoked_at=';
  if position(anchor in d)=0 then raise exception 'Unexpected cleanup guard'; end if;
  execute replace(d,anchor,$b$
    if device.replacement_pending or (
      (device.match_kind='SOLO' and exists(select 1 from public.open_queue_games where id=device.open_queue_game_id and status not in ('FINAL','CANCELLED'))
        and exists(select 1 from public.open_queue_broadcasts where device_key=target_device_key and status in ('LIVE','STARTING','ERROR')))
      or (device.match_kind='CLAN' and exists(select 1 from public.fixtures where id=device.fixture_id and status not in ('FINAL','CANCELLED'))
        and exists(select 1 from public.fixture_broadcasts where device_key=target_device_key and status in ('LIVE','STARTING','ERROR')))
    ) then
      return public.replace_broadcast_laptop(actor_id,device.match_kind,coalesce(device.fixture_id,device.open_queue_game_id),target_device_key)
        ||jsonb_build_object('replacing',true,'matchKind',device.match_kind,'matchId',coalesce(device.fixture_id,device.open_queue_game_id));
    end if;
    if device.activating_until>now() then raise exception 'Stream activation is finishing. Retry in 35 seconds.'; end if;
    update public.broadcast_device_credentials set revoked_at=$b$);
end $migration$;

-- The signed QR contains a one-way credential digest. The browser never gets the laptop token.
create function public.confirm_broadcast_link(actor_id uuid, kind text, target_id uuid,
  link_hash text, credential_hash text, laptop_name text, valid_until timestamptz)
returns void language plpgsql security definer set search_path='' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-broadcast-pairing',0));
  if valid_until is null or valid_until<=clock_timestamp() or valid_until>clock_timestamp()+interval '11 minutes'
    or exists(select 1 from public.broadcast_pairing_codes where code_hash=link_hash)
    or exists(select 1 from public.broadcast_device_credentials where token_hash=credential_hash) then
    raise exception 'Code already used or expired. Refresh the laptop QR code.';
  end if;
  perform public.create_broadcast_pairing(actor_id,kind,target_id,link_hash);
  perform public.redeem_broadcast_pairing(link_hash,credential_hash,laptop_name);
end;
$$;

-- A short provider lease prevents a late enable from racing the old input shutdown.
create function public.lease_broadcast_input(target_device_key text, command_id uuid, attempt uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare c public.broadcast_device_credentials%rowtype;
begin
  select * into c from public.broadcast_device_credentials where device_key=target_device_key
    and reservation_active and revoked_at is null and expires_at>now() for update;
  if not found or c.activating_until>now() then return false; end if;
  if not exists(select 1 from public.broadcast_commands where id=command_id
    and device_key=c.device_key and action='START_STREAM' and status='CLAIMED') then return false; end if;
  if not exists(select 1 from public.open_queue_broadcasts where game_id=c.open_queue_game_id
    and attempt_id=attempt and device_key=c.device_key and status='STARTING')
    and not exists(select 1 from public.fixture_broadcasts where fixture_id=c.fixture_id
    and attempt_id=attempt and device_key=c.device_key and status='STARTING') then return false; end if;
  update public.broadcast_device_credentials set activating_until=now()+interval '35 seconds'
    where device_key=c.device_key;
  return true;
end;
$$;

-- Keep the reservation until the previous input and private camera test are both disabled.
create function public.replace_broadcast_laptop(actor_id uuid, kind text, target_id uuid,
  target_device_key text, finish_switch boolean default false, disabled_input text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c public.broadcast_device_credentials%rowtype; b jsonb; input_id text; target_table text; target_col text;
begin
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-broadcast-pairing',0));
  perform public.broadcast_match_context(actor_id,kind,target_id,true);
  select * into c from public.broadcast_device_credentials where device_key=target_device_key
    and match_kind=kind and coalesce(fixture_id,open_queue_game_id)=target_id for update;
  if not found or (c.revoked_at is not null and not c.replacement_pending and not c.reservation_active and c.test_input_id is null) then
    raise exception 'The paired laptop changed. Refresh the match.'; end if;
  if not c.replacement_pending then perform public.broadcast_match_context(actor_id,kind,target_id,false); end if;
  if c.activating_until>now() then raise exception 'Stream activation is finishing. Try again in 35 seconds.'; end if;
  if kind='SOLO' then target_table:='open_queue_broadcasts'; target_col:='game_id';
  else target_table:='fixture_broadcasts'; target_col:='fixture_id'; end if;
  execute format('select to_jsonb(b) from public.%I b where %I=$1 and device_key=$2 for update',target_table,target_col)
    into b using target_id,target_device_key;
  input_id:=b->>'live_input_id';
  if not finish_switch then
    if b->>'status' in ('PROCESSING','REPLAY_READY','STOPPING') or b->>'recovery_upload_id' is not null then
      raise exception 'The broadcast is finishing. Preserve the recording and disconnect after it stops.'; end if;
    update public.broadcast_device_credentials set revoked_at=coalesce(revoked_at,now()),replacement_pending=true
      where device_key=c.device_key;
    update public.broadcast_commands set status='FAILED',completed_at=now(),error_message='Laptop replaced.'
      where device_key=c.device_key and status in ('PENDING','CLAIMED');
    delete from public.broadcast_pairing_codes where match_kind=kind and match_id=target_id and redeemed_device_key is null;
    return jsonb_build_object('inputId',input_id,'testInputId',c.test_input_id);
  end if;
  if not c.replacement_pending or c.revoked_at is null or c.test_input_id is not null or disabled_input is distinct from input_id then
    raise exception 'Laptop cleanup is incomplete. Retry the replacement.'; end if;
  insert into public.broadcast_attempt_history(attempt_id,match_kind,match_id,device_key,operator_id,changed_by,pitch_key,
    live_input_id,active_video_id,started_at,reason)
  values(coalesce((b->>'attempt_id')::uuid,gen_random_uuid()),kind,target_id,c.device_key,c.owner_profile_id,actor_id,
    c.pitch_key,input_id,b->>'active_video_id',(b->>'stream_started_at')::timestamptz,'Laptop replaced');
  if b is not null then
    execute format($reset$update public.%I set
      needs_review=needs_review or stream_started_at is not null or active_video_id is not null,
      attempt_id=gen_random_uuid(),checking_segments=false,device_key=null,live_input_id=null,active_video_id=null,status='READY',
      hls_url=null,replay_hls_url=null,stream_requested_at=null,stream_started_at=null,stream_stopped_at=null,
      recording_ready_at=null,error_message=null where %I=$1 and device_key=$2 and recovery_upload_id is null
      and status not in ('PROCESSING','REPLAY_READY')$reset$,target_table,target_col)
      using target_id,c.device_key;
    if exists(select 1 from public.open_queue_broadcasts where game_id=c.open_queue_game_id and device_key=c.device_key)
      or exists(select 1 from public.fixture_broadcasts where fixture_id=c.fixture_id and device_key=c.device_key)
      then raise exception 'Broadcast changed during replacement. Contact an administrator.'; end if;
  end if;
  update public.broadcast_devices set status='OFFLINE',obs_connected=false,obs_streaming=false where device_key=c.device_key;
  update public.broadcast_device_credentials set reservation_active=false,replacement_pending=false where device_key=c.device_key;
  return jsonb_build_object('ok',true);
end;
$$;
revoke all on function public.confirm_broadcast_link(uuid,text,uuid,text,text,text,timestamptz),
  public.lease_broadcast_input(text,uuid,uuid),public.replace_broadcast_laptop(uuid,text,uuid,text,boolean,text)
  from public,anon,authenticated;
grant execute on function public.confirm_broadcast_link(uuid,text,uuid,text,text,text,timestamptz),
  public.lease_broadcast_input(text,uuid,uuid),public.replace_broadcast_laptop(uuid,text,uuid,text,boolean,text)
  to service_role;
-- The phone confirms the laptop it saw. Roll the entire reservation back if a
-- replacement overtook this request, even when the match and referee are identical.
create function public.reserve_paired_broadcast(actor_id uuid,kind text,target_id uuid,expected_key text)
returns text language plpgsql security definer set search_path='' as $$
declare actual_key text;
begin
  actual_key:=public.reserve_broadcast_start(actor_id,kind,target_id);
  if expected_key is distinct from actual_key then raise exception 'The paired laptop changed. Refresh the match.'; end if;
  if exists(select 1 from public.broadcast_device_credentials where device_key=actual_key and offline_started_at is not null) then
    if kind='SOLO' then update public.open_queue_broadcasts set needs_review=true where game_id=target_id;
    else update public.fixture_broadcasts set needs_review=true where fixture_id=target_id; end if;
  end if;
  return actual_key;
end;
$$;
revoke all on function public.reserve_paired_broadcast(uuid,text,uuid,text) from public,anon,authenticated;
grant execute on function public.reserve_paired_broadcast(uuid,text,uuid,text) to service_role;

create function public.queue_broadcast_stop(actor_id uuid,kind text,target_id uuid,expected_attempt uuid,delay_seconds integer)
returns void language plpgsql security definer set search_path='' as $$
declare b jsonb; available timestamptz; device text; target_table text; target_col text;
begin
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-broadcast-pairing',0));
  perform public.broadcast_match_context(actor_id,kind,target_id,true);
  if kind='SOLO' then target_table:='open_queue_broadcasts'; target_col:='game_id';
  else target_table:='fixture_broadcasts'; target_col:='fixture_id'; end if;
  execute format('select to_jsonb(b) from public.%I b where %I=$1 and attempt_id=$2 for update',target_table,target_col)
    into b using target_id,expected_attempt;
  device:=b->>'device_key';
  if b is null or device is null or b->>'stream_stopped_at' is not null or b->>'recovery_upload_id' is not null then return; end if;
  if exists(select 1 from public.broadcast_device_credentials where device_key=device and replacement_pending) then return; end if;
  update public.broadcast_commands set status='FAILED',completed_at=now(),error_message='Superseded by stop.'
    where device_key=device and action='START_STREAM' and status in ('PENDING','CLAIMED');
  if b->>'live_input_id' is null then
    -- A disabled input can only be attached while STARTING. A concurrent provisioning
    -- request will fail its conditional write and can never issue a stream key.
    execute format($q$update public.%I set status='READY',device_key=null,stream_requested_at=null,
      attempt_id=gen_random_uuid(),error_message=null where %I=$1$q$,target_table,target_col) using target_id;
    update public.broadcast_device_credentials set reservation_active=false where device_key=device;
    return;
  end if;
  available:=now()+make_interval(secs=>least(greatest(delay_seconds,0),30));
  update public.broadcast_commands set available_at=least(available_at,available)
    where device_key=device and action='STOP_STREAM' and status in ('PENDING','CLAIMED');
  if not found then
    insert into public.broadcast_commands(fixture_id,open_queue_game_id,device_key,action,requested_by,available_at)
    values(case when kind='CLAN' then target_id end,case when kind='SOLO' then target_id end,device,'STOP_STREAM',actor_id,available);
  end if;
  execute format($q$update public.%I set status='STOPPING',error_message=null where %I=$1$q$,target_table,target_col) using target_id;
end;
$$;
revoke all on function public.queue_broadcast_stop(uuid,text,uuid,uuid,integer) from public,anon,authenticated;
grant execute on function public.queue_broadcast_stop(uuid,text,uuid,uuid,integer) to service_role;
notify pgrst,'reload schema';
