-- The city is the player's explicit game preference. It is separate from the
-- city earned on the ladder and never changes just because a player travels.
-- Preserve existing catalog settings, including a city deliberately disabled.
insert into public.fieldrush_cities(id,display_name,state,country_code,timezone,active)
values ('bahrain','Bahrain','BH','BH','Asia/Bahrain',true)
on conflict(id) do nothing;

-- This zero-argument helper can be evaluated once per statement in player RLS.
-- Accounts and pre-city clients have the same Phoenix default as signup.
create function fieldrush_private.my_game_city()
returns text language sql stable security definer set search_path=pg_catalog,pg_temp as $$
  select coalesce((select preferred_city_id from fieldrush_private.accounts where user_id=auth.uid()),'phoenix');
$$;
revoke all on function fieldrush_private.my_game_city() from public,anon,authenticated;
grant execute on function fieldrush_private.my_game_city() to authenticated;

-- Scope the table and its live child records as well as the definer RPCs.
-- Completed games remain linkable from global profiles, goals and replays.
-- A player's own cancellation record remains available after switching.
alter policy "Open Queue games are readable by authenticated users" on public.open_queue_games
  using (market_city_id=(select fieldrush_private.my_game_city())
    or status='FINAL'
    or (status='CANCELLED' and exists(select 1 from public.open_queue_bookings b
      where b.game_id=open_queue_games.id and b.profile_id=(select auth.uid())))
    or (select public.current_fieldrush_staff_id()) is not null);
do $region$
declare child text;
begin
  foreach child in array array['clock_states','goals','events','blue_cards','broadcasts'] loop
    execute format('create policy regional_game_access on public.%I as restrictive for select to authenticated
      using (exists (select 1 from public.open_queue_games g where g.id=game_id))','open_queue_'||child);
  end loop;
end;
$region$;

create function fieldrush_private.require_game_region(game_to_check uuid)
returns void language plpgsql stable set search_path=pg_catalog,pg_temp as $$
begin
  if auth.uid() is not null and exists(
    select 1 from public.open_queue_games g
    where g.id=game_to_check and g.market_city_id is distinct from fieldrush_private.my_game_city()
      and g.status<>'FINAL' and not (g.status='CANCELLED' and exists(
        select 1 from public.open_queue_bookings b where b.game_id=g.id and b.profile_id=auth.uid()))
  ) and public.current_fieldrush_staff_id() is null then
    raise exception 'This game is outside your selected region.' using errcode='FR001';
  end if;
end;
$$;
revoke all on function fieldrush_private.require_game_region(uuid) from public,anon,authenticated,service_role;

-- Apply the condition under the existing rating, player-safety and attendance
-- wrappers. In particular it must run before LIMIT, even on older clients.
do $region$
declare target regprocedure; d text;
begin
  foreach target in array array[
    'public.list_open_queue_games_before_sr_privacy()'::regprocedure,
    'public.list_open_queue_games_for_market_before_sr_privacy(text)'::regprocedure,
    'public.list_open_queue_games_for_city_before_sr_privacy(text)'::regprocedure,
    'public.list_open_queue_fixture_games_before_sr_privacy()'::regprocedure
  ] loop
    d:=pg_get_functiondef(target);
    execute fieldrush_rating_private.replace_required(d,
      'from public.open_queue_games game',
      'from public.open_queue_games game
  join (select fieldrush_private.my_game_city() as preferred_id) pref on pref.preferred_id=game.market_city_id');
  end loop;

  d:=pg_get_functiondef('public.get_open_queue_match_detail(uuid)'::regprocedure);
  execute fieldrush_rating_private.replace_required(d,'detail := public.get_open_queue_match_detail_before_replay_scan(',
    'perform fieldrush_private.require_game_region(game_id_to_use);
  detail := public.get_open_queue_match_detail_before_replay_scan(');

  d:=pg_get_functiondef('public.get_match_reliability_context(text,uuid)'::regprocedure);
  execute fieldrush_rating_private.replace_required(d,'  select * into terms_to_use',
    $edit$  if normalized_kind='SOLO' and not can_view_roster then
    perform fieldrush_private.require_game_region(match_id_to_use);
  end if;
  select * into terms_to_use$edit$);

  d:=pg_get_functiondef('public.preview_open_queue_booking_cost(uuid,text)'::regprocedure);
  execute fieldrush_rating_private.replace_required(d,'  select * into game_to_book',
    '  perform fieldrush_private.require_game_region(game_id_to_book);
  select * into game_to_book');
end;
$region$;

-- One set of commitments for registration and city changes. The existing
-- actual-kickoff deadline, released outcomes and reserve/roster rules apply.
create function fieldrush_private.player_game_commitments(player uuid)
returns table(kind text,match_id uuid) language sql stable set search_path=pg_catalog,pg_temp as $$
  select 'SOLO',g.id from public.open_queue_bookings b
  join public.open_queue_games g on g.id=b.game_id
  where b.profile_id=player and b.status='CONFIRMED'
    and public.player_game_blocks_registration(g.status,public.player_game_registration_end_at(g),g.operational_state)
    and not exists(select 1 from public.current_match_attendance_records a
      where a.match_kind='SOLO' and a.open_queue_game_id=g.id and a.profile_id=b.profile_id and a.booking_id=b.id
        and a.outcome in ('NO_SHOW','EXCUSED','FIELD_CANCELLED','CANCELLED_EARLY','CANCELLED_LATE','CANCELLED_VERY_LATE'))
  union all
  select 'CLAN',f.id from public.fixture_reliability_roster_history r
  join public.fixtures f on f.id=r.fixture_id
  where r.profile_id=player and r.status='CONFIRMED'
    and public.player_game_blocks_registration(f.status,public.fixture_end_at(f.match_date,f.time_slot),f.operational_state)
    and not exists(select 1 from public.current_match_attendance_records a
      where a.match_kind='CLAN' and a.fixture_id=f.id and a.profile_id=r.profile_id
        and a.outcome in ('NO_SHOW','EXCUSED','FIELD_CANCELLED','CANCELLED_EARLY','CANCELLED_LATE','CANCELLED_VERY_LATE'))
  union all
  select r.match_kind,coalesce(g.id,f.id) from public.match_reserve_assignments r
  left join public.open_queue_games g on g.id=r.open_queue_game_id
  left join public.fixtures f on f.id=r.fixture_id
  where r.profile_id=player and r.status='ACTIVE'
    and public.player_game_blocks_registration(coalesce(g.status,f.status),
      coalesce(public.player_game_registration_end_at(g),public.fixture_end_at(f.match_date,f.time_slot)),
      coalesce(g.operational_state,f.operational_state))
    and not exists(select 1 from public.current_match_attendance_records a
      where a.match_kind=r.match_kind and coalesce(a.open_queue_game_id,a.fixture_id)=coalesce(r.open_queue_game_id,r.fixture_id)
        and a.profile_id=r.profile_id and a.outcome in ('NO_SHOW','EXCUSED','FIELD_CANCELLED','CANCELLED_EARLY','CANCELLED_LATE','CANCELLED_VERY_LATE'));
$$;
revoke all on function fieldrush_private.player_game_commitments(uuid) from public,anon,authenticated,service_role;

-- Booking, quoting, payment creation, reserves and reactivation all use this
-- lock. Recheck the current account preference AFTER obtaining it. An older
-- quote cannot start a checkout after the player moved to a different city.
create or replace function public.assert_player_has_one_game(
  profile_id_to_check uuid,match_kind_to_ignore text,match_id_to_ignore uuid,include_checkouts boolean default false
) returns void language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  if profile_id_to_check is null or match_id_to_ignore is null or match_kind_to_ignore not in ('SOLO','CLAN') then
    raise exception 'A player and game are required for registration.' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(hashtext(profile_id_to_check::text)::bigint);
  if match_kind_to_ignore='SOLO' and exists (
    select 1 from public.open_queue_games g
    join fieldrush_private.accounts a on a.user_id=profile_id_to_check
    -- Pre-catalog LEGACY_6V6 rows have no market. Keep the private roster
    -- correction path for them. Discovery, public detail and quotes still
    -- reject unscoped games, and all bookable USD games require a market.
    where g.id=match_id_to_ignore and g.market_city_id is not null
      and g.market_city_id<>a.preferred_city_id
  ) then
    raise exception 'This game is outside your selected region.' using errcode='FR001';
  end if;
  if exists(select 1 from fieldrush_private.player_game_commitments(profile_id_to_check) c
    where (c.kind,c.match_id) is distinct from (match_kind_to_ignore,match_id_to_ignore)) then
    raise exception 'You can only be registered in one upcoming or active game. Finish or cancel your current game before booking another.';
  end if;
  if include_checkouts and exists (
    select 1 from public.payment_intents i
    where i.profile_id=profile_id_to_check and i.purpose='SOLO_BOOKING'
      and i.status in ('PENDING','CAPTURED')
      and not (match_kind_to_ignore='SOLO' and i.payload->>'game_id'=match_id_to_ignore::text)
  ) then
    raise exception 'Finish or cancel your earlier game checkout before booking another game.';
  end if;
end;
$$;

create function public.get_my_fieldrush_city_lock()
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,pg_temp as $$
declare caller uuid:=fieldrush_private.require_user(); pending record; current_game record;
begin
  -- A provider-backed pending attempt can settle after local expiry. Only a
  -- confirmed terminal state releases it. A pending refund is not a payment.
  select case when i.purpose='SOLO_BOOKING' then i.payload->>'game_id' end as game_id
    into pending from public.payment_intents i
    where i.profile_id=caller and i.status in ('PENDING','CAPTURED')
    order by i.created_at desc,i.id limit 1;
  if found then return jsonb_build_object('reason','PAYMENT','game_id',pending.game_id); end if;
  select c.kind,c.match_id into current_game from fieldrush_private.player_game_commitments(caller) c
    order by c.kind desc,c.match_id limit 1;
  if found then return jsonb_build_object('reason','BOOKING','game_id',current_game.match_id,'match_kind',current_game.kind); end if;
  return jsonb_build_object('reason',null,'game_id',null);
end;
$$;
revoke all on function public.get_my_fieldrush_city_lock() from public,anon,authenticated;
grant execute on function public.get_my_fieldrush_city_lock() to authenticated;

create or replace function public.set_my_fieldrush_city(city_id_to_use text)
returns jsonb language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare caller uuid:=fieldrush_private.require_user(); prior text; blocked text;
begin
  perform pg_advisory_xact_lock(hashtext(caller::text)::bigint);
  perform 1 from public.fieldrush_cities where id=city_id_to_use and active for share;
  if not found then raise exception 'Choose an available city.'; end if;
  select preferred_city_id into prior from fieldrush_private.accounts where user_id=caller and status='active' for update;
  if not found then raise exception 'Finish creating your account first.'; end if;
  if prior is distinct from city_id_to_use then
    blocked:=public.get_my_fieldrush_city_lock()->>'reason';
    if blocked='BOOKING' then raise exception 'Finish your game before switching cities.' using errcode='FR002'; end if;
    if blocked='PAYMENT' then raise exception 'Wait for your payment to finish before switching cities.' using errcode='FR003'; end if;
    update fieldrush_private.accounts set preferred_city_id=city_id_to_use where user_id=caller;
  end if;
  return public.get_my_fieldrush_account();
end;
$$;

-- New replacement alerts and push dispatch already check preferred_city_id.
-- Also hide old availability/reminder receipts from earlier regions when a
-- client refreshes the inbox. Preserve cancellation, refund and replay records.
create policy regional_game_alerts on public.notifications as restrictive for select to authenticated
  using (related_entity_type is distinct from 'OPEN_QUEUE_GAME'
    or type not in ('OPEN_QUEUE_REPLACEMENT_AVAILABLE','SOLO_TEAM_READY','SOLO_TEAM_CHANGED','SOLO_GAME_CHANGED','GAME_REMINDER')
    or exists(select 1 from public.open_queue_games g
      where g.id=notifications.related_entity_id and g.market_city_id=(select fieldrush_private.my_game_city())));

do $region$
declare d text;
begin
  d:=pg_get_functiondef('public.list_my_open_queue_party_invite_notifications()'::regprocedure);
  execute fieldrush_rating_private.replace_required(d,'where notification.recipient_profile_id=user_id',
    'where notification.recipient_profile_id=user_id
       and (game.market_city_id=fieldrush_private.my_game_city() or (game.market_city_id is null and exists(
         select 1 from public.open_queue_bookings b where b.game_id=game.id
           and b.profile_id=user_id and b.status=''CONFIRMED'')))');
end;
$region$;

-- The service-side push dispatcher and the tap-to-open resolver run as
-- definers. Check the recipient's saved city again at delivery, including
-- pending invitations that refer to a party membership instead of a game.
create function fieldrush_private.game_alert_in_region(n public.notifications)
returns boolean language sql stable set search_path=pg_catalog,pg_temp as $$
  select case
    when n.type='OPEN_QUEUE_PARTY_INVITE' then exists(
      select 1 from public.open_queue_party_members m
      join public.open_queue_games g on g.id=m.game_id
      join fieldrush_private.accounts a on a.user_id=m.profile_id
      where m.id=n.related_entity_id and m.profile_id=n.recipient_profile_id
        and (a.preferred_city_id=g.market_city_id or (g.market_city_id is null and exists(
          select 1 from public.open_queue_bookings b where b.game_id=g.id
            and b.profile_id=m.profile_id and b.status='CONFIRMED'))))
    when n.related_entity_type='OPEN_QUEUE_GAME' and n.type in
      ('OPEN_QUEUE_REPLACEMENT_AVAILABLE','SOLO_TEAM_READY','SOLO_TEAM_CHANGED','SOLO_GAME_CHANGED','GAME_REMINDER')
    then exists(select 1 from public.open_queue_games g join fieldrush_private.accounts a
      on a.user_id=n.recipient_profile_id and a.preferred_city_id=g.market_city_id where g.id=n.related_entity_id)
    else true end;
$$;
revoke all on function fieldrush_private.game_alert_in_region(public.notifications) from public,anon,authenticated,service_role;
do $region$
declare d text;
begin
  d:=pg_get_functiondef('fieldrush_private.notification_source_is_current(uuid)'::regprocedure);
  execute fieldrush_rating_private.replace_required(d,
    'if not found then return false; end if;',
    'if not found or not fieldrush_private.game_alert_in_region(n) then return false; end if;');
  d:=pg_get_functiondef('public.my_fieldrush_party_receipt_is_visible(uuid)'::regprocedure);
  execute fieldrush_rating_private.replace_required(d,'and not fieldrush_safety_private.party_receipt_blocked(n.id)',
    'and fieldrush_private.game_alert_in_region(n) and not fieldrush_safety_private.party_receipt_blocked(n.id)');
end;
$region$;

notify pgrst,'reload schema';
