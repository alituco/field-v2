-- Full schema, disposable transaction. Caller owns BEGIN and ROLLBACK.
-- Use synthetic identities and payment evidence only. No provider calls.
select set_config('request.jwt.claim.role','service_role',true);

create function pg_temp.check_region(ok boolean, label text) returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'Game region: %',label; end if;
end;
$$;

do $test$
declare
  player uuid:=gen_random_uuid(); local_game uuid; abroad uuid; free_game uuid;
  live_game uuid; past_game uuid; booking uuid; intent uuid:=gen_random_uuid(); alert uuid; notice uuid;
  kickoff timestamptz:=date_trunc('minute',clock_timestamp())+interval '4 days';
  result jsonb; price jsonb; hold jsonb;
begin
  perform pg_temp.check_region(not has_function_privilege('anon','public.get_my_fieldrush_city_lock()','execute')
    and not has_function_privilege('authenticated','fieldrush_private.player_game_commitments(uuid)','execute'),
    'city controls must be limited to the current player');
  insert into auth.users(id,phone,phone_confirmed_at) values(player,'15550570808',now());
  perform set_config('request.jwt.claim.sub',player::text,true);
  perform public.complete_fieldrush_onboarding('{"first_name":"Region","last_name":"Tester",
    "username":"region_fixture","date_of_birth":"2000-01-01","email":"region-fixture@example.test",
    "skill_assessment":"not_sure"}','fieldrush-v1','fieldrush-v1');
  perform pg_temp.check_region(public.get_my_fieldrush_account()->>'preferred_city_id'='phoenix',
    'existing signup clients retain Phoenix');

  insert into public.open_queue_games(status,venue,starts_at,ends_at,price_fils)
    values('OPEN','Arizona fixture',kickoff,kickoff+interval '1 hour',0) returning id into local_game;
  insert into public.open_queue_games(status,venue,starts_at,ends_at,price_fils,market_city_id)
    values('OPEN','Saar fixture',kickoff+interval '2 hours',kickoff+interval '3 hours',9000,'bahrain')
    returning id into abroad;
  insert into public.open_queue_games(status,venue,starts_at,ends_at,price_fils,market_city_id)
    values('OPEN','Bahrain free game',kickoff+interval '6 hours',kickoff+interval '7 hours',0,'bahrain')
    returning id into free_game;
  insert into public.open_queue_games(status,venue,starts_at,ends_at,price_fils,market_city_id)
    values('LIVE','Bahrain live game',kickoff-interval '4 days 5 minutes',kickoff-interval '4 days'+interval '55 minutes',0,'bahrain')
    returning id into live_game;
  insert into public.open_queue_games(status,venue,starts_at,ends_at,price_fils,market_city_id,white_score,black_score)
    values('FINAL','Bahrain replay',kickoff-interval '6 days',kickoff-interval '6 days'+interval '1 hour',0,'bahrain',1,0)
    returning id into past_game;
  insert into public.open_queue_clock_states(game_id) values (live_game),(past_game) on conflict do nothing;

  perform public.update_my_notification_preferences('{"game_reminders":true,"clan_callups":true,
    "party_invites":true,"ladder_moves":true,"replays_ready":false,"news_and_offers":false,"open_spots":true}');
  insert into public.notifications(recipient_profile_id,type,title,body,related_entity_type,related_entity_id)
    values(player,'OPEN_QUEUE_REPLACEMENT_AVAILABLE','Slot open','A spot opened in Saar.','OPEN_QUEUE_GAME',abroad)
    returning id into alert;

  set local role authenticated;
  perform set_config('request.jwt.claim.role','authenticated',true);
  perform pg_temp.check_region(public.list_fieldrush_cities() @>
    '[{"id":"bahrain","display_name":"Bahrain","timezone":"Asia/Bahrain","active":true}]'::jsonb,
    'city catalog includes Bahrain');
  perform pg_temp.check_region(exists(select from public.list_open_queue_games() g where g.id=local_game)
    and not exists(select from public.list_open_queue_games() g where g.id=abroad)
    and not exists(select from public.list_open_queue_games_for_city('bahrain'))
    and not exists(select from public.list_open_queue_games_for_market('Asia/Bahrain'))
    and not exists(select from public.list_open_queue_fixture_games() g where g.id in(abroad,live_game,past_game)),
    'all discovery feeds honor the saved region');
  perform pg_temp.check_region(alert is not null and not exists(select from public.notifications where id=alert),
    'other-city availability alerts are not visible in the player inbox');
  perform pg_temp.check_region(not exists(select from public.open_queue_games where id in(abroad,live_game))
    and not exists(select from public.open_queue_clock_states where game_id=live_game),
    'direct match and clock reads cannot bypass the feed');
  perform pg_temp.check_region(exists(select from public.open_queue_games where id=past_game)
    and exists(select from public.open_queue_clock_states where game_id=past_game)
    and public.get_open_queue_match_detail(past_game)->>'id'=past_game::text,
    'global profile links still resolve completed match details');
  begin
    perform public.get_open_queue_match_detail(abroad);
    raise exception 'Out-of-region shared link opened.';
  exception when sqlstate 'FR001' then null; end;
  begin
    perform public.get_open_queue_match_detail(live_game);
    raise exception 'Out-of-region live game opened.';
  exception when sqlstate 'FR001' then null; end;
  begin
    perform public.preview_open_queue_booking_cost(abroad,'GK');
    raise exception 'Out-of-region quote created.';
  exception when sqlstate 'FR001' then null; end;

  result:=public.set_my_fieldrush_city('bahrain');
  perform pg_temp.check_region(result->>'preferred_city_id'='bahrain'
    and exists(select from public.notifications where id=alert)
    and exists(select from public.list_open_queue_games_for_city('bahrain') g where g.id=abroad)
    and exists(select from public.list_open_queue_fixture_games() g where g.id=live_game)
    and not exists(select from public.list_open_queue_games_for_city('phoenix'))
    and not exists(select from public.open_queue_games where id=local_game)
    and exists(select from public.open_queue_games where id=abroad and currency='USD' and timezone='Asia/Bahrain'),
    'switching replaces all eligible games and retains USD');
  price:=public.preview_open_queue_booking_cost(abroad,'GK');
  perform pg_temp.check_region(price->>'currency'='USD' and (price->>'total_fils')::int=9000,'Bahrain USD quote');
  perform public.set_my_fieldrush_city('phoenix');
  reset role;
  perform set_config('request.jwt.claim.role','service_role',true);
  begin
    perform public.finalize_free_checkout(player,'SOLO_BOOKING',jsonb_build_object('game_id',free_game,'role','DEF'));
    raise exception 'Out-of-region free booking succeeded.';
  exception when sqlstate 'FR001' then null; end;
  begin
    insert into public.payment_intents(id,profile_id,purpose,currency,amount_fils,payload,quote_snapshot,
        transaction_reference,provider_intent_id,capture_method,expires_at)
      values(intent,player,'SOLO_BOOKING','USD',9000,jsonb_build_object('game_id',abroad,'role','GK'),price,
        'regional_'||intent,'pi_region_'||replace(intent::text,'-',''),'manual',clock_timestamp()+interval '20 minutes');
    raise exception 'Stale quote opened a checkout after a city switch.';
  exception when sqlstate 'FR001' then null; end;

  perform public.set_my_fieldrush_city('bahrain');
  insert into public.payment_intents(id,profile_id,purpose,currency,amount_fils,payload,quote_snapshot,
      transaction_reference,provider_intent_id,capture_method,expires_at)
    values(intent,player,'SOLO_BOOKING','USD',9000,jsonb_build_object('game_id',abroad,'role','GK'),price,
      'regional_'||intent,'pi_region_'||replace(intent::text,'-',''),'manual',clock_timestamp()+interval '20 minutes');
  hold:=public.get_my_fieldrush_city_lock();
  perform pg_temp.check_region(hold->>'reason'='PAYMENT' and hold->>'game_id'=abroad::text,'payment in progress');
  begin
    perform public.set_my_fieldrush_city('phoenix');
    raise exception 'Switched during payment.';
  exception when sqlstate 'FR003' then null; end;
  update public.payment_intents set status='CANCELLED',provider_status='canceled' where id=intent;
  perform pg_temp.check_region(public.get_my_fieldrush_city_lock()->>'reason' is null,'void releases city lock');

  result:=public.finalize_free_checkout(player,'SOLO_BOOKING',jsonb_build_object('game_id',free_game,'role','DEF'));
  booking:=(result->>'resource_id')::uuid;
  hold:=public.get_my_fieldrush_city_lock();
  perform pg_temp.check_region(hold->>'reason'='BOOKING' and hold->>'game_id'=free_game::text,'active booking');
  perform public.set_my_fieldrush_city('bahrain'); -- idempotent
  begin
    perform public.set_my_fieldrush_city('phoenix');
    raise exception 'Switched while booked.';
  exception when sqlstate 'FR002' then null; end;
  -- A delayed alert from pre-enforcement data is still scoped at delivery.
  set constraints all immediate;
  update public.open_queue_games set venue='New Saar test pitch' where id=free_game;
  select id into notice from public.notifications where type='SOLO_GAME_CHANGED'
    and related_entity_id=free_game and recipient_profile_id=player;
  perform pg_temp.check_region(public.get_my_player_notification(notice)->>'id'=notice::text,
    'same-city receipt opens its destination');
  update fieldrush_private.accounts set preferred_city_id='phoenix' where user_id=player;
  perform pg_temp.check_region(not fieldrush_private.notification_source_is_current(notice)
    and public.get_my_player_notification(notice) is null,'stale cross-region push or deep link');
  update fieldrush_private.accounts set preferred_city_id='bahrain' where user_id=player;
  set constraints all deferred;
  perform public.cancel_open_queue_booking(booking);
  result:=public.set_my_fieldrush_city('phoenix');
  perform pg_temp.check_region(result->>'preferred_city_id'='phoenix' and
    public.get_my_fieldrush_city_lock()->>'reason' is null,'cancelled booking releases city lock');
end;
$test$;

select 'Bahrain region, link, booking and checkout checks passed' as result;
