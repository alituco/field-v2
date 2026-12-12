-- The signup choice is distinct from the Phoenix default. Store only the
-- confirmed city, never location coordinates or device permission state.
alter table fieldrush_private.accounts
  add column signup_city_id text references public.fieldrush_cities(id);

alter function public.get_my_fieldrush_account() rename to get_my_fieldrush_account_before_signup_city;
revoke all on function public.get_my_fieldrush_account_before_signup_city()
  from public,anon,authenticated,service_role;

create function public.get_my_fieldrush_account()
returns jsonb language plpgsql security definer
set search_path=pg_catalog,public,fieldrush_private,pg_temp as $$
declare
  account jsonb := public.get_my_fieldrush_account_before_signup_city();
  chosen text;
begin
  if account->>'status'='onboarding' then
    select c.id into chosen
      from fieldrush_private.accounts a join public.fieldrush_cities c on c.id=a.signup_city_id
      where a.user_id=auth.uid() and c.active;
    if chosen is not null then
      return account || jsonb_build_object('signup_city_id',chosen);
    end if;
  end if;
  return account;
end;
$$;
revoke all on function public.get_my_fieldrush_account() from public,anon;
grant execute on function public.get_my_fieldrush_account() to authenticated;

alter function public.save_fieldrush_onboarding_draft(jsonb)
  rename to save_fieldrush_onboarding_draft_before_signup_city;
revoke all on function public.save_fieldrush_onboarding_draft_before_signup_city(jsonb)
  from public,anon,authenticated,service_role;

create function public.save_fieldrush_onboarding_draft(draft jsonb)
returns void language plpgsql security definer
set search_path=pg_catalog,public,fieldrush_private,pg_temp as $$
begin
  if jsonb_typeof(draft) is distinct from 'object' then
    raise exception 'Invalid signup details.' using errcode='22023';
  end if;
  -- Existing writer locks the account and refuses edits after activation.
  perform public.save_fieldrush_onboarding_draft_before_signup_city(draft-'signup_city_id');
  if draft ? 'signup_city_id' then
    perform 1 from public.fieldrush_cities
      where id=draft->>'signup_city_id' and active for share;
    if not found or jsonb_typeof(draft->'signup_city_id') <> 'string' then
      raise exception 'Choose an available city.' using errcode='22023';
    end if;
    update fieldrush_private.accounts set signup_city_id=draft->>'signup_city_id'
      where user_id=auth.uid() and status='onboarding';
  end if;
end;
$$;
revoke all on function public.save_fieldrush_onboarding_draft(jsonb) from public,anon;
grant execute on function public.save_fieldrush_onboarding_draft(jsonb) to authenticated;

-- A disabled city or failed region write must roll back the account activation,
-- initial ratings and terms together. Older apps can omit the city.
create or replace function public.complete_fieldrush_onboarding(
  draft jsonb, terms_version text, privacy_version text
) returns jsonb language plpgsql security definer
set search_path=pg_catalog,public,fieldrush_private,pg_temp as $$
declare
  caller uuid := fieldrush_private.require_user();
  previous fieldrush_private.accounts%rowtype;
  chosen text;
begin
  if terms_version is distinct from 'fieldrush-v1' or privacy_version is distinct from 'fieldrush-v1' then
    raise exception 'Read and accept the current Terms and Privacy Policy.' using errcode='22023';
  end if;
  if jsonb_typeof(draft) is distinct from 'object' then
    raise exception 'Invalid signup details.' using errcode='22023';
  end if;
  -- Match the city switch writer's player lock before locking the account.
  perform pg_advisory_xact_lock(hashtext(caller::text)::bigint);
  insert into fieldrush_private.accounts(user_id) values(caller) on conflict do nothing;
  select * into previous from fieldrush_private.accounts where user_id=caller for update;
  if draft ? 'signup_city_id' then
    if jsonb_typeof(draft->'signup_city_id') <> 'string'
        or previous.status <> 'onboarding'
        or previous.signup_city_id is distinct from draft->>'signup_city_id' then
      raise exception 'Review and save your city before continuing.' using errcode='22023';
    end if;
  end if;
  chosen:=previous.signup_city_id;
  perform fieldrush_private.write_account(draft-'signup_city_id',true);
  insert into fieldrush_private.legal_acceptances(user_id,document,version)
    values(caller,'terms',terms_version),(caller,'privacy',privacy_version)
    on conflict do nothing;
  if chosen is not null and previous.status='onboarding' then
    update fieldrush_private.accounts set signup_city_id=null where user_id=caller;
    return public.set_my_fieldrush_city(chosen);
  end if;
  return public.get_my_fieldrush_account();
end;
$$;

notify pgrst,'reload schema';
