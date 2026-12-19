-- One referee per match. Existing assignments keep their identity and can add a camera later.
alter table public.open_queue_referee_assignments
  add column camera_label text check (length(camera_label) between 1 and 48),
  add column arrived_at timestamptz, add column revision uuid not null default gen_random_uuid();
alter table public.fixture_referee_assignments
  add column camera_label text check (length(camera_label) between 1 and 48),
  add column arrived_at timestamptz, add column revision uuid not null default gen_random_uuid();

-- Phone numbers here are independent of both player profiles and the email-only staff identity.
create table fieldrush_private.ops_contacts (
  staff_id uuid primary key references public.referee_profiles(profile_id) on delete cascade,
  phone text unique check (phone ~ '^\+(1[2-9][0-9]{9}|973[0-9]{8})$'),
  verified_at timestamptz,
  on_duty boolean not null default true,
  sms_enabled boolean not null default false,
  pending_phone text, requested_at timestamptz, checks int not null default 0,
  check (not sms_enabled or (phone is not null and verified_at is not null))
);
create table fieldrush_private.ops_verifications (
  staff_id uuid not null references public.referee_profiles(profile_id) on delete cascade,
  phone text not null, created_at timestamptz not null default now()
);
create index ops_verify_window on fieldrush_private.ops_verifications(created_at);
create table fieldrush_private.ops_history (
  id uuid primary key default gen_random_uuid(), event_at timestamptz not null default now(),
  kind text not null, target_id uuid not null, actor_id uuid, previous_ref uuid, assigned_ref uuid,
  camera_label text, action text not null, reason text, transferred_device boolean not null default false
);
create index ops_history_game on fieldrush_private.ops_history(kind,target_id,event_at desc);

create table fieldrush_private.ops_incidents (
  id uuid primary key default gen_random_uuid(),
  kind text not null, target_id uuid not null, code text not null, title text not null,
  urgent boolean not null, opened_at timestamptz not null default now(),
  notified_at timestamptz, ack_at timestamptz, ack_by uuid, escalated_at timestamptz, resolved_at timestamptz
);
create unique index ops_one_active_incident on fieldrush_private.ops_incidents(kind,target_id,code)
  where resolved_at is null;
create table fieldrush_private.ops_messages (
  id uuid primary key default gen_random_uuid(), recipient uuid not null references public.referee_profiles(profile_id) on delete cascade,
  kind text not null, target_id uuid not null, event_key text not null, title text not null,
  description text not null, audience text not null check(audience in ('ADMIN','SHIFT','FORMER','UPLOAD')),
  incident_id uuid references fieldrush_private.ops_incidents(id),
  created_at timestamptz not null default now(), read_at timestamptz, withdrawn_at timestamptz,
  sms_status text not null default 'QUEUED', sms_attempts int not null default 0, sms_next_at timestamptz not null default now(),
  sms_expires_at timestamptz not null default now()+interval '30 minutes',
  sms_ticket uuid, sms_provider_id text, sms_contact_verified_at timestamptz,
  unique(recipient,event_key)
);
create index ops_inbox_recent on fieldrush_private.ops_messages(recipient,created_at desc);
create index ops_sms_due on fieldrush_private.ops_messages(sms_next_at)
  where sms_status in ('QUEUED','SENDING','ACCEPTED');
create index ops_messages_by_game on fieldrush_private.ops_messages(kind,target_id) where withdrawn_at is null;
create index ops_incident_messages on fieldrush_private.ops_messages(incident_id) where withdrawn_at is null;
create index ops_credentials_game on public.broadcast_device_credentials(match_kind,
  (coalesce(open_queue_game_id,fixture_id)), created_at desc);

do $$
declare table_name text;
begin
  foreach table_name in array array['ops_contacts','ops_verifications','ops_history','ops_incidents','ops_messages'] loop
    execute format('alter table fieldrush_private.%I enable row level security',table_name);
    execute format('revoke all on table fieldrush_private.%I from public,anon,authenticated,service_role',table_name);
  end loop;
end $$;

create view fieldrush_private.ops_games as
  select 'SOLO'::text kind,g.id target_id,g.status::text status,g.venue,g.starts_at,g.ends_at,
    g.timezone,g.field_id,g.location_city city,g.location_address address,g.white_score home,g.black_score away,
    a.referee_id,a.camera_label,a.arrived_at,a.revision,c.status clock_status,c.started_at,c.accumulated_seconds,
    b.status stream_status,b.stream_requested_at,b.stream_started_at,b.updated_at stream_updated_at,b.needs_review,
    b.hls_url,b.device_key,b.recovery_upload_id,b.recording_ready_at
  from public.open_queue_games g
    left join public.open_queue_referee_assignments a on a.game_id=g.id
    left join public.open_queue_clock_states c on c.game_id=g.id
    left join public.open_queue_broadcasts b on b.game_id=g.id
  union all
  select 'CLAN',g.id,g.status::text,g.venue,public.fixture_start_at(g.match_date,g.time_slot),
    public.fixture_end_at(g.match_date,g.time_slot),'Asia/Bahrain',null,null,null,g.home_score,g.away_score,
    a.referee_id,a.camera_label,a.arrived_at,a.revision,c.status,c.started_at,c.accumulated_seconds,
    b.status,b.stream_requested_at,b.stream_started_at,b.updated_at,b.needs_review,
    b.hls_url,b.device_key,b.recovery_upload_id,b.recording_ready_at
  from public.fixtures g
    left join public.fixture_referee_assignments a on a.fixture_id=g.id
    left join public.fixture_clock_states c on c.fixture_id=g.id
    left join public.fixture_broadcasts b on b.fixture_id=g.id
  where g.away_clan_id is not null or a.referee_id is not null or b.device_key is not null;
revoke all on fieldrush_private.ops_games from public,anon,authenticated,service_role;

create function fieldrush_private.ops_label(game fieldrush_private.ops_games)
returns text language sql stable set search_path='' as $$
  select concat_ws(' · ',game.city,game.venue,
    case when game.field_id is not null then 'Pitch '||upper(left(game.field_id::text,6)) end,
    to_char(game.starts_at at time zone game.timezone,'Dy Mon FMDD, FMHH12:MI AM')||' '||game.timezone,
    case when game.camera_label is not null then 'Camera '||game.camera_label end)
$$;

-- Enqueue in the same transaction as each assignment/review. No HTTP in a match transaction.
create function fieldrush_private.ops_notify(game fieldrush_private.ops_games, recipient_id uuid, audience_to_use text,
  event_to_use text, title_to_use text, incident uuid default null)
returns void language sql set search_path='' as $$
  insert into fieldrush_private.ops_messages(recipient,kind,target_id,event_key,title,description,audience,
    incident_id,sms_status,sms_contact_verified_at)
  select r.profile_id,game.kind,game.target_id,event_to_use,title_to_use,fieldrush_private.ops_label(game),
    audience_to_use,incident,
    case when c.phone is null then 'NO_NUMBER' when not c.sms_enabled then 'OPTED_OUT'
         when audience_to_use='ADMIN' and not c.on_duty then 'OFF_DUTY' else 'QUEUED' end,c.verified_at
  from public.referee_profiles r
    left join fieldrush_private.ops_contacts c on c.staff_id=r.profile_id
  where ((audience_to_use='ADMIN' and r.role='admin') or (audience_to_use<>'ADMIN' and r.profile_id=recipient_id))
    and not exists(select 1 from fieldrush_private.ops_messages m
      where m.recipient=r.profile_id and m.event_key=event_to_use)
    and fieldrush_private.staff_identity_is_active(r.profile_id)
  on conflict(recipient,event_key) do nothing
$$;

create function fieldrush_private.ops_require(actor uuid, require_admin boolean default false)
returns void language plpgsql set search_path='' as $$
begin
  if not fieldrush_private.staff_identity_is_active(actor) or
    (require_admin and not exists(select 1 from public.referee_profiles where profile_id=actor and role='admin')) then
    raise exception 'Active staff access required.' using errcode='42501';
  end if;
end $$;

create function fieldrush_private.ops_check_conflicts(game fieldrush_private.ops_games, staff uuid, camera text)
returns text language plpgsql set search_path='' as $$
declare other record; warning text;
begin
  for other in select * from fieldrush_private.ops_games g
    where (g.kind,g.target_id)<>(game.kind,game.target_id)
      and g.status not in ('FINAL','CANCELLED') and (g.referee_id=staff or lower(g.camera_label)=lower(camera))
      and g.starts_at<game.ends_at+interval '60 minutes' and g.ends_at>game.starts_at-interval '60 minutes'
  loop
    if other.starts_at<game.ends_at and other.ends_at>game.starts_at then
      if other.referee_id=staff then raise exception 'This referee already has an overlapping game.'; end if;
      raise exception 'This camera already has an overlapping game.';
    elsif coalesce(other.address,other.venue) is distinct from coalesce(game.address,game.venue) or
        other.city is distinct from game.city then
      warning:='Allow travel time between venues. There is less than an hour between games.';
    elsif other.starts_at<game.ends_at+interval '20 minutes' and other.ends_at>game.starts_at-interval '20 minutes' then
      warning:=coalesce(warning,'Short turnaround. There are fewer than 20 minutes between games.');
    end if;
  end loop;
  return warning;
end $$;

create function public.ops_assign(actor uuid, game_kind text, game_id_to_use uuid, new_ref uuid,
  camera text, prior_revision uuid, reason_to_use text, handover boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  game fieldrush_private.ops_games; changed fieldrush_private.ops_games;
  audit_id uuid:=gen_random_uuid(); warning text; transferring boolean; paired boolean; active_output boolean;
begin
  -- Same lock as pairing, start reservations and device replacement. Re-read under lock.
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-broadcast-pairing',0));
  perform fieldrush_private.ops_require(actor,true);
  if game_kind='SOLO' then
    perform 1 from public.open_queue_games where id=game_id_to_use for update;
  else
    perform 1 from public.fixtures where id=game_id_to_use for update;
  end if;
  select * into game from fieldrush_private.ops_games where kind=game_kind and target_id=game_id_to_use;
  if not found or game.status not in ('OPEN','SCHEDULED','FULL','LIVE') then
    raise exception 'Choose an upcoming or live game.';
  end if;
  if game.revision is distinct from prior_revision then
    raise exception 'The assignment changed. Refresh the game before saving.';
  end if;
  if new_ref is not null then
    perform 1 from public.referee_profiles where profile_id=new_ref for share;
    perform fieldrush_private.ops_require(new_ref);
    camera:=nullif(regexp_replace(btrim(camera),'[[:space:]]+',' ','g'),'');
    if camera is null or length(camera)>48 or camera ~ '[[:cntrl:]]' then
      raise exception 'Enter the Fieldrush camera label (up to 48 characters).';
    end if;
    warning:=fieldrush_private.ops_check_conflicts(game,new_ref,camera);
  else camera:=null; end if;
  if game.referee_id is not distinct from new_ref and game.camera_label is not distinct from camera then
    return jsonb_build_object('ok',true,'warning',warning);
  end if;

  select exists(select 1 from public.broadcast_device_credentials c where c.match_kind=game_kind
    and coalesce(c.open_queue_game_id,c.fixture_id)=game_id_to_use and c.revoked_at is null) into paired;
  active_output:=game.status='LIVE' or coalesce(game.stream_status in ('STARTING','LIVE','STOPPING'),false)
    or coalesce(game.needs_review,false)
    or exists(select 1 from public.broadcast_device_credentials c join public.broadcast_devices d using(device_key)
        where c.match_kind=game_kind and coalesce(c.open_queue_game_id,c.fixture_id)=game_id_to_use
          and (c.reservation_active or (c.revoked_at is null and
            (c.test_input_id is not null or d.obs_streaming or d.metadata->>'recording'='true'))));
  transferring:=game.referee_id is distinct from new_ref and paired and new_ref is not null;
  if active_output and new_ref is null then raise exception 'Choose a replacement before removing the live referee.'; end if;
  if active_output and game.camera_label is not null and game.camera_label is distinct from camera then
    raise exception 'Keep the current camera for an active game.'; end if;
  reason_to_use:=nullif(btrim(reason_to_use),'');
  if (active_output or transferring) and (handover is not true or coalesce(length(reason_to_use),0)<3) then
    raise exception 'Confirm the handover with a reason to keep the current laptop connected.';
  end if;
  if game.referee_id is not null and game.referee_id is distinct from new_ref
    and (handover is not true or coalesce(length(reason_to_use),0)<3) then
    raise exception 'Confirm the change and give a reason for replacing or removing this referee.';
  end if;
  if length(reason_to_use)>300 then raise exception 'Keep the reason under 300 characters.'; end if;

  if game_kind='SOLO' then
    if new_ref is null then
      delete from public.open_queue_referee_assignments where game_id=game_id_to_use;
    else
      insert into public.open_queue_referee_assignments(game_id,referee_id,assigned_by,camera_label)
        values(game_id_to_use,new_ref,actor,camera)
      on conflict(game_id) do update set referee_id=new_ref,assigned_by=actor,camera_label=camera,
        revision=gen_random_uuid(),arrived_at=case when new_ref=game.referee_id then game.arrived_at end;
    end if;
  else
    if new_ref is null then
      delete from public.fixture_referee_assignments where fixture_id=game_id_to_use;
    else
      insert into public.fixture_referee_assignments(fixture_id,referee_id,assigned_by,camera_label)
        values(game_id_to_use,new_ref,actor,camera)
      on conflict(fixture_id) do update set referee_id=new_ref,assigned_by=actor,camera_label=camera,
        revision=gen_random_uuid(),arrived_at=case when new_ref=game.referee_id then game.arrived_at end;
    end if;
  end if;

  if game.referee_id is distinct from new_ref then
    delete from public.broadcast_pairing_codes where match_kind=game_kind and match_id=game_id_to_use
      and redeemed_device_key is null;
    -- Device-scoped upload grants retain their original owner. Live pairing follows the shift.
    update public.broadcast_device_credentials set owner_profile_id=coalesce(new_ref,owner_profile_id),
      revoked_at=case when new_ref is null then now() end
      where match_kind=game_kind and coalesce(open_queue_game_id,fixture_id)=game_id_to_use and revoked_at is null;
  end if;

  insert into fieldrush_private.ops_history(id,kind,target_id,actor_id,previous_ref,assigned_ref,camera_label,action,reason,transferred_device)
    values(audit_id,game_kind,game_id_to_use,actor,game.referee_id,new_ref,camera,
      case when new_ref is null then 'CANCEL' when game.referee_id is null then 'ASSIGN'
        when game.referee_id=new_ref then 'CAMERA' else 'REASSIGN' end,reason_to_use,transferring);
  update fieldrush_private.ops_messages set withdrawn_at=now()
    where kind=game_kind and target_id=game_id_to_use and withdrawn_at is null and
      (audience='SHIFT' or incident_id in (select id from fieldrush_private.ops_incidents where code='UNASSIGNED') or (audience='FORMER' and recipient=new_ref));
  if game.referee_id is not null and game.referee_id is distinct from new_ref then
    perform fieldrush_private.ops_notify(game,game.referee_id,'FORMER',audit_id||':removed','You are no longer assigned');
  end if;
  if new_ref is not null then
    select * into changed from fieldrush_private.ops_games where kind=game_kind and target_id=game_id_to_use;
    perform fieldrush_private.ops_notify(changed,new_ref,'SHIFT',audit_id::text,
      case when game.referee_id=new_ref then 'Your camera changed' else 'You are assigned' end);
  end if;
  return jsonb_build_object('ok',true,'warning',warning,'transferred',transferring);
end $$;


create function fieldrush_private.ops_game_changed()
returns trigger language plpgsql security definer set search_path='' as $$
declare
  game fieldrush_private.ops_games; id_of_change uuid:=gen_random_uuid();
  rescheduled boolean; game_kind text:=tg_argv[0];
begin
  if tg_op='DELETE' then
    -- The empty-game admin operation removes the shift through a cascading FK.
    -- Capture its recipient and venue before either row disappears.
    select * into game from fieldrush_private.ops_games where kind=game_kind and target_id=old.id;
    if not found then return old; end if;
    update fieldrush_private.ops_messages set withdrawn_at=now()
      where kind=game_kind and target_id=old.id and withdrawn_at is null;
    if game.referee_id is not null and game.status not in ('FINAL','CANCELLED') then
      insert into fieldrush_private.ops_history(id,kind,target_id,previous_ref,action)
        values(id_of_change,game_kind,old.id,game.referee_id,'GAME_REMOVED');
      perform fieldrush_private.ops_notify(game,game.referee_id,'FORMER',id_of_change::text,'Your game was removed');
    end if;
    return old;
  end if;
  if game_kind='SOLO' then
    rescheduled:=(new.starts_at,new.ends_at,new.field_id) is distinct from (old.starts_at,old.ends_at,old.field_id);
  else rescheduled:=(new.match_date,new.time_slot,new.venue) is distinct from (old.match_date,old.time_slot,old.venue); end if;
  if not rescheduled and old.status=new.status then return new; end if;
  if not rescheduled and new.status not in ('FINAL','CANCELLED','LIVE') then return new; end if;
  select * into game from fieldrush_private.ops_games where kind=game_kind and target_id=new.id;
  if not found then return new; end if;
  if rescheduled and game.referee_id is not null and new.status not in ('FINAL','CANCELLED') then
    perform pg_advisory_xact_lock(hashtextextended('fieldrush-broadcast-pairing',0));
    perform fieldrush_private.ops_check_conflicts(game,game.referee_id,game.camera_label);
  end if;
  update fieldrush_private.ops_messages set withdrawn_at=now()
    where kind=game_kind and target_id=new.id and withdrawn_at is null
      and ((audience='SHIFT' and (rescheduled or new.status in ('FINAL','CANCELLED') or event_key like 'reminder:%'))
        or incident_id in (select id from fieldrush_private.ops_incidents where code='UNASSIGNED'));
  if game.referee_id is not null and (new.status='CANCELLED' or rescheduled) then
    insert into fieldrush_private.ops_history(id,kind,target_id,previous_ref,assigned_ref,action)
      values(id_of_change,game_kind,new.id,game.referee_id,game.referee_id,
        case when new.status='CANCELLED' then 'GAME_CANCELLED' else 'RESCHEDULE' end);
    if new.status='CANCELLED' then
      perform fieldrush_private.ops_notify(game,game.referee_id,'FORMER',id_of_change::text,'Your game was cancelled');
    elsif new.status<>'FINAL' then
      perform fieldrush_private.ops_notify(game,game.referee_id,'SHIFT',id_of_change::text,'Your game changed');
    end if;
  end if;
  return new;
end $$;
create trigger ops_game_changed after update of status,starts_at,ends_at,field_id on public.open_queue_games
  for each row execute function fieldrush_private.ops_game_changed('SOLO');
create trigger ops_game_removed before delete on public.open_queue_games
  for each row execute function fieldrush_private.ops_game_changed('SOLO');
create trigger ops_game_changed after update of status,match_date,time_slot,venue on public.fixtures
  for each row execute function fieldrush_private.ops_game_changed('CLAN');

create function fieldrush_private.ops_review_changed()
returns trigger language plpgsql security definer set search_path='' as $$
declare game fieldrush_private.ops_games; owner_id uuid;
begin
  if tg_op='UPDATE' and old.status=new.status then return new; end if;
  if new.status not in ('PENDING_REVIEW','REJECTED','REUPLOAD_REQUESTED','ATTACHED') then return new; end if;
  select * into game from fieldrush_private.ops_games where kind=new.match_kind and target_id=new.match_id;
  if not found then return new; end if;
  if new.status='PENDING_REVIEW' then
    perform fieldrush_private.ops_notify(game,null,'ADMIN','review:'||new.id,'Recording ready for review');
  else
    update fieldrush_private.ops_messages set withdrawn_at=now() where event_key='review:'||new.id;
    select coalesce(u.owner_profile_id,c.owner_profile_id) into owner_id
      from public.broadcast_device_credentials c left join public.broadcast_upload_grants u using(device_key)
      where c.device_key=new.device_key;
    perform fieldrush_private.ops_notify(game,coalesce(owner_id,game.referee_id),'UPLOAD',new.id||':'||new.status,
      case new.status when 'ATTACHED' then 'Recording approved' when 'REJECTED' then 'Recording rejected'
        else 'Please upload your recording again' end);
  end if;
  return new;
end $$;
create trigger ops_review_changed after insert or update of status on public.broadcast_recording_recoveries
  for each row execute function fieldrush_private.ops_review_changed();

create function public.ops_inbox(actor uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  perform fieldrush_private.ops_require(actor);
  select jsonb_build_object('isAdmin',r.role='admin','onDuty',coalesce(c.on_duty,true),
    'phone',c.phone,'smsEnabled',coalesce(c.sms_enabled,false),
    'shifts',coalesce((select jsonb_agg(jsonb_build_object('id',g.target_id,'kind',g.kind,
      'label',fieldrush_private.ops_label(g),'address',g.address,'arrived',g.arrived_at is not null,
      'canArrive',g.status='LIVE' or now() between g.starts_at-interval '3 hours' and g.ends_at)
      order by g.starts_at)
      from fieldrush_private.ops_games g where g.referee_id=actor and
        (g.status='LIVE' or (g.status not in ('FINAL','CANCELLED') and g.ends_at>now()))),'[]'::jsonb),
    'messages',coalesce((select jsonb_agg(to_jsonb(m) order by m.created desc) from (
      select n.id,n.title,n.description,n.kind,n.target_id as "targetId",n.created_at as created,
        n.read_at is not null as read,n.withdrawn_at is not null as withdrawn,
        n.audience='ADMIN' as admin,n.event_key like 'review:%' as review,n.incident_id as "incidentId",
        i.ack_at is not null as acknowledged
      from fieldrush_private.ops_messages n left join fieldrush_private.ops_incidents i on i.id=n.incident_id
      where recipient=actor and (n.audience<>'ADMIN' or r.role='admin') order by n.created_at desc limit 60
    ) m),'[]'::jsonb))
  into result from public.referee_profiles r left join fieldrush_private.ops_contacts c on c.staff_id=r.profile_id
  where r.profile_id=actor;
  return result;
end $$;

-- Action routing in Field Ops derives actor exclusively from the active signed-in staff identity.
-- The verify action is called only after server-side verification of the same pending phone.
create function public.ops_action(actor uuid, action_name text, item uuid default null, game_kind text default null,
  phone_to_use text default null)
returns void language plpgsql security definer set search_path='' as $$
declare game fieldrush_private.ops_games; contact fieldrush_private.ops_contacts; incident fieldrush_private.ops_incidents;
begin
  perform fieldrush_private.ops_require(actor,action_name in ('duty_on','duty_off'));
  if action_name='read' then
    update fieldrush_private.ops_messages set read_at=now() where recipient=actor and read_at is null;
    return;
  elsif action_name='arrive' then
    perform pg_advisory_xact_lock(hashtextextended('fieldrush-broadcast-pairing',0));
    select * into game from fieldrush_private.ops_games where kind=game_kind and target_id=item and referee_id=actor
      and (status='LIVE' or (status not in ('CANCELLED','FINAL') and now() between starts_at-interval '3 hours' and ends_at));
    if not found then raise exception 'Only your upcoming or live game can be checked in.'; end if;
    if game.arrived_at is not null then return; end if;
    if game_kind='SOLO' then
      update public.open_queue_referee_assignments set arrived_at=now() where game_id=item and referee_id=actor;
    else
      update public.fixture_referee_assignments set arrived_at=now() where fixture_id=item and referee_id=actor;
    end if;
    update fieldrush_private.ops_messages set withdrawn_at=now()
      where recipient=actor and kind=game_kind and target_id=item and event_key like 'reminder:%';
    insert into fieldrush_private.ops_history(kind,target_id,actor_id,assigned_ref,action)
      values(game_kind,item,actor,actor,'ARRIVED');
    return;
  elsif action_name='ack' then
    select * into incident from fieldrush_private.ops_incidents where id=item and resolved_at is null for update;
    if not found or not (
      exists(select 1 from fieldrush_private.ops_games where kind=incident.kind and target_id=incident.target_id
        and referee_id=actor and incident.urgent)
      or exists(select 1 from public.referee_profiles where profile_id=actor and role='admin')) then
        raise exception 'This alert is no longer active or assigned to you.'; end if;
    if incident.ack_at is null then
      update fieldrush_private.ops_incidents set ack_by=actor,ack_at=now() where id=item;
      update fieldrush_private.ops_messages set read_at=now() where incident_id=item and recipient=actor;
      insert into fieldrush_private.ops_history(kind,target_id,actor_id,action,reason)
        values(incident.kind,incident.target_id,actor,'ACKNOWLEDGED',incident.title);
    end if;
    return;
  end if;

  insert into fieldrush_private.ops_contacts(staff_id) values(actor) on conflict do nothing;
  select * into contact from fieldrush_private.ops_contacts where staff_id=actor for update;
  if action_name in ('duty_on','duty_off') then
    update fieldrush_private.ops_contacts set on_duty=action_name='duty_on' where staff_id=actor;
  elsif action_name='disable' then
    update fieldrush_private.ops_contacts set sms_enabled=false,pending_phone=null where staff_id=actor;
    update fieldrush_private.ops_messages set sms_status='OPTED_OUT' where recipient=actor and sms_status='QUEUED';
  elsif action_name='request' then
    if phone_to_use is null or phone_to_use !~ '^\+(1[2-9][0-9]{9}|973[0-9]{8})$' then
      raise exception 'Choose a US or Bahrain number.'; end if;
    perform pg_advisory_xact_lock(hashtextextended('staff-verify:'||phone_to_use,0));
    if contact.requested_at>now()-interval '60 seconds'
      or (select count(*) from fieldrush_private.ops_verifications where (staff_id=actor or phone=phone_to_use)
        and created_at>now()-interval '1 hour')>=5 then
      raise exception 'Too many verification requests. Try again later.'; end if;
    insert into fieldrush_private.ops_verifications(staff_id,phone) values(actor,phone_to_use);
    update fieldrush_private.ops_contacts set pending_phone=phone_to_use,requested_at=now(),checks=0 where staff_id=actor;
  elsif action_name in ('check','verify') then
    if phone_to_use is null or contact.pending_phone is distinct from phone_to_use or
        contact.requested_at<now()-interval '10 minutes' then raise exception 'Request a new code first.'; end if;
    if action_name='check' then
      if contact.checks>=5 then raise exception 'Request a new code first.'; end if;
      update fieldrush_private.ops_contacts set checks=checks+1 where staff_id=actor;
    else
      update fieldrush_private.ops_contacts set phone=phone_to_use,verified_at=now(),sms_enabled=true,
        pending_phone=null where staff_id=actor;
    end if;
  else raise exception 'Unknown staff operation.'; end if;
end $$;


-- Capture offline intent even if the laptop reconnects and closes before the next scan.
create function fieldrush_private.ops_observe_recording()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.metadata->>'offlineRecording'='true' then
    update public.broadcast_device_credentials set offline_started_at=now()
      where device_key=new.device_key and offline_started_at is null and revoked_at is null;
    if found then
      update public.open_queue_broadcasts set needs_review=true where device_key=new.device_key and status in ('STARTING','LIVE','STOPPING');
      update public.fixture_broadcasts set needs_review=true where device_key=new.device_key and status in ('STARTING','LIVE','STOPPING');
    end if;
  end if;
  return new;
end $$;
create trigger ops_observe_recording after update of metadata on public.broadcast_devices
  for each row when ((new.metadata->>'offlineRecording')='true')
  execute function fieldrush_private.ops_observe_recording();

-- A single shared snapshot powers monitoring and incident detection. Only allowlisted
-- device fields are returned by the admin RPC. Never expose laptop tokens or local paths.
create view fieldrush_private.ops_live as
  select g.*,c.device_key as paired_key,d.last_seen_at,d.obs_streaming,d.metadata,c.replacement_pending,
    case when d.metadata->>'freeBytes' ~ '^[0-9]{1,17}$' then (d.metadata->>'freeBytes')::bigint end free_bytes,
    c.offline_started_at is not null or d.metadata->>'offlineRecording'='true' as offline,
    c.reservation_active as reserved, d.status device_status
  from fieldrush_private.ops_games g
    left join lateral (
      select * from public.broadcast_device_credentials cred
      where cred.match_kind=g.kind and coalesce(cred.open_queue_game_id,cred.fixture_id)=g.target_id
        and (cred.revoked_at is null or cred.replacement_pending or cred.reservation_active or cred.device_key=g.device_key)
      order by cred.revoked_at nulls first,cred.created_at desc limit 1
    ) c on true left join public.broadcast_devices d on d.device_key=c.device_key
  where g.status='LIVE' or c.replacement_pending or c.reservation_active or
    (g.stream_status in ('LIVE','STARTING','STOPPING') and
      (g.status not in ('FINAL','CANCELLED') or g.ends_at>now()-interval '24 hours')) or
    (g.needs_review and g.status<>'CANCELLED') or
    (g.status<>'CANCELLED' and g.starts_at<now()+interval '24 hours' and
      g.ends_at>now()-case when g.status='FINAL' then interval '24 hours' else interval '3 hours' end);
revoke all on fieldrush_private.ops_live from public,anon,authenticated,service_role;

create function fieldrush_private.ops_issue(game fieldrush_private.ops_games, problem text, summary text,
  urgent_alert boolean default true, delay_for interval default interval '0')
returns void language plpgsql set search_path='' as $$
declare issue fieldrush_private.ops_incidents;
begin
  insert into fieldrush_private.ops_incidents(kind,target_id,code,title,urgent)
    values(game.kind,game.target_id,problem,summary,urgent_alert)
    on conflict(kind,target_id,code) where resolved_at is null do nothing;
  select * into issue from fieldrush_private.ops_incidents where kind=game.kind and target_id=game.target_id
    and code=problem and resolved_at is null for update;
  if issue.opened_at+delay_for>now() then return; end if;
  if urgent_alert and game.referee_id is not null and issue.ack_at is null then
    -- A handover during an unresolved incident must notify the replacement referee once.
    perform fieldrush_private.ops_notify(game,game.referee_id,'SHIFT',issue.id::text,summary,issue.id);
  end if;
  if issue.notified_at is null then
    update fieldrush_private.ops_incidents set notified_at=now() where id=issue.id;
    perform fieldrush_private.ops_notify(game,null,'ADMIN',issue.id::text,summary,issue.id);
  end if;
  if urgent_alert and issue.ack_at is null and issue.escalated_at is null
    and issue.notified_at<=now()-interval '5 minutes' then
    update fieldrush_private.ops_incidents set escalated_at=now() where id=issue.id;
    perform fieldrush_private.ops_notify(game,null,'ADMIN',issue.id||':escalation','Still needs attention. '||summary,issue.id);
  end if;
end $$;

create function fieldrush_private.ops_scan()
returns void language plpgsql security definer set search_path='' as $$
declare
  live fieldrush_private.ops_live; game fieldrush_private.ops_games;
  problems text[]; fresh boolean; active_output boolean; offline_only boolean;
  reminder_key text; required_bytes numeric;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('fieldrush-ops-scanner',0)) then return; end if;
  for live in select * from fieldrush_private.ops_live loop
    select * into game from fieldrush_private.ops_games where kind=live.kind and target_id=live.target_id;
    if not found or (game.revision,game.status) is distinct from (live.revision,live.status) then continue; end if;
    problems:='{}';
    if live.status in ('FULL','SCHEDULED','OPEN') and live.starts_at>now() then
      if live.referee_id is null or not fieldrush_private.staff_identity_is_active(live.referee_id) then
        perform fieldrush_private.ops_issue(game,'UNASSIGNED','Referee needed',false);
        problems:=array_append(problems,'UNASSIGNED');
      elsif live.arrived_at is null then
        reminder_key:='reminder:'||live.revision||':'||extract(epoch from live.starts_at);
        if live.starts_at<=now()+interval '20 minutes' then
          perform fieldrush_private.ops_notify(game,live.referee_id,'SHIFT',reminder_key||':arrival','Check in at the venue');
        elsif live.starts_at>now()+interval '23 hours' then
          perform fieldrush_private.ops_notify(game,live.referee_id,'SHIFT',reminder_key||':prepare','Prepare your laptop for tomorrow');
        end if;
      end if;
      if live.kind='SOLO' and live.field_id is null then
        perform fieldrush_private.ops_issue(game,'UNMAPPED','Check the pitch. No saved field is linked.',false);
        problems:=array_append(problems,'UNMAPPED');
      end if;
    end if;

    -- No equipment is required to start or score a game. Only monitor an actual
    -- attempt or recording. Never alert simply because a camera was not set up.
    fresh:=coalesce(live.last_seen_at>=now()-interval '15 seconds',false);
    active_output:=coalesce(live.stream_status in ('STARTING','LIVE'),false) or
      (live.stream_started_at is not null and live.stream_status='ERROR' and live.status='LIVE');
    offline_only:=coalesce(live.metadata->>'offlineRecording'='true',false);
    if live.replacement_pending then
      perform fieldrush_private.ops_issue(game,'SWITCH','Laptop switch has not finished',true,interval '60 seconds');
      problems:=array_append(problems,'SWITCH');
    elsif live.needs_review then
      perform fieldrush_private.ops_issue(game,'REVIEW','Review the interrupted recording',false);
      problems:=array_append(problems,'REVIEW');
    end if;
    if live.stream_status='STOPPING' or (live.status in ('FINAL','CANCELLED') and
      (active_output or live.reserved or (fresh and live.obs_streaming))) then
      perform fieldrush_private.ops_issue(game,'STOP','Output may still be running',true,interval '2 minutes');
      problems:=array_append(problems,'STOP');
    elsif active_output and not offline_only then
      if not fresh and greatest(live.last_seen_at,live.stream_requested_at,live.stream_started_at)<=now()-interval '60 seconds' then
        perform fieldrush_private.ops_issue(game,'SILENCE','Laptop stopped reporting');
        problems:=array_append(problems,'SILENCE');
      elsif fresh and (not live.obs_streaming or live.metadata->>'reconnecting'='true'
          or live.stream_status in ('STARTING','ERROR')) then
        perform fieldrush_private.ops_issue(game,'FEED','Live feed interrupted',true,interval '60 seconds');
        problems:=array_append(problems,'FEED');
      end if;
    end if;
    if fresh and live.status not in ('CANCELLED','FINAL') and
      ((active_output and live.stream_started_at is not null) or live.metadata->>'recording'='true') then
      if live.metadata->>'cameraAvailable'='false' then
        perform fieldrush_private.ops_issue(game,'CAMERA','Recording camera disconnected');
        problems:=array_append(problems,'CAMERA');
      end if;
      if live.metadata->>'recording'='false' and live.stream_status='LIVE' then
        perform fieldrush_private.ops_issue(game,'BACKUP','Local backup stopped');
        problems:=array_append(problems,'BACKUP');
      end if;
      required_bytes:=(greatest(0,extract(epoch from live.ends_at-now()))+900)*770000;
      if live.free_bytes<required_bytes then
        perform fieldrush_private.ops_issue(game,'DISK','Low recording space');
        problems:=array_append(problems,'DISK');
      end if;
    end if;
    if live.status='FINAL' and live.ends_at<=now()-interval '1 hour' and
      (live.offline or live.needs_review or exists(select 1 from public.broadcast_device_credentials bc
        where bc.match_kind=live.kind and coalesce(bc.open_queue_game_id,bc.fixture_id)=live.target_id
          and bc.offline_started_at is not null))
      and not exists(select 1 from public.broadcast_recording_recoveries u
        where u.match_id=live.target_id and u.match_kind=live.kind and u.status in ('PENDING_REVIEW','ATTACHING','ATTACHED','REJECTED')) then
      perform fieldrush_private.ops_issue(game,'UPLOAD','Recording upload has not arrived');
      problems:=array_append(problems,'UPLOAD');
    end if;

    update fieldrush_private.ops_incidents set resolved_at=now()
      where kind=game.kind and target_id=game.target_id and resolved_at is null and not (code=any(problems));
  end loop;
  update fieldrush_private.ops_incidents i set resolved_at=now()
    where resolved_at is null and not exists(select 1 from fieldrush_private.ops_live g
      where g.kind=i.kind and g.target_id=i.target_id);
  update fieldrush_private.ops_messages m set withdrawn_at=now()
    from fieldrush_private.ops_incidents i
    where m.incident_id=i.id and m.withdrawn_at is null and i.resolved_at is not null;
  delete from fieldrush_private.ops_verifications where created_at<now()-interval '1 hour';
  update fieldrush_private.ops_contacts set pending_phone=null where pending_phone is not null and requested_at<now()-interval '10 minutes';
  -- Provider acceptance might have succeeded just before a timeout. Do not blindly
  -- resend ambiguous attempts, or send stale backlog when SMS is enabled later.
  update fieldrush_private.ops_messages set sms_status='UNKNOWN'
    where sms_status='SENDING' and sms_next_at<=now();
  update fieldrush_private.ops_messages set sms_status='EXPIRED'
    where sms_status='QUEUED' and (sms_expires_at<=now() or withdrawn_at is not null);
end $$;

create function public.ops_monitor(actor uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  perform fieldrush_private.ops_require(actor,true);
  select jsonb_build_object('reportedAt',now(),'games',coalesce((
    select jsonb_agg(jsonb_build_object(
      'kind',g.kind,'id',g.target_id,'city',g.city,'pitch',g.venue,'fieldId',g.field_id,'address',g.address,
      'status',g.status,'startsAt',g.starts_at,'endsAt',g.ends_at,'timezone',g.timezone,
      'home',g.home,'away',g.away,'clock',g.clock_status,'elapsed',coalesce(g.accumulated_seconds,0)+
        case when g.clock_status='RUNNING' then greatest(0,floor(extract(epoch from now()-g.started_at))) else 0 end,
      'referee',r.display_name,'email',r.email,'phone',c.phone,'camera',g.camera_label,'arrived',g.arrived_at is not null,
      'stream',g.stream_status,'lastSeen',g.last_seen_at,'streaming',g.obs_streaming,'preview',case when g.stream_status='LIVE' then g.hls_url end,
      'version',left(g.metadata->>'agentVersion',40),'platform',left(g.metadata->>'platform',16),
      'recording',g.metadata->>'recording'='true','offline',g.metadata->>'offlineRecording'='true',
      'dropped',left(g.metadata->>'droppedFrames',16),'frames',left(g.metadata->>'totalFrames',16),
      'diskMinutes',floor(g.free_bytes/46200000.0),'cameraAvailable',g.metadata->>'cameraAvailable'='true',
      'lastTest',left(g.metadata->>'lastLocalTest',40),'streamTest',left(g.metadata->>'lastStreamTest',40),
      'switchPending',coalesce(g.replacement_pending,false),'pendingDevice',case when g.replacement_pending then g.paired_key end,
      'issues',coalesce((select jsonb_agg(jsonb_build_object('id',i.id,'title',i.title,'urgent',i.urgent,
        'acknowledged',i.ack_at is not null,'escalated',i.escalated_at is not null,'since',i.opened_at) order by i.urgent desc)
        from fieldrush_private.ops_incidents i where i.kind=g.kind and i.target_id=g.target_id and i.resolved_at is null
          and i.notified_at is not null),'[]'::jsonb)
      ) order by g.starts_at)
    from fieldrush_private.ops_live g left join public.referee_profiles r on r.profile_id=g.referee_id
      left join fieldrush_private.ops_contacts c on c.staff_id=g.referee_id
  ),'[]'::jsonb),
  'staff',coalesce((select jsonb_agg(jsonb_build_object('name',r.display_name,'role',r.role,'onDuty',coalesce(c.on_duty,true),
    'hasPhone',c.phone is not null,'enabled',coalesce(c.sms_enabled,false)) order by r.display_name)
    from public.referee_profiles r left join fieldrush_private.ops_contacts c on c.staff_id=r.profile_id
    where fieldrush_private.staff_identity_is_active(r.profile_id)),'[]'::jsonb),
  'delivery',coalesce((select jsonb_agg(to_jsonb(m)) from (select r.display_name as name,n.title,n.sms_status as status,
    n.created_at as created from fieldrush_private.ops_messages n join public.referee_profiles r on n.recipient=r.profile_id
    where n.created_at>now()-interval '48 hours' and n.sms_status not in ('DELIVERED','OPTED_OUT','OFF_DUTY','EXPIRED')
      and n.withdrawn_at is null order by n.created_at desc limit 40) m),'[]'::jsonb),
  'history',coalesce((select jsonb_agg(to_jsonb(h)) from (
    select e.kind,e.target_id as id,e.action,e.reason,e.event_at as created,p.display_name as actor,
      e.transferred_device as transferred,f.display_name as previous,t.display_name as assigned,g.venue
    from fieldrush_private.ops_history e left join public.referee_profiles p on p.profile_id=e.actor_id
      left join public.referee_profiles f on f.profile_id=e.previous_ref left join public.referee_profiles t on t.profile_id=e.assigned_ref
      left join fieldrush_private.ops_games g on g.kind=e.kind and g.target_id=e.target_id
      order by e.event_at desc limit 40
  ) h),'[]'::jsonb)) into result;
  return result;
end $$;


-- Lease a single provider request. Revalidate assignment, staff identity, consent and
-- contact version immediately before handing the address to the worker.
create function public.ops_sms_claim()
returns jsonb language plpgsql security definer set search_path='' as $$
declare m fieldrush_private.ops_messages; c fieldrush_private.ops_contacts; token uuid:=gen_random_uuid();
begin
  for m in select * from fieldrush_private.ops_messages where sms_next_at<=now()
    and sms_status in ('QUEUED','ACCEPTED') order by sms_next_at limit 30 for update skip locked
  loop
    select * into c from fieldrush_private.ops_contacts where staff_id=m.recipient;
    if m.sms_status='QUEUED' and (m.withdrawn_at is not null or m.sms_expires_at<=now()
      or not fieldrush_private.staff_identity_is_active(m.recipient) or c.sms_enabled is not true
      or c.verified_at is distinct from m.sms_contact_verified_at
      or (m.audience='ADMIN' and (not c.on_duty or not exists(
        select 1 from public.referee_profiles where profile_id=m.recipient and role='admin')))
      or (m.audience='SHIFT' and not exists(select 1 from fieldrush_private.ops_games g
        where g.kind=m.kind and g.target_id=m.target_id and g.referee_id=m.recipient
          and (g.status not in ('CANCELLED','FINAL') or m.incident_id is not null)
          and (m.event_key not like 'reminder:%' or (g.arrived_at is null and g.starts_at>now() and g.status<>'LIVE'))))
      or (m.audience='FORMER' and exists(select 1 from fieldrush_private.ops_games g where
        g.kind=m.kind and g.target_id=m.target_id and g.referee_id=m.recipient and g.status<>'CANCELLED'))
      or (m.incident_id is not null and not exists(select 1 from fieldrush_private.ops_incidents i
        where i.id=m.incident_id and i.resolved_at is null and i.ack_at is null))) then
      update fieldrush_private.ops_messages set sms_status='WITHDRAWN' where id=m.id;
      continue;
    end if;
    update fieldrush_private.ops_messages set sms_ticket=token,sms_next_at=now()+interval '2 minutes',
      sms_attempts=sms_attempts+1,sms_status=case when sms_status='QUEUED' then 'SENDING' else sms_status end
      where id=m.id;
    return jsonb_build_object('id',m.id,'ticket',token,'providerId',m.sms_provider_id,
      'phone',case when m.sms_status='QUEUED' then c.phone end,'title',m.title,'description',m.description,
      'kind',m.kind,'target',m.target_id,'audience',m.audience,'review',m.event_key like 'review:%');
  end loop;
  return null;
end $$;

create function public.ops_sms_finish(message_id uuid, ticket uuid, outcome text, provider_id text default null)
returns void language plpgsql security definer set search_path='' as $$
declare m fieldrush_private.ops_messages; final_status text;
begin
  select * into m from fieldrush_private.ops_messages where id=message_id and sms_ticket=ticket
    and sms_status in ('SENDING','ACCEPTED') for update;
  if not found then return; end if;
  if outcome='OPTED_OUT' then
    update fieldrush_private.ops_contacts set sms_enabled=false
      where staff_id=m.recipient and verified_at=m.sms_contact_verified_at;
  end if;
  final_status:=case
    when m.sms_provider_id is not null and outcome in ('RETRY','UNKNOWN') then 'ACCEPTED'
    when outcome='RETRY' and m.sms_attempts<4 then 'QUEUED'
    when outcome='ACCEPTED' and coalesce(provider_id,m.sms_provider_id) is not null then 'ACCEPTED'
    when outcome in ('UNKNOWN','OPTED_OUT','DELIVERED','BLOCKED') then outcome
    else 'FAILED' end;
  if final_status='ACCEPTED' and m.created_at<now()-interval '6 hours' then final_status:='UNKNOWN'; end if;
  update fieldrush_private.ops_messages set sms_ticket=null,sms_status=final_status,
    sms_provider_id=coalesce(m.sms_provider_id,provider_id),
    sms_next_at=now()+interval '1 minute'*least(15,m.sms_attempts*m.sms_attempts)
    where id=m.id;
end $$;

-- SMS is disabled until BOTH vault entries and the server's provider configuration
-- exist. A database scan can run without a worker, a phone, Vault or any network.
create function fieldrush_private.ops_dispatch()
returns void language plpgsql security definer set search_path='' as $$
declare endpoint text; secret text;
begin
  if not exists(select 1 from fieldrush_private.ops_messages where sms_status in ('QUEUED','ACCEPTED')
      and sms_next_at<=now()) then return; end if;
  select decrypted_secret into endpoint from vault.decrypted_secrets where name='fieldrush_ops_dispatch_url';
  if endpoint is null or endpoint not in ('https://ops-staging.field.bh/api/referee/ops/dispatch',
      'https://field-ops-production.vercel.app/api/referee/ops/dispatch','https://ops.field.bh/api/referee/ops/dispatch')
    then return; end if;
  select decrypted_secret into secret from vault.decrypted_secrets where name='fieldrush_ops_dispatch_secret';
  if secret is null or length(secret) not between 32 and 256 or secret !~ '^[!-~]+$' then return; end if;
  perform net.http_post(url:=endpoint,body:='{}'::jsonb,
    headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||secret),
    timeout_milliseconds:=45000);
end $$;

revoke all on function fieldrush_private.ops_label(fieldrush_private.ops_games),
  fieldrush_private.ops_notify(fieldrush_private.ops_games,uuid,text,text,text,uuid),
  fieldrush_private.ops_require(uuid,boolean),fieldrush_private.ops_check_conflicts(fieldrush_private.ops_games,uuid,text),
  fieldrush_private.ops_game_changed(),fieldrush_private.ops_review_changed(),fieldrush_private.ops_observe_recording(),
  fieldrush_private.ops_issue(fieldrush_private.ops_games,text,text,boolean,interval),
  fieldrush_private.ops_scan(),fieldrush_private.ops_dispatch() from public,anon,authenticated,service_role;
revoke all on function public.ops_assign(uuid,text,uuid,uuid,text,uuid,text,boolean),public.ops_inbox(uuid),
  public.ops_action(uuid,text,uuid,text,text),public.ops_monitor(uuid),public.ops_sms_claim(),
  public.ops_sms_finish(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.ops_assign(uuid,text,uuid,uuid,text,uuid,text,boolean),public.ops_inbox(uuid),
  public.ops_action(uuid,text,uuid,text,text),public.ops_monitor(uuid),public.ops_sms_claim(),
  public.ops_sms_finish(uuid,uuid,text,text) to service_role;

select cron.schedule('fieldrush-ops-monitor','15 seconds','select fieldrush_private.ops_scan();');
select cron.schedule('fieldrush-ops-sms','* * * * *','select fieldrush_private.ops_dispatch();');
notify pgrst,'reload schema';
