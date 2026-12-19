-- Bind a synthetic staff login separately from the historical operational key.
-- This temporary fixture helper never converts the existing player Auth user.
create function pg_temp.bind_staff_login_for_verification(staff_id uuid)
returns uuid language plpgsql as $$
declare login uuid:=gen_random_uuid(); address text:=login::text||'@staff-fixture.example';
begin
  insert into auth.users(id,email,email_confirmed_at,raw_app_meta_data)
    values(login,address,now(),'{"fieldrush_account_type":"staff"}'::jsonb);
  update public.referee_profiles set auth_user_id=login,email=address where profile_id=staff_id;
  if not found then raise exception 'The exact synthetic staff fixture was not found.'; end if;
  return login;
end$$;

-- Run only in the disposable full-schema migration harness, inside rollback.
-- Actual onboarding, roles, booking triggers, assignment, and START functions.
select set_config('request.jwt.claim.role','service_role',true);
select set_config('field.match_resolution_control_plane','on',true);
create temporary table assignment_checks(label text);
create function pg_temp.assignment_expect(ok boolean,label text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception 'Season 0 assignment: %',label; end if;
insert into assignment_checks values(label); end $$;
create function pg_temp.assignment_reject(sql text,expected text) returns void language plpgsql as $$
declare rejected boolean:=false;
begin begin execute sql; exception when others then
  if position(expected in sqlerrm)=0 then raise; end if; rejected:=true; end;
  perform pg_temp.assignment_expect(rejected,'rejected: '||expected);
end $$;
create sequence pg_temp.assignment_person;
create sequence pg_temp.assignment_game_number;
-- Reproduce the roster the referee actually reviewed. The RPC should reject
-- a stale selection even when the two players being moved did not change.
create function pg_temp.swap_snapshot(game uuid) returns jsonb language sql as $$
  select jsonb_object_agg(b.profile_id,jsonb_build_object(
    'booking_id',b.id,'team',b.team,'role',b.role,'checked_in',a.checked_in_at is not null))
  from public.open_queue_bookings b left join public.current_match_attendance_records a
    on a.booking_id=b.id and a.match_kind='SOLO' and a.open_queue_game_id=b.game_id and a.profile_id=b.profile_id
  where b.game_id=game and b.status='CONFIRMED';
$$;
create function pg_temp.reject_swap(actor uuid,game uuid,moves jsonb,roster jsonb,expected text) returns void language sql as $$
  select pg_temp.assignment_reject(format(
    'select public.referee_swap_season_zero_match(%L,%L,%L,%L::jsonb,''Attendance change'',%L::jsonb)',
    actor,game,gen_random_uuid(),moves,roster),expected);
$$;
create function pg_temp.assignment_player() returns uuid language plpgsql as $$
declare player uuid:=gen_random_uuid(); n bigint:=nextval('pg_temp.assignment_person'); previous_sub text:=current_setting('request.jwt.claim.sub',true);
begin
  insert into auth.users(id,phone,phone_confirmed_at) values(player,'1555777'||lpad(n::text,4,'0'),now());
  perform set_config('request.jwt.claim.sub',player::text,true);
  perform public.complete_fieldrush_onboarding(jsonb_build_object('first_name','Assignment','last_name','Player',
    'username','assign_'||n,'date_of_birth','2000-01-01','email','assign_'||n||'@example.test','skill_assessment','not_sure'),'fieldrush-v1','fieldrush-v1');
  perform set_config('request.jwt.claim.sub',coalesce(previous_sub,''),true);
  return player;
end $$;
create function pg_temp.assignment_game(n integer,future_game boolean default false,defenders_per_side integer default 2) returns uuid language plpgsql as $$
declare game uuid; player uuid; i integer; kickoff timestamptz:=date_trunc('minute',now())+
  case when future_game then interval '14 days' else interval '0' end-interval '1 minute'*nextval('pg_temp.assignment_game_number');
begin
  -- Keep this regression on the historical five-per-side participation policy.
  insert into public.open_queue_games(status,venue,starts_at,ends_at,price_fils,defender_capacity,attacker_capacity,participation_rules_version)
    values('OPEN','Isolated partial assignment',kickoff,kickoff+interval '1 hour',0,defenders_per_side*2,12-defenders_per_side*2,'s0-standard-v1') returning id into game;
  for i in 1..n loop
    player:=pg_temp.assignment_player();
    insert into public.open_queue_bookings(game_id,profile_id,role,status,amount_paid_fils,base_amount_fils,payment_method)
      values(game,player,case when i<=2 then 'GK' when i<=2+defenders_per_side*2 then 'DEF' else 'ATT' end,'CONFIRMED',0,0,'FREE');
  end loop;
  return game;
end $$;
do $$
declare admin_id uuid:=pg_temp.assignment_player(); outsider uuid:=pg_temp.assignment_player(); game uuid; n integer;
  request uuid; response jsonb; again jsonb; participants jsonb; player uuid; party uuid; owner uuid; other uuid; swap_player uuid; old_roster jsonb;
begin
  insert into public.referee_profiles(profile_id,display_name,phone,role,is_active)
    values(admin_id,'Assignment admin','+15557770001','admin',true);
  perform pg_temp.bind_staff_login_for_verification(admin_id);
  -- The fresh migration's first reliability policy starts at this instant.
  -- Add rollback-only historical evidence for these already-due fixtures;
  -- retain every immutable-policy trigger and the actual snapshotted config.
  insert into public.reliability_policy_versions(version,state,effective_from,config,summary,published_at,published_by)
    select (select max(version)+1 from public.reliability_policy_versions),'PUBLISHED',
      date_trunc('day',(now()-interval '1 day') at time zone 'Asia/Bahrain') at time zone 'Asia/Bahrain',
      config,'Isolated policy evidence for actual kickoff regression.',now(),admin_id
      from public.reliability_policy_versions order by version limit 1;
  perform public.admin_set_season_zero_policy(admin_id,true,'Isolated assignment verification only.');
  for n in 10..14 loop
    game:=pg_temp.assignment_game(n); request:=gen_random_uuid();
    perform pg_temp.assignment_expect((select rating_policy_id='field-sr-season0-v2' and teams_assigned_at is null from public.open_queue_games where id=game),'v2 bookings do not silently auto-assign '||n);
    response:=public.referee_assign_season_zero_teams(admin_id,game,request);
    perform pg_temp.assignment_expect(response->>'action'='ASSIGN' and jsonb_array_length(response->'roster')=n,'response roster '||n);
    perform pg_temp.assignment_expect((select min(c)>=5 and max(c)<=7 and max(c)-min(c)<=1 from
      (select count(*) c from public.open_queue_bookings where game_id=game and status='CONFIRMED' group by team) counts),'actual side counts '||n);
    perform pg_temp.assignment_expect(not exists(select 1 from public.open_queue_bookings where game_id=game and (team is null or rating_at_team_assignment<>1000 or played)),'snapshot only, no invented participation '||n);
    perform pg_temp.assignment_expect(not exists(select 1 from public.open_queue_bookings where game_id=game group by team,role
      having count(*)>case role when 'GK' then 1 when 'DEF' then 2 when 'MID' then 0 else 4 end),'saved formation caps '||n);
    again:=public.referee_assign_season_zero_teams(admin_id,game,request);
    perform pg_temp.assignment_expect(again=response,'assignment idempotency '||n);
    perform public.assign_open_queue_teams(game);
    perform pg_temp.assignment_expect((select jsonb_agg(jsonb_build_object('booking_id',id,'profile_id',profile_id,'team',team,'role',role,'rating_at_team_assignment',rating_at_team_assignment) order by profile_id)
      from public.open_queue_bookings where game_id=game)=response->'roster','legacy read callback preserves explicit teams '||n);
    perform pg_temp.assignment_reject(format('select public.referee_assign_season_zero_teams(%L,%L,%L)',admin_id,game,gen_random_uuid()),'unassigned Season 0');
    perform public.ensure_match_attendance_records('SOLO',game);
    update public.match_attendance_records set checked_in_at=clock_timestamp(),check_in_timing='EARLY' where open_queue_game_id=game;
    select jsonb_agg(profile_id) into participants from public.open_queue_bookings where game_id=game;
    perform public.referee_season_zero_action(admin_id,game,gen_random_uuid(),0,jsonb_build_object('action','START','participant_ids',participants));
    perform pg_temp.assignment_expect((select jsonb_array_length(observed_roster)=n from fieldrush_rating_private.season_zero_matches where game_id=game),'actual START with partial roster '||n);
    perform pg_temp.assignment_reject(format('update public.open_queue_bookings set status=''CANCELLED'' where id=(select id from public.open_queue_bookings where game_id=%L limit 1)',game),'After kickoff');
  end loop;
  game:=pg_temp.assignment_game(10);
  perform pg_temp.assignment_reject(format('select public.referee_assign_season_zero_teams(%L,%L,%L)',outsider,game,gen_random_uuid()),'not assigned to you');
  response:=public.referee_assign_season_zero_teams(admin_id,game,gen_random_uuid());
  old_roster:=response->'roster';
  player:=pg_temp.assignment_player();
  insert into public.open_queue_bookings(game_id,profile_id,role,status,amount_paid_fils,base_amount_fils,payment_method)
    values(game,player,'ATT','CONFIRMED',0,0,'FREE');
  perform pg_temp.assignment_expect((select teams_assigned_at is null from public.open_queue_games where id=game)
    and not exists(select 1 from jsonb_array_elements(old_roster) p join public.open_queue_bookings b on b.id=(p->>'booking_id')::uuid
      where b.team is distinct from p->>'team'),'late booking invalidates stamp but preserves every revealed team');
  perform public.referee_assign_season_zero_teams(admin_id,game,gen_random_uuid());
  update public.open_queue_bookings set status='CANCELLED' where game_id=game and profile_id=player;
  perform pg_temp.assignment_expect((select teams_assigned_at is null from public.open_queue_games where id=game)
    and not exists(select 1 from jsonb_array_elements(old_roster) p join public.open_queue_bookings b on b.id=(p->>'booking_id')::uuid
      where b.team is distinct from p->>'team'),'prestart cancellation preserves every remaining revealed team');
  response:=public.referee_assign_season_zero_teams(admin_id,game,gen_random_uuid());
  perform pg_temp.assignment_expect(jsonb_array_length(response->'roster')=10,'reassignment after cancellation uses the current original roster');
  game:=pg_temp.assignment_game(9);
  perform pg_temp.assignment_reject(format('select public.referee_assign_season_zero_teams(%L,%L,%L)',admin_id,game,gen_random_uuid()),'ten to fourteen');
  game:=pg_temp.assignment_game(10,true);
  perform pg_temp.assignment_reject(format('select public.referee_assign_season_zero_teams(%L,%L,%L)',admin_id,game,gen_random_uuid()),'24 hours');
  game:=pg_temp.assignment_game(10);
  select profile_id into owner from public.open_queue_bookings where game_id=game and role='GK' order by id limit 1;
  select profile_id into other from public.open_queue_bookings where game_id=game and role='GK' and profile_id<>owner;
  insert into public.open_queue_parties(game_id,owner_profile_id) values(game,owner) returning id into party;
  insert into public.open_queue_party_members(party_id,game_id,profile_id,status,invited_by,responded_at,joined_at)
    values(party,game,owner,'ACCEPTED',owner,now(),now()),(party,game,other,'ACCEPTED',owner,now(),now());
  perform pg_temp.assignment_reject(format('select public.referee_assign_season_zero_teams(%L,%L,%L)',admin_id,game,gen_random_uuid()),'roles and accepted parties');
  update public.open_queue_party_members set status='LEFT',ended_at=now() where party_id=party and profile_id=other;
  select profile_id into other from public.open_queue_bookings where game_id=game and role='ATT' order by id limit 1;
  insert into public.open_queue_party_members(party_id,game_id,profile_id,status,invited_by,responded_at,joined_at)
    values(party,game,other,'ACCEPTED',owner,now(),now());
  perform public.referee_assign_season_zero_teams(admin_id,game,gen_random_uuid());
  perform pg_temp.assignment_expect((select count(distinct team)=1 from public.open_queue_bookings where game_id=game and profile_id in(owner,other)),'accepted party remains together');
  update public.open_queue_party_members set status='LEFT',ended_at=now() where party_id=party and profile_id=other;
  perform pg_temp.assignment_expect((select teams_assigned_at is null from public.open_queue_games where id=game),'accepted party changes invalidate a prestart assignment');
  -- A new party spanning retained sides cannot silently move present players.
  game:=pg_temp.assignment_game(10);
  perform public.referee_assign_season_zero_teams(admin_id,game,gen_random_uuid());
  select profile_id into owner from public.open_queue_bookings where game_id=game and role='ATT' and team='WHITE' order by id limit 1;
  select profile_id into swap_player from public.open_queue_bookings where game_id=game and role='ATT' and team='WHITE' and profile_id<>owner;
  select profile_id into other from public.open_queue_bookings where game_id=game and role='ATT' and team='BLACK' order by id limit 1;
  insert into public.open_queue_parties(game_id,owner_profile_id) values(game,owner) returning id into party;
  insert into public.open_queue_party_members(party_id,game_id,profile_id,status,invited_by,responded_at,joined_at)
    values(party,game,owner,'ACCEPTED',owner,now(),now()),(party,game,other,'ACCEPTED',owner,now(),now());
  perform pg_temp.assignment_expect((select teams_assigned_at is null from public.open_queue_games where id=game)
    and (select count(distinct team)=2 from public.open_queue_bookings where game_id=game and profile_id in(owner,other)),
    'party change keeps old teams as consent constraints');
  perform pg_temp.assignment_reject(format('select public.referee_assign_season_zero_teams(%L,%L,%L)',admin_id,game,gen_random_uuid()),'Use consented rebalance');
  perform public.ensure_match_attendance_records('SOLO',game);
  update public.match_attendance_records set checked_in_at=clock_timestamp() where open_queue_game_id=game;
  participants:=jsonb_build_array(jsonb_build_object('profile_id',other,'to_team','WHITE','consented',false),
    jsonb_build_object('profile_id',swap_player,'to_team','BLACK','consented',true));
  perform pg_temp.assignment_reject(format('select public.referee_rebalance_season_zero_match(%L,%L,%L,%L::jsonb,%L)',
    admin_id,game,gen_random_uuid(),participants,'Restore compatible accepted party with consent.'),'present player must agree');
  participants:=jsonb_set(participants,'{0,consented}','true');
  perform public.referee_rebalance_season_zero_match(admin_id,game,gen_random_uuid(),participants,'Restore compatible accepted party with consent.');
  perform pg_temp.assignment_expect((select teams_assigned_at is not null from public.open_queue_games where id=game)
    and (select count(distinct team)=1 from public.open_queue_bookings where game_id=game and profile_id in(owner,other)),
    'consented rebalance repairs and restamps stale assignment');
  select jsonb_object_agg(profile_id::text,team) into old_roster from public.open_queue_bookings where game_id=game;
  perform public.assign_open_queue_teams(game);
  perform pg_temp.assignment_expect((select jsonb_object_agg(profile_id::text,team)=old_roster from public.open_queue_bookings where game_id=game),
    'automatic callback never rewrites consented repaired teams');
  game:=pg_temp.assignment_game(12,false,0);
  response:=public.referee_assign_season_zero_teams(admin_id,game,gen_random_uuid());
  perform pg_temp.assignment_expect(not exists(select 1 from public.open_queue_bookings where game_id=game and role='DEF')
    and (select min(c)=6 and max(c)=6 from(select count(*) c from public.open_queue_bookings where game_id=game group by team) t),
    'saved1/0/6 formation assigns partial6v6 without hardcoded defender counts');
  game:=pg_temp.assignment_game(14,false,3);
  update public.fieldrush_player_rating_tracks r set skill_rating=case when rating_track='GOALKEEPER' then -100 else 1000000 end
    where profile_id in(select profile_id from public.open_queue_bookings where game_id=game and role='GK');
  perform public.assign_open_queue_teams(game);
  perform pg_temp.assignment_expect((select teams_assigned_at is not null from public.open_queue_games where id=game),
    'initial full14 uses the unchanged automatic timed optimizer');
  perform pg_temp.assignment_expect((select bool_and(c=3) from(select count(*) c from public.open_queue_bookings where game_id=game and role='DEF' group by team)t),
    'saved1/3/3 formation preserves three defenders per full side');
  perform pg_temp.assignment_expect((select bool_and(rating_at_team_assignment=-100) from public.open_queue_bookings where game_id=game and role='GK')
    and (select match_average_sr=round((12*1000-200)::numeric/14,2) from public.open_queue_games where id=game),
    'automatic assignment retains signed booked-role SR and ignores unused outfield pool');
  game:=pg_temp.assignment_game(14,true);
  perform public.assign_open_queue_teams(game);
  perform pg_temp.assignment_expect((select teams_assigned_at is null from public.open_queue_games where id=game),
    'automatic full14 reveal still obeys existing policy time');
  perform pg_temp.assignment_expect(not has_function_privilege('authenticated','public.referee_assign_season_zero_teams(uuid,uuid,uuid)','EXECUTE')
    and not has_function_privilege('anon','public.referee_assign_season_zero_teams(uuid,uuid,uuid)','EXECUTE')
    and has_function_privilege('service_role','public.referee_assign_season_zero_teams(uuid,uuid,uuid)','EXECUTE'),'assignment RPC service-only');
  perform pg_temp.assignment_expect(position('where singleton for share' in pg_get_functiondef('fieldrush_rating_private.pin_solo_rating_policy()'::regprocedure))>0
    and position('perform fieldrush_rating_private.lock_season_zero_sr()' in pg_get_functiondef('fieldrush_rating_private.pin_solo_rating_policy()'::regprocedure))=0,
    'policy pin shares the activation row without reversing season/SR-global lock order');
  perform pg_temp.assignment_expect((select count(*)>0 from public.admin_audit_events where action='SOLO_SR_TEAMS_ASSIGNED'),'assignment actor and original roster audited');
  perform pg_temp.assignment_expect(not has_function_privilege('service_role','public.assign_open_queue_teams_before_season_zero(uuid)','EXECUTE'),'legacy assignment alias is not a policy bypass');
  perform pg_temp.assignment_expect(position('pg_try_advisory_xact_lock' in pg_get_functiondef('fieldrush_rating_private.invalidate_season_zero_assignment(uuid)'::regprocedure))
    <position('for update' in pg_get_functiondef('fieldrush_rating_private.invalidate_season_zero_assignment(uuid)'::regprocedure)),
    'party-trigger invalidation obtains nonblocking global lock before game row lock');

  -- Both teams are fully booked. Two White players have yet to arrive.
  -- A missing defender can trade places with a present Black attacker.
  declare
    swap_rpc regprocedure:='public.referee_swap_season_zero_match(uuid,uuid,uuid,jsonb,text,jsonb)'::regprocedure;
    white_def uuid; white_att uuid; white_keeper uuid; black_att uuid; black_def uuid;
    moves jsonb; roster jsonb; saved jsonb;
  begin
    perform pg_temp.assignment_expect(has_function_privilege('service_role',swap_rpc,'EXECUTE')
      and not has_function_privilege('anon',swap_rpc,'EXECUTE')
      and not has_function_privilege('authenticated',swap_rpc,'EXECUTE'),'swap RPC is staff-server only');
    game:=pg_temp.assignment_game(14);
    perform public.referee_assign_season_zero_teams(admin_id,game,gen_random_uuid());
    select profile_id into white_def from public.open_queue_bookings where game_id=game and team='WHITE' and role='DEF' limit 1;
    select profile_id into white_att from public.open_queue_bookings where game_id=game and team='WHITE' and role='ATT' limit 1;
    select profile_id into white_keeper from public.open_queue_bookings where game_id=game and team='WHITE' and role='GK';
    select profile_id into black_att from public.open_queue_bookings where game_id=game and team='BLACK' and role='ATT' limit 1;
    select profile_id into black_def from public.open_queue_bookings where game_id=game and team='BLACK' and role='DEF' limit 1;
    update public.fieldrush_player_rating_tracks set skill_rating=1200 where profile_id=white_def and rating_track='OUTFIELD';
    insert into public.open_queue_parties(game_id,owner_profile_id) values(game,black_def) returning id into party;
    insert into public.open_queue_party_members(party_id,game_id,profile_id,status,invited_by,responded_at,joined_at)
      select party,game,profile_id,'ACCEPTED',black_def,now(),now()
        from public.open_queue_bookings where game_id=game and team='BLACK' and role='DEF';
    perform public.referee_assign_season_zero_teams(admin_id,game,gen_random_uuid());
    perform public.ensure_match_attendance_records('SOLO',game);
    update public.match_attendance_records a set checked_in_at=clock_timestamp(),check_in_timing='EARLY'
      from public.open_queue_bookings b where b.id=a.booking_id and b.game_id=game and b.profile_id not in(white_def,white_att);
    perform fieldrush_private.observe_player_game_notice(game);
    roster:=pg_temp.swap_snapshot(game);
    moves:=jsonb_build_array(jsonb_build_object('profile_id',white_def,'to_team','BLACK','consented',false),
      jsonb_build_object('profile_id',black_att,'to_team','WHITE','consented',true));
    -- A third player's arrival and its revocation both invalidate reviews
    -- based on the preceding attendance state, even with unchanged teams.
    perform fieldrush_rating_private.referee_apply_solo_arrival(admin_id,game,white_att,clock_timestamp(),'Player arrived at the pitch.');
    saved:=pg_temp.swap_snapshot(game);
    perform pg_temp.reject_swap(admin_id,game,moves,roster,'roster or check-ins changed');
    perform fieldrush_rating_private.referee_apply_solo_arrival(admin_id,game,white_att,null,'Referee corrected an accidental check-in.');
    perform pg_temp.reject_swap(admin_id,game,moves,saved,'roster or check-ins changed');
    perform pg_temp.assignment_expect(pg_temp.swap_snapshot(game)=roster,'arrival correction restores the reviewed attendance');
    perform pg_temp.reject_swap(outsider,game,moves,roster,'not assigned');
    perform pg_temp.reject_swap(admin_id,game,moves,jsonb_set(roster,array[white_att::text,'checked_in'],'true'),'roster or check-ins changed');
    perform pg_temp.reject_swap(admin_id,game,moves,roster-white_att::text,'roster or check-ins changed');
    perform pg_temp.reject_swap(admin_id,game,moves-0,roster,'White is full');
    perform pg_temp.reject_swap(admin_id,game,jsonb_set(moves,'{1,consented}','false'),roster,'must agree');
    perform pg_temp.reject_swap(admin_id,game,jsonb_set(jsonb_set(moves,'{0,profile_id}',to_jsonb(white_keeper)),
      '{0,consented}','true'),roster,'Keepers can only swap with keepers');
    perform pg_temp.reject_swap(admin_id,game,jsonb_set(moves,'{1,profile_id}',to_jsonb(black_def)),roster,'parties must stay together');
    perform pg_temp.assignment_reject(format(
      'select public.referee_rebalance_season_zero_match(%L,%L,%L,%L::jsonb,''Legacy client'')',
      admin_id,game,gen_random_uuid(),moves),'position quotas');
    perform pg_temp.assignment_expect(pg_temp.swap_snapshot(game)=roster
      and not exists(select 1 from public.admin_audit_events where entity_id=game and action='SOLO_SR_PREKICKOFF_REBALANCE'),
      'invalid swaps leave attendance, bookings and history intact');

    request:=gen_random_uuid();
    response:=public.referee_swap_season_zero_match(admin_id,game,request,moves,'Attendance change',roster);
    saved:=pg_temp.swap_snapshot(game);
    perform pg_temp.assignment_expect(saved=jsonb_set(jsonb_set(roster,array[white_def::text,'team'],'"BLACK"'),
      array[black_att::text,'team'],'"WHITE"'),'only the selected teams change, preserving booked roles and actual attendance');
    perform pg_temp.assignment_expect((select count(*)=2 and bool_and(booked=7 and present=6 and keepers=1)
      from (select b.team,count(*) booked,count(a.checked_in_at) present,count(*) filter(where b.role='GK') keepers
        from public.open_queue_bookings b left join public.current_match_attendance_records a on a.booking_id=b.id
        where b.game_id=game group by b.team) t),'5v7 arrivals become 6v6 with both full rosters intact');
    perform pg_temp.assignment_expect(response->'moves' @> jsonb_build_array(
      jsonb_build_object('profile_id',white_def,'consented',false,'checked_in',false),
      jsonb_build_object('profile_id',black_att,'consented',true,'checked_in',true)),
      'no fabricated agreement for the absent player');
    perform pg_temp.assignment_expect((response#>>'{projected_booked_strengths,BLACK}')::numeric>1000
      and (response#>>'{projected_present_strengths,BLACK}')::numeric=1000,
      'the transferred absent defender does not skew present-player strength');
    again:=public.referee_swap_season_zero_match(admin_id,game,request,moves,'Attendance change',roster);
    perform fieldrush_private.observe_player_game_notice(game);
    perform pg_temp.assignment_expect(response=again and (select count(*)=1 from public.admin_audit_events
      where entity_id=game and action='SOLO_SR_PREKICKOFF_REBALANCE'),'retry returns the first result without duplicate audit');
    perform pg_temp.assignment_expect((select count(*)=2 and count(distinct recipient_profile_id)=2
      and bool_and(recipient_profile_id in(white_def,black_att)) from public.notifications
      where related_entity_id=game and type='SOLO_TEAM_CHANGED'),'only moved players receive team changes, exactly once');
    perform pg_temp.reject_swap(admin_id,game,moves,roster,'roster or check-ins changed');
    select jsonb_agg(b.profile_id) into participants from public.open_queue_bookings b
      join public.current_match_attendance_records a on a.booking_id=b.id where b.game_id=game and a.checked_in_at is not null;
    perform public.referee_season_zero_action(admin_id,game,gen_random_uuid(),0,
      jsonb_build_object('action','START','participant_ids',participants));
    perform pg_temp.assignment_expect((select observed_roster @> jsonb_build_array(
      jsonb_build_object('id',white_def,'team','B','booked_role','DEF','initial_active',false),
      jsonb_build_object('id',black_att,'team','A','booked_role','ATT','initial_active',true))
      from fieldrush_rating_private.season_zero_matches where game_id=game),'kickoff freezes the swapped teams and real starters');
    perform pg_temp.reject_swap(admin_id,game,moves,saved,'before actual kickoff');

    -- A later cancellation invalidates the stamp. The replacement must fit the
    -- remaining side without undoing an earlier, deliberate outfield swap.
    game:=pg_temp.assignment_game(14);
    perform public.referee_assign_season_zero_teams(admin_id,game,gen_random_uuid());
    select jsonb_agg(jsonb_build_object('profile_id',profile_id,'to_team',case team when 'WHITE' then 'BLACK' else 'WHITE' end,
      'consented',false)) into moves from (select distinct on (team) team,profile_id from public.open_queue_bookings
      where game_id=game and ((team='WHITE' and role='DEF') or (team='BLACK' and role='ATT')) order by team,id) picked;
    -- Initial placement must not acquire the outfield exception by itself.
    update public.open_queue_bookings set team=null where game_id=game and profile_id in
      (select (m->>'profile_id')::uuid from jsonb_array_elements(moves) m);
    perform pg_temp.reject_swap(admin_id,game,moves,pg_temp.swap_snapshot(game),'position quotas');
    update public.open_queue_bookings set team=case role when 'DEF' then 'WHITE' else 'BLACK' end
      where game_id=game and team is null;
    perform public.referee_swap_season_zero_match(admin_id,game,gen_random_uuid(),moves,'Balance teams',pg_temp.swap_snapshot(game));
    update public.open_queue_bookings set status='CANCELLED' where id=(select id from public.open_queue_bookings
      where game_id=game and team='BLACK' and role='ATT' limit 1);
    saved:=pg_temp.swap_snapshot(game);
    player:=pg_temp.assignment_player();
    insert into public.open_queue_bookings(game_id,profile_id,role,status,amount_paid_fils,base_amount_fils,payment_method)
      values(game,player,'ATT','CONFIRMED',0,0,'FREE');
    perform public.referee_assign_season_zero_teams(admin_id,game,gen_random_uuid());
    perform pg_temp.assignment_expect(pg_temp.swap_snapshot(game)-player::text=saved
      and (select team='BLACK' and role='ATT' from public.open_queue_bookings where game_id=game and profile_id=player),
      'late replacement preserves every retained assignment after a cross-position swap');

    -- A keeper vacancy cannot be used to bypass the keeper pairing rule,
    -- or occupied by a seventh outfielder. A newly booked keeper can fill it.
    update public.open_queue_bookings set status='CANCELLED' where game_id=game and team='BLACK' and role='GK';
    roster:=pg_temp.swap_snapshot(game);
    select profile_id into white_keeper from public.open_queue_bookings where game_id=game and team='WHITE' and role='GK';
    moves:=jsonb_build_array(jsonb_build_object('profile_id',white_keeper,'to_team','BLACK','consented',false));
    perform pg_temp.reject_swap(admin_id,game,moves,roster,'Keepers can only swap with keepers');
    select profile_id into white_att from public.open_queue_bookings where game_id=game and team='WHITE' and role='ATT' limit 1;
    perform pg_temp.reject_swap(admin_id,game,jsonb_set(moves,'{0,profile_id}',to_jsonb(white_att)),roster,'Leave a goalkeeper spot');
    player:=pg_temp.assignment_player();
    insert into public.open_queue_bookings(game_id,profile_id,role,status,amount_paid_fils,base_amount_fils,payment_method)
      values(game,player,'GK','CONFIRMED',0,0,'FREE');
    perform public.referee_swap_season_zero_match(admin_id,game,gen_random_uuid(),
      jsonb_set(moves,'{0,profile_id}',to_jsonb(player)),'New goalkeeper',pg_temp.swap_snapshot(game));
    perform pg_temp.assignment_expect(pg_temp.swap_snapshot(game)-player::text=roster and
      (select team='BLACK' from public.open_queue_bookings where game_id=game and profile_id=player),
      'placing a new goalkeeper preserves all existing assignments');

    -- Outfield transfers into a genuine vacant slot are still permitted.
    update public.open_queue_bookings set status='CANCELLED' where game_id=game and profile_id=white_att;
    select profile_id into black_def from public.open_queue_bookings where game_id=game and team='BLACK' and role='DEF' limit 1;
    moves:=jsonb_build_array(jsonb_build_object('profile_id',black_def,'to_team','WHITE','consented',false));
    perform public.referee_swap_season_zero_match(admin_id,game,gen_random_uuid(),moves,'Balance teams',pg_temp.swap_snapshot(game));
    perform pg_temp.assignment_expect((select count(*) filter(where team='WHITE')=7 and count(*) filter(where team='BLACK')=6
      from public.open_queue_bookings where game_id=game and status='CONFIRMED'),'one-way move into an actual vacancy');
  end;
end $$;
select count(*) as verified_assignment_checks from assignment_checks;
