-- Run inside BEGIN / ROLLBACK. No payment intents or provider calls.
do $check$
declare
  player uuid := gen_random_uuid();
  kickoff timestamptz := date_trunc('minute', now()) + interval '5 days';
  standard_game uuid;
  custom_game uuid;
  free_game uuid;
  terms jsonb := '{"earlyHours":48,"lateHours":12,"earlyRefundBps":10000,"lateRefundBps":2500,"veryLateRefundBps":0}';
  quote jsonb;
begin
  insert into auth.users(id,phone,phone_confirmed_at) values(player,'16025550189',now());
  perform set_config('request.jwt.claim.sub',player::text,true);
  perform set_config('request.jwt.claim.role','service_role',true);
  perform public.complete_fieldrush_onboarding(jsonb_build_object(
    'first_name','Legacy','last_name','Terms','username','lt'||left(replace(player::text,'-',''),10),
    'date_of_birth','2000-01-01','email',player::text||'@example.test','skill_assessment','not_sure'
  ),'fieldrush-v1','fieldrush-v1');
  insert into public.open_queue_games(status,venue,starts_at,ends_at,price_fils)
    values ('OPEN','Standard fees',kickoff,kickoff+interval '1 hour',5000) returning id into standard_game;
  insert into public.open_queue_games(status,venue,starts_at,ends_at,price_fils,cancellation_override)
    values ('OPEN','Regional fees',kickoff+interval '2 hours',kickoff+interval '3 hours',5000,terms)
    returning id into custom_game;
  insert into public.open_queue_games(status,venue,starts_at,ends_at,price_fils,cancellation_override)
    values ('OPEN','Free fixture',kickoff+interval '4 hours',kickoff+interval '5 hours',0,terms)
    returning id into free_game;
  set local role authenticated;
  perform set_config('request.jwt.claim.role','authenticated',true);
  perform set_config('request.path','/rpc/preview_open_queue_booking_cost',true);
  perform set_config('request.headers','{}',true);
  if public.preview_open_queue_booking_cost(standard_game,'DEF')->>'total_fils' is distinct from '5000'
    or public.preview_open_queue_booking_cost(free_game,'DEF')->>'total_fils' is distinct from '0' then
    raise exception 'Standard paid and free games must still work on old clients';
  end if;
  begin
    perform public.preview_open_queue_booking_cost(custom_game,'DEF');
    raise exception 'Custom terms must not be misrepresented on old clients';
  exception when raise_exception then
    if SQLERRM <> 'Update Fieldrush to review the refund terms and book this game.' then raise; end if;
  end;
  perform set_config('request.headers','{"x-fieldrush-refund-terms":"regional-v1"}',true);
  quote:=public.preview_open_queue_booking_cost(custom_game,'DEF');
  if quote->'cancellation_policy' is distinct from terms or quote->>'total_fils' is distinct from '5000' then
    raise exception 'Current clients need the actual policy and quote';
  end if;
  reset role;
  perform set_config('request.jwt.claim.role','service_role',true);
  perform set_config('request.headers','{}',true);
  perform set_config('request.path','/rpc/reserve_stripe_booking_authorization',true);
  if public.preview_open_queue_booking_cost(custom_game,'DEF')->'cancellation_policy' is distinct from terms then
    raise exception 'Provider-side rechecks must retain the saved terms';
  end if;
end;
$check$;
