-- FIELDRUSH_7V7 identifies the existing USD ruleset on the wire. Capacity
-- and the individual position quotas describe the actual size of a game.
alter table public.open_queue_games
  drop constraint open_queue_games_versioned_format_check,
  add constraint open_queue_games_versioned_format_check check (
    (format_version = 'LEGACY_6V6' and capacity = 12 and goalkeeper_capacity = 2
      and defender_capacity = 4 and midfielder_capacity = 4 and attacker_capacity = 2
      and currency = 'BHD' and timezone = 'Asia/Bahrain')
    or (format_version = 'FIELDRUSH_7V7' and capacity between 10 and 22
      and goalkeeper_capacity = 2 and midfielder_capacity = 0
      and defender_capacity between 0 and 20 and defender_capacity % 2 = 0
      and attacker_capacity between 0 and 20 and attacker_capacity % 2 = 0
      and capacity = goalkeeper_capacity + defender_capacity + attacker_capacity
      and (capacity = 14 or participation_rules_version = 's0-configurable-v1')
      and currency = 'USD' and market_city_id is not null and price_fils % 10 = 0)
  );

alter table public.game_schedules
  drop constraint game_schedules_formation_check,
  drop constraint game_schedules_minimum_players_check,
  add constraint game_schedules_formation_check check (
    goalkeepers_per_side = 1 and defenders_per_side between 0 and 10
    and attackers_per_side between 0 and 10 and defenders_per_side + attackers_per_side between 4 and 10
    and (participation_rules_version = 's0-configurable-v1' or defenders_per_side + attackers_per_side = 6)
  ),
  add constraint game_schedules_minimum_players_check check (
    minimum_players between 2 and 2 * (1 + defenders_per_side + attackers_per_side)
  );

alter table fieldrush_rating_private.season_zero_matches
  drop constraint season_zero_matches_minimum_players_check,
  add constraint season_zero_matches_minimum_players_check check (minimum_players between 2 and 22);

create or replace function public.assert_fieldrush_solo_formation(
  goalkeepers_per_side integer, defenders_per_side integer, attackers_per_side integer
) returns void language plpgsql immutable set search_path=public,pg_temp as $$
begin
  if goalkeepers_per_side is distinct from 1 or defenders_per_side is null or attackers_per_side is null
    or defenders_per_side not between 0 and 10 or attackers_per_side not between 0 and 10
    or defenders_per_side + attackers_per_side not between 4 and 10 then
    raise exception 'Each team needs 1 keeper and 4 to 10 outfield players.' using errcode='22023';
  end if;
end;
$$;

-- Modify just the size assumptions in the installed RPCs. Fail the migration
-- on a contract mismatch instead of installing a partially updated writer.
create function pg_temp.patch_solo_size(target regprocedure, changes text[][])
returns void language plpgsql as $$
declare
  definition text := pg_get_functiondef(target);
  edit text[];
begin
  foreach edit slice 1 in array changes loop
    if position(edit[1] in definition) = 0 then
      raise exception 'Changed function %: missing %',target,edit[1];
    end if;
    definition := replace(definition,edit[1],edit[2]);
  end loop;
  execute definition;
end;
$$;

do $writers$
begin
  perform pg_temp.patch_solo_size(
    'public.admin_create_open_queue_game(uuid,uuid,timestamptz,integer,text,integer,integer,integer,integer,integer,integer)',
    array[
      ['midfielder_capacity,attacker_capacity)', 'midfielder_capacity,attacker_capacity,capacity)'],
      ['attackers_per_side_to_use*2) returning',
       'attackers_per_side_to_use*2,2*(1+defenders_per_side_to_use+attackers_per_side_to_use)) returning']
    ]);
  perform pg_temp.patch_solo_size(
    'public.admin_create_open_queue_game_with_minimum(uuid,uuid,timestamptz,integer,text,integer,integer,integer,integer,integer,integer,integer)',
    array[
      ['if minimum_players_to_use is null or minimum_players_to_use not between 2 and 14 then',
       'perform public.assert_fieldrush_solo_formation(goalkeepers_per_side_to_use, defenders_per_side_to_use, attackers_per_side_to_use);
  if minimum_players_to_use is null or minimum_players_to_use not between 2 and 2*(1+defenders_per_side_to_use+attackers_per_side_to_use) then'],
      [$old$'Minimum players must be a whole number from 2 to 14.' using$old$,
       $new$'Minimum players must be a whole number from 2 to %.',2*(1+defenders_per_side_to_use+attackers_per_side_to_use) using$new$]
    ]);
  perform pg_temp.patch_solo_size('public.admin_save_game_schedule(uuid,uuid,jsonb)',array[
    [$old$if (merged->>'minimum_players')::integer not between 2 and 14 then raise exception 'Minimum players must be between 2 and 14.'; end if;$old$,
     $new$if (merged->>'minimum_players')::integer not between 2 and
      2*(1+(merged->>'defenders_per_side')::integer+(merged->>'attackers_per_side')::integer) then
    raise exception 'Minimum players must be between 2 and the selected game capacity.';
  end if;$new$]
  ]);
  perform pg_temp.patch_solo_size('fieldrush_private.generate_game_schedule(uuid)',array[
    ['attacker_capacity,minimum_players,participation_rules_version)',
     'attacker_capacity,capacity,minimum_players,participation_rules_version)'],
    ['s.attackers_per_side*2,s.minimum_players,',
     's.attackers_per_side*2,2*(1+s.defenders_per_side+s.attackers_per_side),s.minimum_players,']
  ]);

  -- Resizing uses the same formation lock as a role edit, including the
  -- existing checks for payment attempts, cancelled bookings and clock activity.
  perform pg_temp.patch_solo_size('public.protect_open_queue_format_version()',array[
    ['new.currency,new.capacity,new.timezone','new.currency,new.timezone'],
    ['old.currency,old.capacity,old.timezone','old.currency,old.timezone'],
    ['(new.goalkeeper_capacity,new.defender_capacity,','(new.capacity,new.goalkeeper_capacity,new.defender_capacity,'],
    ['(old.goalkeeper_capacity,old.defender_capacity,','(old.capacity,old.goalkeeper_capacity,old.defender_capacity,']
  ]);
  perform pg_temp.patch_solo_size('public.admin_update_open_queue_game_formation(uuid,uuid,integer,integer,integer,text)',array[
    ['update public.open_queue_games set goalkeeper_capacity=',
     $new$if before_game.minimum_players > 2*(1+defenders_per_side_to_use+attackers_per_side_to_use) then
    raise exception 'The saved minimum exceeds the selected game capacity.';
  end if;
  update public.open_queue_games set capacity=2*(1+defenders_per_side_to_use+attackers_per_side_to_use),goalkeeper_capacity=$new$],
    ['where id=before_game.id returning * into saved;',
     $new$where id=before_game.id returning * into saved;
  if before_game.capacity <> saved.capacity then
    update public.match_reliability_terms
      set policy_snapshot=jsonb_set(policy_snapshot,'{solo,playersPerSide}',to_jsonb(saved.capacity/2))
      where open_queue_game_id=saved.id and match_kind='SOLO';
  end if;$new$]
  ]);
end;
$writers$;


-- Each unit is a solo player or an indivisible accepted party. Enumerating
-- every 22-player mask and summing 22 rows for each would be too slow for
-- booking. Build two sets of at most 2^11 subtotals and join compatible sets.
-- Equal subtotals retain the smallest mask for the existing deterministic ties.
create function fieldrush_rating_private.balanced_solo_white_team(
  game_to_use uuid, allow_partial boolean, include_future boolean
) returns uuid[] language sql stable set search_path=public,pg_temp as $$
  with recursive game as (
    select * from public.open_queue_games where id=game_to_use
  ), participants as (
    select b.id,b.role,b.team,coalesce(r.skill_rating,1200) as sr,
      coalesce('party:'||p.id::text,'booking:'||b.id::text) as unit_key
    from public.open_queue_bookings b
    left join public.fieldrush_player_rating_tracks r
      on r.profile_id=b.profile_id and r.rating_track=public.fieldrush_rating_track(b.role)
    left join public.open_queue_party_members m
      on m.game_id=b.game_id and m.profile_id=b.profile_id and m.status='ACCEPTED'
    left join public.open_queue_parties p on p.id=m.party_id and p.game_id=b.game_id and p.status='ACTIVE'
    where b.game_id=game_to_use and b.status='CONFIRMED'
  ), grouped as (
    select unit_key,array_agg(id order by id) as ids,sum(sr)::bigint as sr,
      count(*) filter (where role='GK')::integer as gk,
      count(*) filter (where role='DEF')::integer as def,
      count(*) filter (where role='MID')::integer as mid,
      count(*) filter (where role='ATT')::integer as att,
      allow_partial and bool_or(team='WHITE') as keep_white,
      allow_partial and bool_or(team='BLACK') as keep_black
    from participants group by unit_key
    union all
    -- For party feasibility, fill vacant positions with zero-rated placeholders.
    select 'future:'||slot.role||':'||i,'{}'::uuid[],0,
      (slot.role='GK')::integer,(slot.role='DEF')::integer,
      (slot.role='MID')::integer,(slot.role='ATT')::integer,false,false
    from game g cross join lateral (values ('GK',g.goalkeeper_capacity),('DEF',g.defender_capacity),
      ('MID',g.midfielder_capacity),('ATT',g.attacker_capacity)) slot(role,quota)
    cross join lateral generate_series(1,slot.quota-(select count(*) from participants where role=slot.role)) i
    where include_future
  ), units as (
    select *, (row_number() over (order by unit_key)-1)::integer as idx from grouped
  ), totals as (
    select count(*)::integer as unit_count,sum(gk+def+mid+att)::integer as n,
      sum(sr) as sr,sum(gk) as gk,sum(def) as def,sum(mid) as mid,sum(att) as att
    from units
  ), subsets(idx,mask,sr,gk,def,mid,att) as (
    select start_idx,0::bigint,0::bigint,0,0,0,0
    from totals t cross join game g cross join (values (0),(1)) halves(start_idx)
    where t.n<=g.capacity and t.gk<=g.goalkeeper_capacity and t.def<=g.defender_capacity
      and t.mid<=g.midfielder_capacity and t.att<=g.attacker_capacity
      and (case when allow_partial then
        t.n>=case when g.participation_rules_version='s0-configurable-v1' then g.minimum_players else 10 end
        else t.n=g.capacity end)
    union all
    select s.idx+2,s.mask | (pick::bigint<<s.idx),s.sr+pick*u.sr,
      s.gk+pick*u.gk,s.def+pick*u.def,s.mid+pick*u.mid,s.att+pick*u.att
    from subsets s join units u on u.idx=s.idx cross join (values (0),(1)) choices(pick)
    where (pick=1 or u.keep_white is not true) and (pick=0 or u.keep_black is not true)
      and (allow_partial or s.idx<>0 or pick=1)
  ), halves as materialized (
    select idx%2 as part,min(mask) as mask,sr,gk,def,mid,att,gk+def+mid+att as n
    from subsets where idx >= (select unit_count from totals)
    group by idx%2,sr,gk,def,mid,att
  ), best as (
    select a.mask | b.mask as mask
    from halves a cross join halves b cross join game g cross join totals t
    cross join lateral (select a.n+b.n as n,a.sr+b.sr as sr) side
    where a.part=0 and b.part=1
      and a.gk+b.gk between t.gk-g.goalkeeper_capacity/2 and g.goalkeeper_capacity/2
      and a.def+b.def between t.def-g.defender_capacity/2 and g.defender_capacity/2
      and a.mid+b.mid between t.mid-g.midfielder_capacity/2 and g.midfielder_capacity/2
      and a.att+b.att between t.att-g.attacker_capacity/2 and g.attacker_capacity/2
      and least(side.n,t.n-side.n)>=case
        when allow_partial and g.participation_rules_version='s0-standard-v1' then 5 else 1 end
    order by abs(2*side.n-t.n),
      abs(side.sr::numeric/side.n - (t.sr-side.sr)/(t.n-side.n)),mask
    limit 1
  )
  select array(select id from units u cross join lateral unnest(u.ids) id
    where (best.mask & (1::bigint<<u.idx))<>0 order by id)
  from best;
$$;
revoke all on function fieldrush_rating_private.balanced_solo_white_team(uuid,boolean,boolean)
  from public,anon,authenticated,service_role;

create or replace function fieldrush_rating_private.season_zero_white_assignment(game_to_use uuid)
returns uuid[] language sql stable security definer set search_path=public,pg_temp as $$
  select fieldrush_rating_private.balanced_solo_white_team(game_to_use,true,false);
$$;
create or replace function public.find_open_queue_white_assignment(game_id_to_use uuid,include_future boolean)
returns uuid[] language sql security definer set search_path=public,pg_temp as $$
  select fieldrush_rating_private.balanced_solo_white_team(game_id_to_use,false,include_future);
$$;


-- Old snapshot inputs have seven slots. A size only needs to be carried into
-- the rating evidence for games using a different capacity. Once booked,
-- capacity is immutable even across result corrections.
create function fieldrush_rating_private.solo_side_size(data jsonb)
returns integer language plpgsql immutable parallel safe set search_path=pg_catalog as $$
declare side_size integer;
begin
  if not data ? 'players_per_side' then return 7; end if;
  side_size := fieldrush_rating_private.season_zero_sr_integer(data->'players_per_side','players_per_side',5);
  if side_size > 11 then raise exception 'Maximum team size is 11.' using errcode='22023'; end if;
  return side_size;
end;
$$;
create function fieldrush_rating_private.season_zero_headcount_ready(
  version text, minimum integer, a integer, b integer, side_size integer
) returns boolean language sql immutable parallel safe set search_path=pg_catalog as $$
  select coalesce(case version
    when 's0-configurable-v1' then side_size between 5 and 11
      and a between 1 and side_size and b between 1 and side_size
      and minimum between 2 and side_size*2 and a+b >= minimum
    when 's0-standard-v1' then side_size=7 and a between 5 and 7 and b between 5 and 7
    else false end,false);
$$;
revoke all on function fieldrush_rating_private.solo_side_size(jsonb),
  fieldrush_rating_private.season_zero_headcount_ready(text,integer,integer,integer,integer)
  from public,anon,authenticated,service_role;

do $assignments$
begin
  perform pg_temp.patch_solo_size('public.referee_assign_season_zero_teams(uuid,uuid,uuid)',array[
    ['booked>14','booked>g.capacity'],
    ['no more than fourteen','no more than the game capacity']
  ]);
  perform pg_temp.patch_solo_size('public.referee_rebalance_season_zero_match(uuid,uuid,uuid,jsonb,text)',array[
    ['jsonb_array_length(moves_input) not between 1 and 14','jsonb_array_length(moves_input) not between 1 and 22'],
    ['one to fourteen player moves','one to 22 player moves'],
    ['Season 0 seven-a-side game','Season 0 solo game'],
    ['total_booked>14','total_booked>g.capacity'],
    ['actual_count>7','actual_count>g.capacity/2'],
    ['Each final booked team must contain no more than seven players.', 'Each team must fit its saved formation.']
  ]);
  perform pg_temp.patch_solo_size('public.admin_assign_unassigned_open_queue_players(uuid,uuid,uuid,jsonb)',array[
    ['jsonb_array_length(assignments_input) not between 1 and 14','jsonb_array_length(assignments_input) not between 1 and 22'],
    ['one to fourteen unassigned players','one to 22 unassigned players']
  ]);
  perform pg_temp.patch_solo_size('fieldrush_rating_private.apply_referee_solo_match_record(uuid,uuid,uuid,integer,jsonb)',array[
    ['jsonb_array_length(arrivals)>14','jsonb_array_length(arrivals)>g.capacity'],
    ['Choose at most fourteen original booked players.', 'Arrivals cannot exceed the game capacity.']
  ]);
  perform pg_temp.patch_solo_size('fieldrush_rating_private.solo_stream_ready(uuid,timestamptz)',array[
    ['white_count between 1 and 7 and black_count between 1 and 7',
     'white_count between 1 and game.capacity/2 and black_count between 1 and game.capacity/2']
  ]);
  perform pg_temp.patch_solo_size('public.referee_season_zero_action(uuid,uuid,uuid,integer,jsonb)',array[
    ['minimum_players,active_a,active_b)', 'minimum_players,active_a,active_b,g.capacity/2)']
  ]);
end;
$assignments$;

do $ratings$
declare target regprocedure;
begin
  perform pg_temp.patch_solo_size('fieldrush_rating_private.season_zero_input(uuid,integer)',array[
    ['from fieldrush_rating_private.season_zero_matches where game_id=game_to_use;',
     $new$|| case when g.capacity<>14 then jsonb_build_object('players_per_side',g.capacity/2) else '{}'::jsonb end
  from fieldrush_rating_private.season_zero_matches
  join (select id,capacity from public.open_queue_games) g on g.id=game_id
  where game_id=game_to_use;$new$]
  ]);

  -- The new overload keeps the previous five-argument interval contract intact.
  perform pg_temp.patch_solo_size(
    'fieldrush_rating_private.season_zero_sr_interval_configurable(jsonb,integer,integer,boolean,integer)',array[
      ['running boolean, minimum integer)','running boolean, minimum integer, side_size integer)'],
      ['minimum,actual_a,actual_b)','minimum,actual_a,actual_b,side_size)'],
      ['between actual_a and 7','between actual_a and side_size'],
      ['between actual_b and 7','between actual_b and side_size'],
      ['one to seven actual players per side','at least one player per side within the booked capacity']
    ]);

  foreach target in array array[
    'fieldrush_rating_private.calculate_season_zero_sr(jsonb)'::regprocedure,
    'fieldrush_rating_private.normalize_season_zero_sr(jsonb)'::regprocedure
  ] loop
    perform pg_temp.patch_solo_size(target,array[
      ['if minimum>14 then','if minimum>2*fieldrush_rating_private.solo_side_size(data) then'],
      ['Minimum players cannot exceed 14','Minimum players cannot exceed the game capacity']
    ]);
  end loop;

  foreach target in array array[
    'fieldrush_rating_private.normalize_season_zero_sr_configurable(jsonb)'::regprocedure,
    'fieldrush_rating_private.normalize_season_zero_sr_referee_ended_configurable(jsonb)'::regprocedure
  ] loop
    perform pg_temp.patch_solo_size(target,array[
      ['core jsonb;', 'core jsonb;
  side_size integer := fieldrush_rating_private.solo_side_size(data);'],
      ['if assigned_a > 7 or assigned_b > 7 then','if assigned_a > side_size or assigned_b > side_size then'],
      ['Final booked roster cannot exceed seven players per side','Final booked roster exceeds the saved team size'],
      [$old$running, (data->>'minimum_players')::integer);$old$,
       $new$running, (data->>'minimum_players')::integer, side_size);$new$],
      ['perform fieldrush_rating_private.calculate_season_zero_sr(core);',
       $new$if side_size <> 7 then core := core || jsonb_build_object('players_per_side',side_size); end if;
  perform fieldrush_rating_private.calculate_season_zero_sr(core);$new$]
    ]);
  end loop;
  foreach target in array array[
    'fieldrush_rating_private.calculate_season_zero_sr_configurable(jsonb)'::regprocedure,
    'fieldrush_rating_private.calculate_season_zero_sr_referee_ended_configurable(jsonb)'::regprocedure
  ] loop
    perform pg_temp.patch_solo_size(target,array[
      ['manpower < -6 or manpower > 6','abs(manpower) > fieldrush_rating_private.solo_side_size(data)-1'],
      ['the one-to-seven format','the saved team size']
    ]);
  end loop;
end;
$ratings$;
revoke all on function fieldrush_rating_private.season_zero_sr_interval_configurable(jsonb,integer,integer,boolean,integer,integer)
  from public,anon,authenticated,service_role;
drop function pg_temp.patch_solo_size(regprocedure,text[][]);
