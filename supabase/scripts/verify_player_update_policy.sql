-- Run on a disposable migrated database inside BEGIN / ROLLBACK.
do $verify$
declare
  setter regprocedure := 'public.admin_save_player_update_policy(uuid,text,text,text,integer,integer)'::regprocedure;
  getter regprocedure := 'public.get_player_update_policy(text)'::regprocedure;
  actor uuid := gen_random_uuid();
  login uuid := gen_random_uuid();
  address text := login::text || '@policy-test.example';
  old_ios jsonb := '{"platform":"ios","mode":"normal","target_version":null,"target_build":null,"revision":1}';
  old_android jsonb := old_ios || '{"platform":"android"}';
  recommended jsonb;
  mandatory jsonb;
  saved jsonb;
  role_name text;
  bad record;
begin
  foreach role_name in array array['anon', 'authenticated', 'service_role'] loop
    if not has_function_privilege(role_name, getter, 'execute')
      or has_function_privilege(role_name, setter, 'execute') <> (role_name = 'service_role')
      or has_table_privilege(role_name, 'fieldrush_private.player_update_policies', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') then
      raise exception 'Unexpected player update policy grants for %', role_name;
    end if;
  end loop;
  set local role anon;
  if public.get_player_update_policy('ios') is distinct from old_ios
    or public.get_player_update_policy('android') is distinct from old_android then
    raise exception 'Anonymous launch must see normal policies with no target or private identifiers.';
  end if;
  begin
    perform public.get_player_update_policy(null);
    raise exception 'A null platform was accepted.';
  exception when invalid_parameter_value then null; end;
  reset role;

  insert into auth.users(id,email,email_confirmed_at,raw_app_meta_data)
    values(login,address,now(),'{"fieldrush_account_type":"staff"}');
  insert into public.referee_profiles(profile_id,display_name,role,is_active,auth_user_id,email)
    values(actor,'Update policy fixture','referee',true,login,address);
  perform set_config('request.jwt.claim.role','service_role',true);
  begin
    perform public.admin_save_player_update_policy(actor,'ios','mandatory','1.0.5',null,1);
    raise exception 'A referee was allowed to set a mandatory update.';
  exception when insufficient_privilege then null; end;
  update public.referee_profiles set role='admin', is_active=false where profile_id=actor;
  begin
    perform public.admin_save_player_update_policy(actor,'ios','mandatory','1.0.5',null,1);
    raise exception 'A disabled administrator was allowed to save.';
  exception when insufficient_privilege then null; end;
  update public.referee_profiles set is_active=true where profile_id=actor;

  set local role service_role;
  for bad in select * from (values
    ('web','normal',null,null,1),
    ('ios','invalid',null,null,1),
    ('ios',null,null,null,1),
    ('ios','recommended',null,1,1),
    ('ios','mandatory','',null,1),
    ('ios','mandatory','1.0',null,1),
    ('ios','mandatory','01.0.5',null,1),
    ('ios','mandatory','1.00.5',null,1),
    ('ios','mandatory','1.0.05',null,1),
    ('ios','mandatory','1.0.1234567890',null,1),
    ('ios','mandatory','1.0.5-beta',null,1),
    ('ios','mandatory','1.0.5+601',null,1),
    ('ios','mandatory','1.0.5 ',null,1),
    ('ios','mandatory','1.0.5',0,1),
    ('ios','recommended','1.0.5',-1,1),
    ('ios','normal',null,null,null),
    ('ios','normal',null,null,0)
  ) v(platform,mode,version,build,revision) loop
    begin
      perform public.admin_save_player_update_policy(actor,bad.platform,bad.mode,bad.version,bad.build,bad.revision);
      raise exception 'Invalid policy accepted: %',bad;
    exception when invalid_parameter_value then null; end;
  end loop;

  recommended := public.admin_save_player_update_policy(actor,'ios','recommended','1.0.5',null,1);
  if recommended is distinct from old_ios || '{"mode":"recommended","target_version":"1.0.5","revision":2}'::jsonb then
    raise exception 'Unexpected recommended policy.';
  end if;
  -- A second editor opened the same revision. The first save must survive.
  begin
    perform public.admin_save_player_update_policy(actor,'ios','mandatory','1.2.0',601,1);
    raise exception 'A stale save overwrote an existing policy.';
  exception when serialization_failure then null; end;
  mandatory := public.admin_save_player_update_policy(actor,'android','mandatory','1.10.0',701,1);
  if mandatory is distinct from old_android || '{"mode":"mandatory","target_version":"1.10.0","target_build":701,"revision":2}'::jsonb then
    raise exception 'Android did not save its independent build threshold.';
  end if;
  reset role;
  set local role authenticated;
  if public.get_player_update_policy('ios') is distinct from recommended
     or public.get_player_update_policy('android') is distinct from mandatory then
    raise exception 'Signed-in reads differ from saved policies.';
  end if;
  reset role;
  saved := public.admin_save_player_update_policy(actor,'android','normal','1.10.0',701,2);
  if saved is distinct from old_android || '{"revision":3}'::jsonb
     or public.get_player_update_policy('ios') is distinct from recommended then
    raise exception 'Turning off Android must clear its target and leave iOS unchanged.';
  end if;
  if (select count(*) from public.admin_audit_events
      where actor_referee_id=actor and action='PLAYER_UPDATE_POLICY_CHANGED') <> 3
     or not exists (
       select from public.admin_audit_events a join fieldrush_private.player_update_policies p on p.policy_id=a.entity_id
       where p.platform='android' and a.actor_referee_id=actor and a.entity_type='POLICY'
         and a.before_state=mandatory and a.after_state=saved
     ) then
    raise exception 'Audit records must capture only successful changes and preserve actor, platform and states.';
  end if;
end;
$verify$;
select 'Player update policy checks passed' as result;
