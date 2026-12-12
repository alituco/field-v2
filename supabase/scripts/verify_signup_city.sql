-- Disposable database only. Caller wraps the file in BEGIN and ROLLBACK.
do $verify$
declare
  who uuid:=gen_random_uuid();
  old_client uuid:=gen_random_uuid();
  signup jsonb:='{"first_name":"Ari","last_name":"Bell","username":"signup_city_test",
    "date_of_birth":"2000-01-01","email":"signupcity@example.test",
    "skill_assessment":"intermediate","signup_city_id":"bahrain"}';
  result jsonb;
begin
  insert into auth.users(id,phone,phone_confirmed_at)
    values(who,'97333330092',now()),(old_client,'16025550194',now());
  perform set_config('request.jwt.claim.sub',who::text,true);
  if not public.list_fieldrush_cities() @> '[{"id":"bahrain","active":true}]'::jsonb then
    raise exception 'Bahrain must be listed for authenticated unfinished accounts.';
  end if;
  begin
    perform public.save_fieldrush_onboarding_draft(signup || '{"signup_city_id":"unknown"}');
    raise exception 'Unknown city accepted';
  exception when sqlstate '22023' then null;
  end;
  perform public.save_fieldrush_onboarding_draft(signup);
  result:=public.get_my_fieldrush_account();
  if result->>'signup_city_id' is distinct from 'bahrain'
    or result->>'skill_assessment' is distinct from 'intermediate'
    or result->>'status' is distinct from 'onboarding' then
    raise exception 'Draft did not persist across reads';
  end if;
  update public.fieldrush_cities set active=false where id='bahrain';
  begin
    perform public.complete_fieldrush_onboarding(signup,'fieldrush-v1','fieldrush-v1');
    raise exception 'Disabled city accepted';
  exception when others then
    if position('available city' in sqlerrm)=0 then raise; end if;
  end;
  result:=public.get_my_fieldrush_account();
  if result ? 'signup_city_id' or result->>'status' is distinct from 'onboarding' then
    raise exception 'Disabled draft city must disappear without activating the account.';
  end if;
  update public.fieldrush_cities set active=true where id='bahrain';
  result:=public.complete_fieldrush_onboarding(signup,'fieldrush-v1','fieldrush-v1');
  if result->>'preferred_city_id' is distinct from 'bahrain' or result ? 'signup_city_id'
    or result->>'status' is distinct from 'active' then
    raise exception 'Failed to activate account in the reviewed city.';
  end if;
  begin
    perform public.complete_fieldrush_onboarding(signup || '{"signup_city_id":"phoenix"}','fieldrush-v1','fieldrush-v1');
    raise exception 'A replayed signup changed an active account.';
  exception when sqlstate '22023' then null;
  end;
  perform set_config('request.jwt.claim.sub',old_client::text,true);
  result:=public.complete_fieldrush_onboarding((signup-'signup_city_id')||
    '{"email":"legacycity@example.test","username":"signup_city_old"}','fieldrush-v1','fieldrush-v1');
  if result->>'preferred_city_id' is distinct from 'phoenix' then
    raise exception 'A legacy client lost its default city.';
  end if;
end;
$verify$;
select 'Signup city checks passed';
