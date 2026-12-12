-- Disposable application schema only. The caller supplies BEGIN/ROLLBACK.
set local client_min_messages=warning;
select set_config('request.jwt.claim.role','service_role',true);
select set_config('field.match_resolution_control_plane','on',true);
create function pg_temp.check_global(ok boolean,label text) returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'Global competition: %',label; end if;
end;
$$;

do $verification$
declare
  staff uuid:=gen_random_uuid(); login uuid:=gen_random_uuid(); email text:=login||'@staff-fixture.example';
  players uuid[]:=array[gen_random_uuid(),gen_random_uuid(),gen_random_uuid()];
  role_to_use text; market text; season_at_kickoff text; payload jsonb; other jsonb;
  rejected boolean:=false; game uuid; pitch uuid; kickoff timestamptz;
  cutoff timestamptz:=timestamptz '2027-04-01 10:00 Asia/Bahrain';
begin
  perform pg_temp.check_global((select starts_on='2026-10-01' and ends_on='2027-03-31' and label='S0'
    from public.fieldrush_seasons where id='s1'),'existing launch competition keeps its ID');
  perform pg_temp.check_global((select starts_on='2027-04-01' and ends_on='2027-08-31' and label='S1'
    from public.fieldrush_seasons where id='s2'),'second season dates');
  perform pg_temp.check_global(not exists(select 1 from (
    select starts_on,lag(ends_on) over(order by starts_on) prev_end
    from public.fieldrush_seasons where lifecycle<>'DRAFT' and starts_on>='2026-10-01'
  ) s where starts_on<>prev_end+1),'no gaps or overlaps in the shifted calendar');
  perform pg_temp.check_global((select id='s1' and label='S0' and ends_at=cutoff from fieldrush_referral_private.competition),
    'one referral competition bound to the same midnight Phoenix cutoff');
  perform pg_temp.check_global(cutoff=timestamptz '2027-04-01 00:00 America/Phoenix','same instant in both regions');
  payload:=public.list_fieldrush_seasons();
  if payload->>'current_season_id'='s1' then
    perform pg_temp.check_global(payload#>>'{next_season,id}'='s2' and payload#>>'{next_season,ends_on}'='2027-08-31',
      'next season dates are available separately from playable ladders');
  end if;

  -- Three real onboarding records. The same code can cross the regional
  -- boundary in either direction, and changing city must never erase a link.
  for i in 1..3 loop
    insert into auth.users(id,phone,phone_confirmed_at) values(players[i],'1555596030'||i,now());
    perform set_config('request.jwt.claim.sub',players[i]::text,true);
    perform public.complete_fieldrush_onboarding(jsonb_build_object('first_name','Global','last_name','Player',
      'username','global_test_'||i,'date_of_birth','2000-01-01','email','global_'||i||'@example.test',
      'skill_assessment','not_sure'),'fieldrush-v1','fieldrush-v1');
    if i=2 then perform public.set_my_fieldrush_city('bahrain'); end if;
    if i>1 then
      payload:=public.claim_fieldrush_referral_code('global_test_'||(i-1),players[i-1]);
      perform pg_temp.check_global(payload#>>'{referrer,id}'=players[i-1]::text and payload#>>'{season,id}'='s1'
        and payload->>'prize_pool_minor'='25000' and payload->>'prize_places'='5' and payload->>'prize_each_minor'='5000',
        'shared cross-region referral credit and published prizes');
    end if;
  end loop;
  perform public.set_my_fieldrush_city('bahrain');
  perform pg_temp.check_global(public.get_fieldrush_referrals()#>>'{referrer,id}'=players[2]::text,
    'city switch preserves existing referrer');

  foreach role_to_use in array array['OUTFIELD','GOALKEEPER'] loop
    payload:=public.get_fieldrush_season_rewards('s1',null,role_to_use);
    other:=public.get_fieldrush_season_rewards('s1','global',role_to_use);
    perform pg_temp.check_global(payload=other and payload->>'city_id'='global' and payload->>'currency'='USD'
      and payload->'outfield_prizes_cents'='[15000,10000,5000]'::jsonb
      and payload->'goalkeeper_prizes_cents'='[15000,10000,5000]'::jsonb
      and payload->>'referral_prize_cents'='25000','both global routes agree on one $850 pool');
    perform pg_temp.check_global(public.get_fieldrush_season_rewards('s1','phoenix',role_to_use) is null
      and public.get_fieldrush_season_rewards('s1','bahrain',role_to_use) is null
      and public.get_fieldrush_season_rewards('s2',null,role_to_use) is null,
      'city rankings and unpublished season rewards do not offer additional prizes');
  end loop;
  perform pg_temp.check_global(not has_function_privilege('authenticated',
    'public.get_fieldrush_season_rewards_before_sr_privacy(text,text,text)','EXECUTE'),'private reader stays behind rating privacy');
  insert into auth.users(id,email,email_confirmed_at,raw_app_meta_data)
    values(login,email,now(),'{"fieldrush_account_type":"staff"}');
  insert into public.referee_profiles(profile_id,auth_user_id,email,display_name,role,is_active)
    values(staff,login,email,'Global competition admin','admin',true);
  perform set_config('request.jwt.claim.sub',login::text,true);
  payload:=public.admin_list_fieldrush_seasons(staff);
  perform pg_temp.check_global((select count(*)=2 and bool_and(item->>'city_id'='global')
    from jsonb_array_elements(payload->'rewards') item where item->>'season_id'='s1'),'admin sees exactly two role awards');
  perform pg_temp.check_global((select item#>>'{stats,published_prize_cents}'='60000'
    and item#>>'{stats,referral_prize_cents}'='25000' from jsonb_array_elements(payload->'seasons') item where item->>'id'='s1'),
    'published admin overview counts referral prizes once');
  begin
    perform public.admin_save_fieldrush_season_reward(staff,'s2','bahrain','OUTFIELD','{}','PUBLISH',null,0);
  exception when raise_exception then rejected:=sqlerrm like '%shared globally%'; end;
  perform pg_temp.check_global(rejected,'legacy admin cannot publish a duplicate city pool');
  perform set_config('request.jwt.claim.sub','',true);

  -- Kickoff assigns a single immutable season before the clock can cross the
  -- boundary. The morning game in Bahrain must stay live through rollover.
  foreach market in array array['bahrain','phoenix'] loop
    for i in 0..1 loop
      kickoff:=cutoff - make_interval(mins=>1-i);
      pitch:=(public.admin_save_field(staff,null,jsonb_build_object(
        'name','Shared season boundary '||market||' '||i,'address','1 Test Street','city',market,
        'country_code',case when market='bahrain' then 'BH' else 'US' end,
        'state',case when market='bahrain' then 'Capital' else 'AZ' end,
        'latitude',case when market='bahrain' then 26.2 else 33.4 end,
        'longitude',case when market='bahrain' then 50.6 else -111.9 end,
        'market_city_id',market,'is_active',true))->>'id')::uuid;
      insert into public.open_queue_games(venue,field_id,starts_at,ends_at,price_fils,status)
        values('Shared season boundary '||market,pitch,kickoff,kickoff+interval '1 hour',0,'OPEN')
        returning id,season_id into game,season_at_kickoff;
      perform pg_temp.check_global(season_at_kickoff=case when i=0 then 's1' else 's2' end,'same rollover minute in both regions');
      if i=0 then
        insert into public.open_queue_clock_states(game_id,status,started_at) values(game,'RUNNING',kickoff)
          on conflict(game_id) do update set status='RUNNING',started_at=excluded.started_at;
        update public.open_queue_games set status='LIVE' where id=game;
      end if;
    end loop;
  end loop;
  payload:=fieldrush_rating_private.process_season_transitions('2027-04-01');
  perform pg_temp.check_global(payload->>'blocked'='false' and
    (select lifecycle='ACTIVE' and starts_on='2027-04-01' from public.fieldrush_seasons where id='s2') and
    (select lifecycle='ENDED' and ends_on='2027-03-31' from public.fieldrush_seasons where id='s1'),
    'locked live games do not slide the global deadline');
  perform pg_temp.check_global((select count(*)=2 from public.open_queue_games where venue like 'Shared season boundary %'
    and status='LIVE' and season_locked_at is not null and season_id='s1'),'live games retain their original season');
end;
$verification$;
select 'Global calendar, shared prizes, cross-region referrals and live cutoff passed' as result;
