-- Checkable before sign-in. The app owns the store destination and compares
-- version components numerically, then the optional build on the same version.
create table fieldrush_private.player_update_policies (
  platform text primary key check (platform in ('ios', 'android')),
  policy_id uuid not null unique default gen_random_uuid(),
  mode text not null default 'normal' check (mode in ('normal', 'recommended', 'mandatory')),
  target_version text,
  target_build integer check (target_build > 0),
  revision integer not null default 1 check (revision > 0),
  constraint player_update_target check (
    case when mode = 'normal' then target_version is null and target_build is null
    else target_version is not null
      and target_version ~ '^(0|[1-9][0-9]{0,8})([.](0|[1-9][0-9]{0,8})){2}$'
    end
  )
);
alter table fieldrush_private.player_update_policies enable row level security;
revoke all on fieldrush_private.player_update_policies from public, anon, authenticated, service_role;
insert into fieldrush_private.player_update_policies(platform) values ('ios'), ('android');

create function public.get_player_update_policy(p_platform text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  policy jsonb;
begin
  select jsonb_build_object(
    'platform', platform, 'mode', mode, 'target_version', target_version,
    'target_build', target_build, 'revision', revision
  ) into policy from fieldrush_private.player_update_policies where platform = p_platform;
  if not found then
    raise exception 'Choose iOS or Android.' using errcode = '22023';
  end if;
  return policy;
end;
$$;
revoke all on function public.get_player_update_policy(text) from public;
grant execute on function public.get_player_update_policy(text) to anon, authenticated, service_role;

create function public.admin_save_player_update_policy(
  p_admin_id uuid, p_platform text, p_mode text, p_target_version text,
  p_target_build integer, p_expected_revision integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  current_policy fieldrush_private.player_update_policies%rowtype;
  previous jsonb;
  saved jsonb;
begin
  -- Lock the specific platform before comparing revisions. Concurrent changes
  -- to the other platform are independent. Check staff after any lock wait.
  select * into current_policy from fieldrush_private.player_update_policies
    where platform = p_platform for update;
  if not found then
    raise exception 'Choose iOS or Android.' using errcode = '22023';
  end if;
  perform 1 from public.referee_profiles where profile_id = p_admin_id for share;
  if auth.role() is distinct from 'service_role' or not public.is_active_moderation_admin(p_admin_id) then
    raise exception 'Active administrator access is required.' using errcode = '42501';
  end if;
  if p_expected_revision is null or p_expected_revision < 1 or
     p_mode is null or p_mode not in ('normal', 'recommended', 'mandatory') then
    raise exception 'Choose a valid update mode and revision.' using errcode = '22023';
  end if;
  if current_policy.revision <> p_expected_revision then
    raise exception 'This update policy changed. Refresh before saving again.' using errcode = '40001';
  end if;

  previous := public.get_player_update_policy(p_platform);
  begin
    -- Switching back to normal always clears the previous target.
    update fieldrush_private.player_update_policies
      set mode = p_mode,
          target_version = case when p_mode <> 'normal' then p_target_version end,
          target_build = case when p_mode <> 'normal' then p_target_build end,
          revision = revision + 1
      where platform = p_platform;
  exception when check_violation then
    raise exception 'Enter a version like 1.0.5 and leave the build blank or enter a positive integer.'
      using errcode = '22023';
  end;
  saved := public.get_player_update_policy(p_platform);
  insert into public.admin_audit_events(
    actor_referee_id, action, entity_type, entity_id, reason, before_state, after_state
  ) values (
    p_admin_id, 'PLAYER_UPDATE_POLICY_CHANGED', 'POLICY', current_policy.policy_id,
    'Administrator updated the player app update policy.', previous, saved
  );
  return saved;
end;
$$;
revoke all on function public.admin_save_player_update_policy(uuid, text, text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.admin_save_player_update_policy(uuid, text, text, text, integer, integer)
  to service_role;
