-- A deliberate transfer may put more defenders or attackers on one side than
-- the saved formation. A later cancellation clears the assignment timestamp
-- but retains the other players' teams. Recognize that split from the retained
-- bookings themselves. No persistent override applies to future fresh draws.
create function fieldrush_rating_private.retained_solo_outfield_split(game_to_use uuid)
returns boolean language sql stable set search_path=pg_catalog,pg_temp as $$
  select exists (
    select 1
    from public.open_queue_bookings b join public.open_queue_games g on g.id=b.game_id
    where g.id=game_to_use and g.rating_policy_id='field-sr-season0-v2'
      and b.status='CONFIRMED' and b.team in ('WHITE','BLACK') and b.role in ('DEF','ATT')
    group by b.team,b.role,g.defender_capacity,g.attacker_capacity
    having count(*) > case b.role when 'DEF' then g.defender_capacity/2 else g.attacker_capacity/2 end
  );
$$;
revoke all on function fieldrush_rating_private.retained_solo_outfield_split(uuid)
  from public,anon,authenticated,service_role;

-- Single writer for the original placement/repair API and the new reviewed
-- roster API. A null expected roster is reserved for the legacy wrapper.
create function fieldrush_rating_private.apply_solo_team_moves(
  actor_referee_id uuid, game_id_to_use uuid, request_id_to_use uuid,
  moves_input jsonb, reason_to_use text, expected_roster jsonb
)
returns jsonb language plpgsql set search_path=pg_catalog,pg_temp as $$
declare
  g public.open_queue_games%rowtype;
  previous_request fieldrush_rating_private.season_zero_action_requests%rowtype;
  request_input jsonb;
  move jsonb;
  player_id uuid;
  seen_players uuid[] := array[]::uuid[];
  target_team text;
  before_roster jsonb;
  after_roster jsonb;
  checked_in_bookings uuid[];
  final_teams jsonb;
  moved_audit jsonb := '[]'::jsonb;
  booking record;
  actual_count integer;
  total_booked integer;
  minimum_total integer;
  minimum_side integer;
  allow_outfield_split boolean;
  keeper_count integer;
  defender_count integer;
  attacker_count integer;
  team_to_check text;
  recorded timestamptz;
  white_average numeric;
  black_average numeric;
  overall_average numeric;
  present_white_average numeric;
  present_black_average numeric;
  response jsonb;
begin
  if not public.referee_can_manage_reliability_match(actor_referee_id,'SOLO',game_id_to_use) then
    raise exception 'This match is not assigned to you.' using errcode='42501';
  end if;
  if request_id_to_use is null or jsonb_typeof(moves_input) is distinct from 'array'
      or jsonb_array_length(moves_input) not between 1 and 22 then
    raise exception 'Provide one to 22 player moves with a request ID.' using errcode='22023';
  end if;
  if char_length(trim(coalesce(reason_to_use,''))) not between 10 and 2000 then
    raise exception 'Record a rebalance reason between ten and 2000 characters.' using errcode='22023';
  end if;
  request_input:=jsonb_build_object('action','REBALANCE','moves',moves_input,'reason',trim(reason_to_use));
  if expected_roster is not null then
    request_input:=request_input||jsonb_build_object('expected_roster',expected_roster);
  end if;
  -- Resolve exact retries before comparing with the roster changed by the
  -- first successful request. The snapshot itself is part of the request ID.
  perform fieldrush_rating_private.lock_season_zero_sr();
  select * into previous_request from fieldrush_rating_private.season_zero_action_requests
    where request_id=request_id_to_use;
  if found then
    if (previous_request.game_id,previous_request.actor_id,previous_request.input) is distinct from
        (game_id_to_use,actor_referee_id,request_input) then
      raise exception 'This request ID belongs to another action.' using errcode='22023';
    end if;
    return previous_request.response;
  end if;
  select * into g from public.open_queue_games where id=game_id_to_use for update;
  -- A referee handover takes the same game lock. Check authorization again
  -- in case an assignment changed while we waited for the lock.
  if not public.referee_can_manage_reliability_match(actor_referee_id,'SOLO',game_id_to_use) then
    raise exception 'This match is not assigned to you.' using errcode='42501';
  end if;
  if g.id is null or g.rating_policy_id is distinct from 'field-sr-season0-v2'
      or g.format_version is distinct from 'FIELDRUSH_7V7' then
    raise exception 'This operation requires a Season 0 solo game.' using errcode='22023';
  end if;
  if g.status is null or g.status not in ('OPEN','FULL') or g.operational_state is distinct from 'NORMAL'
      or g.actual_started_at is not null
      or (g.teams_assigned_at is null and not exists(select 1 from public.open_queue_bookings
        where game_id=g.id and status='CONFIRMED' and team in ('WHITE','BLACK')))
      or exists(select 1 from fieldrush_rating_private.season_zero_matches where game_id=g.id)
      or exists(select 1 from public.open_queue_clock_states where game_id=g.id and
        (status is distinct from 'NOT_STARTED' or started_at is not null or accumulated_seconds is distinct from 0)) then
    raise exception 'Teams can only be moved after assignment and before actual kickoff.' using errcode='22023';
  end if;
  -- Existing party/check-in/booking writers serialize on the same game row.
  -- Lock the concrete evidence too, so consent classification and party checks
  -- describe one coherent pre-kickoff roster.
  perform b.id from public.open_queue_bookings b where b.game_id=g.id and b.status='CONFIRMED' order by b.id for update;
  perform p.id from public.open_queue_parties p where p.game_id=g.id and p.status='ACTIVE' order by p.id for update;
  perform m.id from public.open_queue_party_members m where m.game_id=g.id and m.status='ACCEPTED' order by m.id for update;
  -- Lock arrivals and absences together. Use exactly this current booking
  -- snapshot for consent, stale checks, projected strengths and both audits.
  select coalesce(array_agg(booking_id) filter(where checked_in_at is not null),'{}'::uuid[])
    into checked_in_bookings
    from (
      select a.booking_id,a.checked_in_at
      from public.match_attendance_records a join public.open_queue_bookings b
        on b.id=a.booking_id and b.game_id=a.open_queue_game_id and b.profile_id=a.profile_id
      where b.game_id=g.id and b.status='CONFIRMED' and a.match_kind='SOLO' and a.is_current
      order by a.booking_id for update of a
    ) locked;
  perform r.profile_id from public.fieldrush_player_rating_tracks r join public.open_queue_bookings b
    on b.profile_id=r.profile_id and r.rating_track=public.fieldrush_rating_track(b.role)
    where b.game_id=g.id and b.status='CONFIRMED' order by r.profile_id,r.rating_track for update of r;
  recorded:=clock_timestamp();
  minimum_total:=case when g.participation_rules_version='s0-configurable-v1' then g.minimum_players else 10 end;
  minimum_side:=case when g.participation_rules_version='s0-configurable-v1' then 1 else 5 end;
  select count(*) into total_booked from public.open_queue_bookings where game_id=g.id and status='CONFIRMED';
  if total_booked<minimum_total or total_booked>g.capacity then
    raise exception 'Team changes require % to % confirmed bookings.',minimum_total,g.capacity using errcode='22023';
  end if;
  if exists(
    select 1 from public.open_queue_bookings b left join public.fieldrush_player_rating_tracks r
      on r.profile_id=b.profile_id and r.rating_track=public.fieldrush_rating_track(b.role)
    where b.game_id=g.id and b.status='CONFIRMED' and
      ((b.team is not null and b.team not in ('WHITE','BLACK')) or b.role not in ('GK','DEF','ATT')
        or r.skill_rating is null or r.matches_played is null)
  ) then
    raise exception 'Refresh the roster. Every booking needs a valid team, position and rating.' using errcode='22023';
  end if;
  -- Keep the advertised game-wide position totals even when the distribution
  -- between teams changes. Neither reservations nor booking roles are edited.
  if exists(
    select 1 from public.open_queue_bookings b where b.game_id=g.id and b.status='CONFIRMED'
    group by b.role having count(*) > case b.role
      when 'GK' then g.goalkeeper_capacity when 'DEF' then g.defender_capacity else g.attacker_capacity end
  ) then
    raise exception 'The booked roster exceeds the saved position quotas.' using errcode='22023';
  end if;
  select jsonb_agg(jsonb_build_object('booking_id',b.id,'profile_id',b.profile_id,'team',b.team,'role',b.role,
      'checked_in',b.id=any(checked_in_bookings),
      'rating_at_team_assignment',b.rating_at_team_assignment) order by b.profile_id),
    jsonb_object_agg(b.profile_id::text,b.team)
  into before_roster,final_teams from public.open_queue_bookings b where b.game_id=g.id and b.status='CONFIRMED';
  if expected_roster is not null and expected_roster is distinct from (
    select jsonb_object_agg(p->>'profile_id',p-'profile_id'-'rating_at_team_assignment')
    from jsonb_array_elements(before_roster) p
  ) then
    raise exception 'The roster or check-ins changed. Refresh the teams and review your moves again.' using errcode='22023';
  end if;
  allow_outfield_split:=fieldrush_rating_private.retained_solo_outfield_split(g.id);

  for move in select value from jsonb_array_elements(moves_input) loop
    if jsonb_typeof(move) is distinct from 'object'
        or exists(select 1 from jsonb_object_keys(move) k where k not in ('profile_id','to_team','consented'))
        or jsonb_typeof(move->'profile_id') is distinct from 'string'
        or jsonb_typeof(move->'consented') is distinct from 'boolean'
        or jsonb_typeof(move->'to_team') is distinct from 'string'
        or move->>'to_team' not in ('WHITE','BLACK') then
      raise exception 'Each move needs a player, a target team, and explicit consent status only.' using errcode='22023';
    end if;
    begin player_id:=(move->>'profile_id')::uuid;
    exception when invalid_text_representation then
      raise exception 'Invalid player ID in move.' using errcode='22023';
    end;
    if player_id=any(seen_players) then raise exception 'A player can occur only once in a transfer.' using errcode='22023'; end if;
    seen_players:=array_append(seen_players,player_id);
    target_team:=move->>'to_team';
    select b.id,b.team,b.role,b.id=any(checked_in_bookings) checked_in into booking
    from public.open_queue_bookings b where b.game_id=g.id and b.profile_id=player_id and b.status='CONFIRMED';
    if not found then raise exception 'Only an originally confirmed booked player can move.' using errcode='22023'; end if;
    if booking.team=target_team then raise exception 'The player is already assigned to that team.' using errcode='22023'; end if;
    if booking.team is not null and booking.checked_in and not (move->>'consented')::boolean then
      raise exception 'A present player must agree before being moved.' using errcode='22023';
    end if;
    -- Initial placement, no-op edits, and moving only keepers must not opt
    -- a game into relaxed outfield limits.
    if expected_roster is not null and booking.team is not null and booking.role in ('DEF','ATT') then
      allow_outfield_split:=true;
    end if;
    final_teams:=jsonb_set(final_teams,array[player_id::text],to_jsonb(target_team));
    moved_audit:=moved_audit||jsonb_build_array(jsonb_build_object(
      'profile_id',player_id,'booking_id',booking.id,'from_team',booking.team,'to_team',target_team,'role',booking.role,
      'checked_in',booking.checked_in,'consented',(move->>'consented')::boolean,
      'consent_recorded_by',actor_referee_id,'recorded_at',recorded
    ));
  end loop;

  -- Validate the whole final assignment, not sequential intermediate swaps.
  if exists(select 1 from public.open_queue_bookings b where b.game_id=g.id and b.status='CONFIRMED'
    and (final_teams->>b.profile_id::text is null or final_teams->>b.profile_id::text not in ('WHITE','BLACK'))) then
    raise exception 'Assign a final team to every original booked player.' using errcode='22023'; end if;
  -- Initial goalkeeper placement is allowed. A previously assigned keeper
  -- can change sides only in a pair, including in a partially booked game.
  if 1=(
    select count(*) from jsonb_array_elements(moved_audit) item
    where item->>'role'='GK' and item->>'from_team' is not null
  ) then
    raise exception 'Keepers can only swap with keepers.' using errcode='22023';
  end if;
  foreach team_to_check in array array['WHITE','BLACK'] loop
    select count(*),count(*) filter(where b.role='GK'),count(*) filter(where b.role='DEF'),
      count(*) filter(where b.role='ATT')
      into actual_count,keeper_count,defender_count,attacker_count
      from public.open_queue_bookings b
      where b.game_id=g.id and b.status='CONFIRMED' and final_teams->>b.profile_id::text=team_to_check;
    if actual_count>g.capacity/2 then
      raise exception '% is full. Swap a player back to the other team.',initcap(team_to_check) using errcode='22023';
    end if;
    if actual_count<minimum_side then
      raise exception '% needs at least %.',initcap(team_to_check),
        case when minimum_side=1 then 'one player' else 'five players' end using errcode='22023';
    end if;
    if keeper_count>g.goalkeeper_capacity/2 then
      raise exception 'Keepers can only swap with keepers.' using errcode='22023';
    end if;
    if defender_count+attacker_count>(g.defender_capacity+g.attacker_capacity)/2 then
      raise exception 'Leave a goalkeeper spot on %.',initcap(team_to_check) using errcode='22023';
    end if;
    if not allow_outfield_split and (defender_count>g.defender_capacity/2 or attacker_count>g.attacker_capacity/2) then
      raise exception 'This placement exceeds the saved position quotas on %. Choose the other team or swap an outfielder.',
        initcap(team_to_check) using errcode='22023';
    end if;
  end loop;
  if exists(select 1 from public.open_queue_parties p join public.open_queue_party_members m on m.party_id=p.id and m.game_id=p.game_id
      join public.open_queue_bookings b on b.game_id=m.game_id and b.profile_id=m.profile_id and b.status='CONFIRMED'
      where p.game_id=g.id and p.status='ACTIVE' and m.status='ACCEPTED'
      group by p.id having count(distinct final_teams->>b.profile_id::text)>1) then
    raise exception 'Accepted parties must stay together after a transfer.' using errcode='22023';
  end if;

  -- One update makes the absent-slot exchange atomic. No role/check-in/played
  -- field changes, and the original assignment is retained in the audit below.
  update public.open_queue_bookings b set team=final_teams->>b.profile_id::text,rating_at_team_assignment=r.skill_rating
    from public.fieldrush_player_rating_tracks r where b.game_id=g.id and b.status='CONFIRMED'
      and r.profile_id=b.profile_id and r.rating_track=public.fieldrush_rating_track(b.role)
      and row(b.team,b.rating_at_team_assignment) is distinct from row(final_teams->>b.profile_id::text,r.skill_rating);
  select avg(b.rating_at_team_assignment) filter(where b.team='WHITE'),avg(b.rating_at_team_assignment) filter(where b.team='BLACK'),
    avg(b.rating_at_team_assignment),
    avg(b.rating_at_team_assignment) filter(where b.team='WHITE' and b.id=any(checked_in_bookings)),
    avg(b.rating_at_team_assignment) filter(where b.team='BLACK' and b.id=any(checked_in_bookings))
  into white_average,black_average,overall_average,present_white_average,present_black_average
  from public.open_queue_bookings b where b.game_id=g.id and b.status='CONFIRMED';
  update public.open_queue_games set white_average_sr=round(white_average,2),black_average_sr=round(black_average,2),
    match_average_sr=round(overall_average,2),team_sr_spread=round(abs(white_average-black_average),2),
    teams_assigned_at=coalesce(g.teams_assigned_at,recorded) where id=g.id;
  select jsonb_agg(jsonb_build_object('booking_id',b.id,'profile_id',b.profile_id,'team',b.team,'role',b.role,
    'checked_in',b.id=any(checked_in_bookings),
    'rating_at_team_assignment',b.rating_at_team_assignment) order by b.profile_id) into after_roster
  from public.open_queue_bookings b where b.game_id=g.id and b.status='CONFIRMED';
  response:=jsonb_build_object('game_id',g.id,'request_id',request_id_to_use,'action','REBALANCE','recorded_at',recorded,
    'actor_id',actor_referee_id,'moves',moved_audit,'roster',after_roster,
    'projected_booked_strengths',jsonb_build_object('WHITE',white_average,'BLACK',black_average),
    'projected_present_strengths',jsonb_build_object('WHITE',present_white_average,'BLACK',present_black_average));
  insert into public.admin_audit_events(actor_referee_id,action,entity_type,entity_id,reason,before_state,after_state)
  values(actor_referee_id,'SOLO_SR_PREKICKOFF_REBALANCE','SOLO_MATCH',g.id,trim(reason_to_use),
    jsonb_build_object('roster',before_roster),response);
  -- The deferred observe_player_game triggers emit SOLO_TEAM_CHANGED once
  -- per affected booking from the final assignment after all edits settle.
  insert into fieldrush_rating_private.season_zero_action_requests(request_id,game_id,actor_id,input,response)
    values(request_id_to_use,g.id,actor_referee_id,request_input,response);
  return response;
end;
$$;
revoke all on function fieldrush_rating_private.apply_solo_team_moves(uuid,uuid,uuid,jsonb,text,jsonb)
  from public,anon,authenticated,service_role;

-- Keep existing Field Ops and admin placement requests working, including
-- exact retries of pre-migration requests.
create or replace function public.referee_rebalance_season_zero_match(
  actor_referee_id uuid, game_id_to_use uuid, request_id_to_use uuid, moves_input jsonb, reason_to_use text
) returns jsonb language sql security definer set search_path=pg_catalog,pg_temp as $$
  select fieldrush_rating_private.apply_solo_team_moves(
    actor_referee_id,game_id_to_use,request_id_to_use,moves_input,reason_to_use,null
  );
$$;
create function public.referee_swap_season_zero_match(
  actor_referee_id uuid, game_id_to_use uuid, request_id_to_use uuid,
  moves_input jsonb, reason_to_use text, expected_roster jsonb
) returns jsonb language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  if jsonb_typeof(expected_roster) is distinct from 'object' then
    raise exception 'The roster or check-ins changed. Refresh the teams and review your moves again.' using errcode='22023';
  end if;
  return fieldrush_rating_private.apply_solo_team_moves(
    actor_referee_id,game_id_to_use,request_id_to_use,moves_input,reason_to_use,expected_roster
  );
end;
$$;
revoke all on function public.referee_rebalance_season_zero_match(uuid,uuid,uuid,jsonb,text),
  public.referee_swap_season_zero_match(uuid,uuid,uuid,jsonb,text,jsonb) from public,anon,authenticated;
grant execute on function public.referee_rebalance_season_zero_match(uuid,uuid,uuid,jsonb,text),
  public.referee_swap_season_zero_match(uuid,uuid,uuid,jsonb,text,jsonb) to service_role;

-- Preserve the existing optimizer and its deterministic tie-breaks. Only
-- when re-confirming a retained, manually split roster is DEF + ATT a single
-- capacity. The initial draw and party feasibility still use the formation.
create or replace function fieldrush_rating_private.balanced_solo_white_team(
  game_to_use uuid, allow_partial boolean, include_future boolean
) returns uuid[] language sql stable set search_path=public,pg_temp as $$
  with recursive game as (
    select g.*,allow_partial and fieldrush_rating_private.retained_solo_outfield_split(g.id) as split
    from public.open_queue_games g where g.id=game_to_use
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
      and a.mid+b.mid between t.mid-g.midfielder_capacity/2 and g.midfielder_capacity/2
      and case when g.split then
        a.def+b.def+a.att+b.att between t.def+t.att-(g.defender_capacity+g.attacker_capacity)/2
          and (g.defender_capacity+g.attacker_capacity)/2
        else
          a.def+b.def between t.def-g.defender_capacity/2 and g.defender_capacity/2
          and a.att+b.att between t.att-g.attacker_capacity/2 and g.attacker_capacity/2
        end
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
notify pgrst,'reload schema';
