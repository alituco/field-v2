-- Caller wraps in BEGIN / ROLLBACK on a disposable full schema. Synthetic
-- device bindings only. Nothing calls the dispatch worker or a provider.
set local client_min_messages=warning;
select set_config('request.jwt.claim.role','service_role',true);
select set_config('field.match_resolution_control_plane','on',true);

create function pg_temp.push_check(ok boolean,label text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception 'Optional player push: %',label; end if; end;
$$;
create function pg_temp.push_person(i integer) returns uuid language plpgsql as $$
declare player uuid:=gen_random_uuid();
begin
  insert into auth.users(id,phone,phone_confirmed_at) values(player,'1555230100'||i,now());
  perform set_config('request.jwt.claim.sub',player::text,true);
  perform public.complete_fieldrush_onboarding(jsonb_build_object('first_name','Alert','last_name','Tester',
    'username','alert_tester_'||i,'date_of_birth','2000-01-01','email','alert_tester_'||i||'@example.test',
    'skill_assessment','not_sure'),'fieldrush-v1','fieldrush-v1');
  return player;
end $$;
create function pg_temp.push_payload(notice uuid) returns jsonb language plpgsql as $$
declare d fieldrush_private.push_deliveries%rowtype;
begin
  select * into strict d from fieldrush_private.push_deliveries where notification_id=notice;
  if d.status='PENDING' then
    perform public.claim_push_deliveries(50,gen_random_uuid());
    select * into strict d from fieldrush_private.push_deliveries where notification_id=notice;
  end if;
  return public.get_push_delivery_payload(d.id,d.claim_id);
end $$;

do $verify$
declare
  staff uuid:=gen_random_uuid(); login uuid:=gen_random_uuid(); address text:=login||'@staff-fixture.example';
  bh uuid:=pg_temp.push_person(1); az uuid:=pg_temp.push_person(2); off_user uuid:=pg_temp.push_person(3);
  news uuid:=gen_random_uuid(); expiry timestamptz:=clock_timestamp()+interval '4 hours';
  result jsonb; notice uuid; raw uuid; old_event uuid; payload jsonb; rejected boolean:=false;
  prefs jsonb:='{"game_reminders":false,"clan_callups":true,"party_invites":true,
    "ladder_moves":true,"replays_ready":true,"news_and_offers":false,"open_spots":false}';
begin
  perform pg_temp.push_check(not has_function_privilege('anon','public.opt_in_signup_notifications(uuid,boolean,boolean,boolean)','execute')
    and has_function_privilege('authenticated','public.opt_in_signup_notifications(uuid,boolean,boolean,boolean)','execute')
    and not has_function_privilege('authenticated','public.admin_publish_fieldrush_news(uuid,uuid,text,text,text,timestamptz,boolean,text)','execute')
    and to_regprocedure('public.admin_publish_fieldrush_news(uuid,uuid,text,text,text,timestamptz,boolean)') is null,
    'no implicit audience, anonymous consent or player publication');
  perform public.configure_push_delivery('fieldrush-1cfe5',true);
  insert into auth.users(id,email,email_confirmed_at,raw_app_meta_data)
    values(login,address,now(),'{"fieldrush_account_type":"staff"}');
  insert into public.referee_profiles(profile_id,auth_user_id,email,display_name,role,is_active)
    values(staff,login,address,'News staff fixture','admin',true);
  begin perform public.opt_in_signup_notifications(az,true,true,true);
  exception when insufficient_privilege then rejected:=true; end;
  perform pg_temp.push_check(rejected,'stale account cannot grant consent on the next account');
  perform public.set_my_fieldrush_city('bahrain');
  perform public.opt_in_signup_notifications(off_user,false,false,false);
  result:=public.opt_in_signup_notifications(off_user,true,true,true);
  perform pg_temp.push_check(result#>>'{notifications,news_and_offers}'='false'
    and result#>>'{notifications,replays_ready}'='false' and result#>>'{notifications,open_spots}'='false',
    'retry cannot override earlier decision');
  perform set_config('request.jwt.claim.sub',az::text,true);
  perform public.opt_in_signup_notifications(az,false,false,true);
  perform set_config('request.jwt.claim.sub',bh::text,true);
  perform public.set_my_fieldrush_city('bahrain');
  perform set_config('request.jwt.claim.role','authenticated',true);
  set local role authenticated;
  result:=public.opt_in_signup_notifications(bh,true,true,true);
  perform pg_temp.push_check(result#>>'{notifications,news_and_offers}'='true'
    and result#>>'{notifications,replays_ready}'='true' and result#>>'{notifications,open_spots}'='true'
    and result#>>'{notifications,game_reminders}'='true','explicit signup choices retain normal defaults');
  reset role;
  perform set_config('request.jwt.claim.role','service_role',true);
  perform public.register_my_push_device(gen_random_uuid(),1,'optional-notification-test-binding-1','ios','fieldrush-1cfe5');

  rejected:=false;
  begin perform public.admin_publish_fieldrush_news(staff,news,'Saturday game','Open Fixtures to join.',
    'Staff-only fixture reason',expiry,true,null); exception when invalid_parameter_value then rejected:=true; end;
  perform pg_temp.push_check(rejected,'missing audience rejected');
  rejected:=false;
  begin perform public.admin_publish_fieldrush_news(az,news,'Saturday game','Open Fixtures to join.',
    'Staff-only fixture reason',expiry,true,'bahrain'); exception when insufficient_privilege then rejected:=true; end;
  perform pg_temp.push_check(rejected,'ordinary player identity cannot be an admin');
  update public.fieldrush_cities set active=false where id='bahrain';
  rejected:=false;
  begin perform public.admin_publish_fieldrush_news(staff,news,'Saturday game','Open Fixtures to join.',
    'Staff-only fixture reason',expiry,true,'bahrain'); exception when invalid_parameter_value then rejected:=true; end;
  perform pg_temp.push_check(rejected,'disabled city rejected before publication');
  update public.fieldrush_cities set active=true where id='bahrain';
  result:=public.admin_publish_fieldrush_news(staff,news,'Saturday game','Open Fixtures to join.',
    'Staff-only fixture reason',expiry,true,'bahrain');
  perform pg_temp.push_check(result->>'recipients'='1' and result->>'audience'='bahrain'
    and result->>'already_published'='false','only opted-in Bahrain player receives the campaign');
  result:=public.admin_publish_fieldrush_news(staff,news,'Saturday game','Open Fixtures to join.',
    'Staff-only fixture reason',expiry,true,'bahrain');
  perform pg_temp.push_check(result->>'already_published'='true','idempotent publication retry');
  rejected:=false;
  begin perform public.admin_publish_fieldrush_news(staff,news,'Saturday game','Open Fixtures to join.',
    'Staff-only fixture reason',expiry,true,'global'); exception when invalid_parameter_value then rejected:=true; end;
  perform pg_temp.push_check(rejected,'retry cannot broaden the original campaign');
  select id into strict notice from public.notifications where data->>'publication_id'=news::text;
  payload:=pg_temp.push_payload(notice);
  perform pg_temp.push_check(payload->>'notification_type'='NEWS_AND_OFFERS' and payload->>'title'='Saturday game'
    and payload->>'body'='Open Fixtures to join.' and (payload->>'expires_at')::timestamptz=expiry
    and payload::text not like '%Staff-only%' and not (payload ?| array['publication_id','recipient_id','audience']),
    'approved marketing copy only, exact expiry');
  -- A copy inserted directly, even with a genuine publication ID, is not a
  -- delivery authorization. Only receipts emitted by the publisher qualify.
  insert into public.notifications(recipient_profile_id,type,title,body,data)
    select bh,type,'Arbitrary title','Unapproved copy',data from public.notifications where id=notice returning id into raw;
  perform pg_temp.push_check(pg_temp.push_payload(raw) is null,'source ID alone never approves arbitrary phone copy');
  perform set_config('request.jwt.claim.role','authenticated',true);
  set local role authenticated;
  perform pg_temp.push_check(public.get_my_player_notification(notice)->>'id'=notice::text
    and exists(select 1 from public.notifications where id=notice),'Bahrain Activity and tap resolve');
  perform public.set_my_fieldrush_city('phoenix');
  perform pg_temp.push_check(public.get_my_player_notification(notice) is null
    and not exists(select 1 from public.notifications where id=notice),'switched city hides the old announcement');
  reset role;
  perform set_config('request.jwt.claim.role','service_role',true);
  perform pg_temp.push_check(pg_temp.push_payload(notice) is null,'switching cities before send suppresses queued publication');

  perform public.set_my_fieldrush_city('bahrain');
  news:=gen_random_uuid();
  result:=public.admin_publish_fieldrush_news(staff,news,'Global update','New games in Fixtures.',
    'Staff-only fixture reason',expiry,true,'global');
  perform pg_temp.push_check(result->>'recipients'='2','explicit global campaign reaches both opt-ins only');
  select id into strict notice from public.notifications where data->>'publication_id'=news::text and recipient_profile_id=bh;
  perform pg_temp.push_check(pg_temp.push_payload(notice)->>'title'='Global update','global publication reaches worker');
  perform public.update_my_notification_preferences(prefs);
  result:=public.opt_in_signup_notifications(bh,true,true,true);
  perform pg_temp.push_check(result#>>'{notifications,news_and_offers}'='false'
    and result#>>'{notifications,game_reminders}'='false' and result#>>'{notifications,open_spots}'='false',
    'stale signup retry cannot undo a later opt-out');
  perform public.update_my_notification_preferences(prefs||'{"news_and_offers":true}');
  perform pg_temp.push_check(pg_temp.push_payload(notice) is null,'re-enabling news cannot resurrect queued deliveries');

  perform public.set_my_fieldrush_city('phoenix');
  news:=gen_random_uuid();
  perform public.admin_publish_fieldrush_news(staff,news,'Old campaign','Do not send old offers.',
    'Staff-only fixture reason',expiry,true,'phoenix');
  select id into strict old_event from public.notifications where data->>'publication_id'=news::text and recipient_profile_id=bh;
  update fieldrush_private.notification_event_receipts set recorded_at=now()-interval '1 day' where notification_id=old_event;
  perform pg_temp.push_check(pg_temp.push_payload(old_event) is null,'rollout does not send historical receipts');
  news:=gen_random_uuid();
  perform public.admin_publish_fieldrush_news(staff,news,'Short notice','In-app update.',
    'Staff-only fixture reason',expiry,true,'phoenix');
  select id into strict notice from public.notifications where data->>'publication_id'=news::text and recipient_profile_id=bh;
  update fieldrush_private.notification_news_publications set expires_at=clock_timestamp()-interval '1 second' where id=news;
  perform pg_temp.push_check(pg_temp.push_payload(notice) is null and public.get_my_player_notification(notice) is null,
    'expired publication cannot be delivered or opened');
end $verify$;

-- Check the real replay trigger, participant filter, deduplication, destination
-- and loss of eligibility when a broadcast is withdrawn.
do $verify$
declare player uuid:=pg_temp.push_person(4); spectator uuid:=pg_temp.push_person(5);
  match_id uuid; notice uuid; payload jsonb; kickoff timestamptz:=date_trunc('minute',now())+interval '2 hours';
begin
  perform public.opt_in_signup_notifications(spectator,false,true,false);
  perform set_config('request.jwt.claim.sub',player::text,true);
  perform public.opt_in_signup_notifications(player,false,true,false);
  perform public.register_my_push_device(gen_random_uuid(),1,'optional-notification-test-binding-4','android','fieldrush-1cfe5');
  insert into public.open_queue_games(status,venue,starts_at,ends_at,price_fils,white_score,black_score)
    values('FINAL','Replay notification fixture',kickoff,kickoff+interval '1 hour',0,1,0) returning id into match_id;
  perform public.ensure_match_reliability_terms('SOLO',match_id);
  insert into public.match_attendance_records(terms_id,match_kind,open_queue_game_id,profile_id,
    policy_version_id,check_in_deadline_at,no_show_cutoff_at,expected_for_match,role,checked_in_at,check_in_timing)
    select t.id,'SOLO',match_id,player,t.policy_version_id,t.check_in_deadline_at,
      t.no_show_cutoff_at,true,'DEF',t.check_in_deadline_at-interval '1 minute','EARLY'
    from public.match_reliability_terms t where t.open_queue_game_id=match_id;
  insert into public.open_queue_broadcasts(game_id,status,active_video_id,recording_ready_at,replay_hls_url)
    values(match_id,'REPLAY_READY','push-replay-fixture',clock_timestamp(),'https://example.test/private-replay.m3u8');
  perform pg_temp.push_check(fieldrush_private.emit_ready_replay('SOLO',match_id)=0,'retry emits no duplicate replay');
  select id into strict notice from public.notifications where type='REPLAY_READY' and related_entity_id=match_id;
  payload:=pg_temp.push_payload(notice);
  perform pg_temp.push_check(payload->>'notification_type'='REPLAY_READY' and payload->>'title'='Your replay is ready'
    and payload::text not like '%push-replay-fixture%' and payload::text not like '%https:%'
    and public.get_my_player_notification(notice)->>'related_entity_id'=match_id::text,
    'participant receives private tap without video IDs or URLs in push');
  perform public.set_my_fieldrush_city('bahrain');
  perform pg_temp.push_check(pg_temp.push_payload(notice) is not null,'past replays remain available across city changes');
  update public.open_queue_broadcasts set replay_hls_url=null where game_id=match_id;
  perform pg_temp.push_check(pg_temp.push_payload(notice) is null and public.get_my_player_notification(notice) is null,
    'withdrawn replay cannot be delivered or opened');
end $verify$;

-- Settle two synthetic games in the active season. Adjust only the rollback
-- fixture's prior snapshot to exercise independent global and city moves.
do $verify$
declare player uuid:=pg_temp.push_person(6); rival uuid:=pg_temp.push_person(7);
  season public.fieldrush_seasons%rowtype; match_id uuid; played_at timestamptz; notice uuid;
  old_notice uuid; payload jsonb; next_hour timestamptz:=date_trunc('hour',clock_timestamp())+interval '4 hours';
begin
  -- Start after the schema's rating reset and stay in one Phoenix date,
  -- even when CI is running near the end of the season.
  perform fieldrush_rating_private.process_season_transitions((next_hour at time zone 'America/Phoenix')::date);
  select * into strict season from public.fieldrush_seasons where lifecycle='ACTIVE' and visible_to_players;
  perform public.register_my_push_device(gen_random_uuid(),1,'optional-notification-test-binding-7','ios','fieldrush-1cfe5');
  perform set_config('request.jwt.claim.sub',player::text,true);
  perform public.register_my_push_device(gen_random_uuid(),1,'optional-notification-test-binding-6','ios','fieldrush-1cfe5');
  for i in 1..greatest(2,season.minimum_rated_games) loop
    played_at:=next_hour+make_interval(mins=>i);
    insert into public.open_queue_games(status,venue,starts_at,ends_at,price_fils,white_score,black_score,market_city_id)
      values('FINAL','Rank notification fixture',played_at,played_at+interval '1 hour',0,2,0,'phoenix')
      returning id into match_id;
    insert into public.open_queue_bookings(game_id,profile_id,role,team,status,played,
      player_rating_at_booking,rating_at_team_assignment,rating_at_match_start,amount_paid_fils,base_amount_fils,payment_method)
      values(match_id,player,'GK','WHITE','CONFIRMED',true,1200,1200,1200,0,0,'FREE'),
        (match_id,rival,'GK','BLACK','CONFIRMED',true,1200,1200,1200,0,0,'FREE');
    perform public.apply_open_queue_player_ratings(match_id);
  end loop;
  perform fieldrush_private.observe_notification_ladder();
  perform pg_temp.push_check(exists(select 1 from fieldrush_private.notification_ladder_snapshots
    where profile_id=player and rating_track='GOALKEEPER' and global_rank is not null)
    and not exists(select 1 from public.notifications where recipient_profile_id=player and type='LADDER_MOVE'),
    'first qualified snapshot is silent');
  update fieldrush_private.notification_ladder_snapshots set global_rank=global_rank+3
    where profile_id=player and rating_track='GOALKEEPER';
  perform fieldrush_private.observe_notification_ladder();
  perform fieldrush_private.observe_notification_ladder();
  select id into strict notice from public.notifications where recipient_profile_id=player and type='LADDER_MOVE';
  payload:=pg_temp.push_payload(notice);
  perform pg_temp.push_check(payload->>'notification_type'='LADDER_MOVE' and payload->>'body' like '%Keeper%worldwide%'
    and public.get_my_player_notification(notice)#>>'{data,scope}'='global','global-only climb, no duplicate on retry');
  update fieldrush_private.notification_ladder_snapshots set city_rank=city_rank+1
    where profile_id=player and rating_track='GOALKEEPER';
  perform fieldrush_private.observe_notification_ladder();
  old_notice:=notice;
  select id into strict notice from public.notifications where recipient_profile_id=player
    and type='LADDER_MOVE' and data->>'scope'='city';
  perform pg_temp.push_check(pg_temp.push_payload(notice)->>'body' like '%Keeper%Phoenix%'
    and pg_temp.push_payload(old_notice) is null,'city-only climb supersedes previous phone alert');
  update fieldrush_private.notification_ladder_snapshots set city_rank=city_rank+2,global_rank=global_rank+2
    where profile_id=player and rating_track='GOALKEEPER';
  perform fieldrush_private.observe_notification_ladder();
  perform pg_temp.push_check((select count(*)=3 from public.notifications where recipient_profile_id=player
    and type='LADDER_MOVE'),'simultaneous climbs yield a single receipt');
  update fieldrush_private.notification_ladder_snapshots set city_rank=1,global_rank=1
    where profile_id=rival and rating_track='GOALKEEPER';
  perform fieldrush_private.observe_notification_ladder();
  select id into strict notice from public.notifications where recipient_profile_id=rival
    and type='LADDER_MOVE' and data->>'direction'='down';
  perform pg_temp.push_check(not exists(select 1 from fieldrush_private.push_deliveries where notification_id=notice),
    'a decline remains in Activity without queuing a phone delivery');
end $verify$;
select 'Opt-ins, announcement audience, replay and rank push checks passed.' as result;
