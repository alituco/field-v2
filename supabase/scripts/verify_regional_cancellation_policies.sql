-- Run only on a disposable, fully migrated database inside BEGIN / ROLLBACK.
-- The Stripe evidence below is synthetic. All quotes, reservations, booking,
-- cancellation and original-method refund ledger functions are real.
select set_config('request.jwt.claim.role','service_role',true);
select set_config('field.match_resolution_control_plane','on',true);

create function pg_temp.expect_cancellation(ok boolean, message text) returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'Regional cancellations: %',message; end if;
end;
$$;

do $test$
declare
  staff uuid:=gen_random_uuid();
  login uuid:=gen_random_uuid();
  player uuid:=gen_random_uuid();
  email text:=login::text||'@staff-fixture.example';
  field uuid; game uuid; customized uuid; scheduled uuid; schedule uuid;
  policy jsonb:='{"earlyHours":8.5,"lateHours":1.25,"earlyRefundBps":9000,"lateRefundBps":3750,"veryLateRefundBps":1500}';
  custom jsonb:=policy||'{"earlyHours":18,"lateHours":0,"earlyRefundBps":9250}';
  kickoff timestamptz:=date_trunc('minute',clock_timestamp())+interval '4 hours';
  next_day date:=(now() at time zone 'Asia/Bahrain')::date+2;
  before_snapshot jsonb; quote jsonb; result jsonb; bad jsonb;
  intent uuid:=gen_random_uuid(); booking uuid; preview record; cancelled public.open_queue_bookings;
begin
  perform pg_temp.expect_cancellation(not has_function_privilege('authenticated',
    'public.admin_create_open_queue_game_with_minimum(uuid,uuid,timestamptz,integer,text,integer,integer,integer,integer,integer,integer,integer,jsonb)',
    'EXECUTE'),'players cannot create games with overrides');
  foreach bad in array array[
    '{}'::jsonb,'null'::jsonb,policy||'{"extra":true}',policy||'{"lateHours":8.5}',
    policy||'{"earlyHours":8761}',policy||'{"lateHours":-1}',policy||'{"earlyRefundBps":"2000"}',
    policy||'{"lateRefundBps":12000}',policy||'{"veryLateRefundBps":2.5}',policy||'{"lateHours":null}'
  ] loop
    perform pg_temp.expect_cancellation(not fieldrush_private.valid_solo_cancellation_policy(bad),'invalid override accepted: '||bad::text);
  end loop;

  insert into auth.users(id,email,email_confirmed_at,raw_app_meta_data)
    values(login,email,now(),'{"fieldrush_account_type":"staff"}');
  insert into public.referee_profiles(profile_id,display_name,phone,role,is_active,auth_user_id,email)
    values(staff,'Cancellation fixture','+15555558035','admin',true,login,email);
  perform set_config('request.jwt.claim.sub',login::text,true);
  perform public.admin_set_season_zero_policy(staff,true,'Isolated regional cancellation testing.');
  perform public.admin_save_fieldrush_city(staff,'regional-test',jsonb_build_object(
    'display_name','Regional test','state','Manama','country_code','BH','timezone','Asia/Bahrain','active',true));
  field:=(public.admin_save_field(staff,null,jsonb_build_object('name','Regional test pitch','address','1 Test Street',
    'city','Manama','state','Capital','country_code','BH','latitude',26.2,'longitude',50.6,
    'market_city_id','regional-test','is_active',true))->>'id')::uuid;
  customized:=public.admin_create_open_queue_game_with_minimum(staff,field,kickoff+interval '1 day',7000,'18+',60,1,5,1,2,4,10);
  select policy_snapshot into before_snapshot from public.match_reliability_terms where open_queue_game_id=customized;
  perform public.admin_save_fieldrush_city(staff,'regional-test',jsonb_build_object('cancellation_policy',policy));
  perform public.admin_save_fieldrush_city(staff,'regional-test','{"display_name":"Regional test renamed"}');
  perform pg_temp.expect_cancellation((select policy_snapshot=before_snapshot from public.match_reliability_terms
    where open_queue_game_id=customized),'city edit changed a preexisting game');
  game:=public.admin_create_open_queue_game_with_minimum(staff,field,kickoff,7000,'18+',60,1,5,1,2,4,10);
  customized:=public.admin_create_open_queue_game_with_minimum(staff,field,kickoff+interval '6 days',7000,'18+',60,1,5,1,2,4,10,custom);
  perform public.admin_update_open_queue_game_formation(staff,customized,1,2,3,'Verify policy after adjusting team size.');
  perform pg_temp.expect_cancellation((select fieldrush_private.solo_cancellation_policy(policy_snapshot)=custom
    and policy_snapshot#>>'{solo,playersPerSide}'='6' from public.match_reliability_terms where open_queue_game_id=customized),
    'explicit game policy overrides the city and survives a resize');
  perform pg_temp.expect_cancellation((select fieldrush_private.solo_cancellation_policy(policy_snapshot)=policy
    and policy_snapshot#>'{solo,cancellations,late,strikes}'=before_snapshot#>'{solo,cancellations,late,strikes}'
    and policy_snapshot#>'{solo,reliabilityDeposit}'=before_snapshot#>'{solo,reliabilityDeposit}'
    from public.match_reliability_terms where open_queue_game_id=game),'inherited fee rules preserve deposits and strikes');

  schedule:=(public.admin_save_game_schedule(staff,null,jsonb_build_object(
    'name','Regional schedule','field_id',field,'weekdays',jsonb_build_array(extract(isodow from next_day)::int),
    'kickoff_time','20:30','starts_on',next_day,'ends_on',next_day,'cancellation_override',custom))->>'id')::uuid;
  select game_id into scheduled from public.game_schedule_occurrences where schedule_id=schedule and status='CREATED';
  perform pg_temp.expect_cancellation((select fieldrush_private.solo_cancellation_policy(policy_snapshot)=custom
    from public.match_reliability_terms where open_queue_game_id=scheduled),'generated games use the schedule override');
  result:=public.admin_save_game_schedule(staff,schedule,'{"name":"Updated schedule"}');
  perform pg_temp.expect_cancellation(result->'cancellation_override'=custom,'partial updates should preserve overrides');
  result:=public.admin_save_game_schedule(staff,schedule,jsonb_build_object('cancellation_override',null,'ends_on',next_day+7));
  perform pg_temp.expect_cancellation((select count(*)=2 and bool_and(case when g.id=scheduled then g.cancellation_override=custom
      else g.cancellation_override=policy end) from public.game_schedule_occurrences o join public.open_queue_games g on g.id=o.game_id
    where o.schedule_id=schedule),'resetting the schedule affects only future generated games');

  insert into auth.users(id,phone,phone_confirmed_at) values(player,'15555558034',now());
  perform set_config('request.jwt.claim.sub',player::text,true);
  perform public.complete_fieldrush_onboarding(jsonb_build_object('first_name','Regional','last_name','Player',
    'username','region_test','date_of_birth','2000-01-01','email','region_test@example.test',
    'skill_assessment','not_sure'),'fieldrush-v1','fieldrush-v1');
  perform public.set_my_fieldrush_city('regional-test');
  perform pg_temp.expect_cancellation((public.get_my_reliability_status()#>>'{policy_display,cancellations,early,minimumHoursBeforeKickoff}')::numeric=8.5,
    'reliability screen shows the preferred city defaults');
  quote:=public.preview_open_queue_booking_cost(game,'GK');
  perform pg_temp.expect_cancellation(quote->'cancellation_policy'=policy,'checkout discloses the frozen policy');
  insert into public.payment_intents(id,profile_id,purpose,currency,amount_fils,payload,quote_snapshot,
    transaction_reference,provider_intent_id,capture_method,expires_at)
  values(intent,player,'SOLO_BOOKING','USD',7000,jsonb_build_object('game_id',game,'role','GK'),quote,
    'regional_'||intent,'pi_regional_'||replace(intent::text,'-',''),'manual',clock_timestamp()+interval '20 minutes');
  result:=public.reserve_stripe_booking_authorization(intent,'pi_regional_'||replace(intent::text,'-',''),700,'USD','CARD');
  perform pg_temp.expect_cancellation(result->>'status'='RESERVED','reserve the quoted payment');
  result:=public.record_stripe_payment_capture(intent,'pi_regional_'||replace(intent::text,'-',''),
    'ch_regional_'||replace(intent::text,'-',''),700,'USD','CARD');
  perform pg_temp.expect_cancellation(result->>'status'='FINALIZED','finalize a paid booking');
  select id into booking from public.open_queue_bookings where payment_intent_id=intent;
  begin
    update public.open_queue_games set cancellation_override=null where id=game;
    raise exception 'A game policy was modified after checkout.';
  exception when raise_exception then
    if sqlerrm not like 'A scheduled game cancellation policy cannot change.%' then raise; end if;
  end;
  perform public.admin_save_fieldrush_city(staff,'regional-test','{"cancellation_policy":null}');
  update public.match_reliability_terms set policy_snapshot=policy_snapshot where open_queue_game_id=game;
  perform pg_temp.expect_cancellation((select cancellation_policy is null from public.fieldrush_cities where id='regional-test'),
    'explicit null restores the global default');
  quote:=public.open_queue_cancellation_quote(booking,player,kickoff-interval '8 hours 30 minutes');
  perform pg_temp.expect_cancellation(quote->>'cancellation_band'='early' and (quote->>'refund_bps')::int=9000 and
    (quote->>'refund_cutoff_at')::timestamptz=kickoff-interval '8 hours 30 minutes','early threshold inclusive, fractional cutoff');
  quote:=public.open_queue_cancellation_quote(booking,player,kickoff-interval '1 hour 15 minutes');
  perform pg_temp.expect_cancellation(quote->>'cancellation_band'='late' and (quote->>'refund_bps')::int=3750 and
    (quote->>'refund_cutoff_at')::timestamptz=kickoff-interval '1 hour 15 minutes','late threshold inclusive, fractional cutoff');
  quote:=public.open_queue_cancellation_quote(booking,player,kickoff-interval '1 hour');
  perform pg_temp.expect_cancellation(quote->>'cancellation_band'='veryLate' and (quote->>'refund_bps')::int=1500,'very late tier');
  select * into preview from public.preview_open_queue_cancellation(booking);
  perform pg_temp.expect_cancellation(preview.can_cancel and preview.refund_bps=3750 and preview.refund_amount_fils=2620
    and preview.refund_destination='ORIGINAL_PAYMENT_METHOD'
    and preview.explanation like '%37.5%original payment method%', 'preview retains the paid terms and correct destination');
  cancelled:=public.cancel_open_queue_booking(booking);
  perform pg_temp.expect_cancellation(cancelled.status='CANCELLED' and cancelled.refund_bps=3750 and
    cancelled.refund_amount_fils=preview.refund_amount_fils and
    (select count(*)=1 and max(amount_minor)=262 from public.payment_refunds where intent_id=intent),
    'cancellation and refund ledger match the bound policy with the original cent truncation');
end;
$test$;
select 'Regional cancellation checks passed' as result;
