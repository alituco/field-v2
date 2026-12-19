-- The original launch competition has id s1, regardless of the human-facing
-- season number. Retain IDs on played games, rating evidence and referral links.
-- Changing the same season's end extends the single existing referral race.
do $calendar$
declare
  prior public.fieldrush_seasons%rowtype;
  saved public.fieldrush_seasons%rowtype;
  today date := (now() at time zone 'America/Phoenix')::date;
  starts date;
  ends date;
  n integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-season-settings',0));
  set constraints fieldrush_season_calendar_no_overlap deferred;
  if not exists (select 1 from public.fieldrush_seasons where id='s1' and starts_on='2026-10-01') then
    raise exception 'Expected the October 2026 launch season before scheduling global competition.';
  end if;

  -- The initial local bootstrap labels the pre-launch test period S0.
  -- Preserve operator names on existing installations and preserve its results.
  select * into prior from public.fieldrush_seasons where id='s0' and label='S0' for update;
  if found then
    update public.fieldrush_seasons set label='Preseason',revision=revision+1,updated_at=now() where id=prior.id returning * into saved;
    insert into public.fieldrush_season_audit_events(season_id,action,reason,before_state,after_state)
    values(prior.id,'SEASON_RENAMED','Distinguish the historical test period from the launch season.',to_jsonb(prior),to_jsonb(saved));
  end if;

  -- Work backwards so that even a fresh replay after the launch window
  -- vacates the active slot before assigning a newly extended active season.
  for prior in select * from public.fieldrush_seasons
    where id in (select 's'||i from generate_series(1,17) i) order by starts_on desc for update
  loop
    n:=substring(prior.id from 2)::integer-1;
    if n=0 then starts:='2026-10-01'; ends:='2027-03-31';
    elsif n=1 then starts:='2027-04-01'; ends:='2027-08-31';
    else
      -- Keep the duration of the existing quarterly placeholders after S1.
      starts:=(date '2027-09-01'+make_interval(months=>3*(n-2)))::date;
      ends:=(starts+interval '3 months')::date-1;
    end if;
    update public.fieldrush_seasons
      set starts_on=starts,ends_on=ends,label='S'||n,
        lifecycle=case when today<starts then 'SCHEDULED' when today>ends then 'ENDED' else 'ACTIVE' end,
        start_locked_at=case when today>=starts then starts::timestamp at time zone 'America/Phoenix' end,
        visible_to_players=case when today between starts and ends then true else prior.visible_to_players end,
        revision=revision+1,updated_at=now()
      where id=prior.id returning * into saved;
    insert into public.fieldrush_season_audit_events(season_id,action,reason,before_state,after_state)
      values(prior.id,'SEASON_UPDATED','Schedule one global competition calendar using Phoenix midnight.',to_jsonb(prior),to_jsonb(saved));
  end loop;
  set constraints fieldrush_season_calendar_no_overlap immediate;
end;
$calendar$;

-- On fresh replays the earlier referral migration picked the then-active
-- *quarter* at install time. A January-March bootstrap therefore pinned s2
-- before the calendar extension above. Keep the original launch record and
-- the seven-day code window intact. The effective race follows the same S0
-- through the end of March in either case.
create or replace view fieldrush_referral_private.competition as
select s.id,s.label,s.starts_on,s.ends_on,l.launched_at,
  s.starts_on::timestamp at time zone 'America/Phoenix' starts_at,
  (s.ends_on+1)::timestamp at time zone 'America/Phoenix' ends_at,
  s.lifecycle='ENDED' or now()>=(s.ends_on+1)::timestamp at time zone 'America/Phoenix' ended
from fieldrush_referral_private.launch l
join public.fieldrush_seasons s on s.id=case
  when l.season_id='s2' and l.launched_at<timestamptz '2027-04-01 00:00 America/Phoenix' then 's1'
  else l.season_id end;

-- A null city denotes the shared pool. The generated scope gives each role a
-- single unique global offer without adding a fake city to discovery. Older
-- seasons retain their original city-specific offers, IDs and audit trails.
alter table public.fieldrush_season_rewards drop constraint fieldrush_season_rewards_pkey;
alter table public.fieldrush_season_rewards
  alter column city_id drop not null,
  add column scope_id text generated always as (coalesce(city_id,'global')) stored,
  add constraint fieldrush_season_reward_city check (city_id is null or city_id<>'global');
alter table public.fieldrush_season_rewards add primary key(season_id,scope_id,rating_track);

do $offers$
declare
  season public.fieldrush_seasons%rowtype;
  role_to_use text;
  prior public.fieldrush_season_rewards%rowtype;
  saved public.fieldrush_season_rewards%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-season-settings',0));
  for season in select * from public.fieldrush_seasons
      where starts_on>='2026-10-01' or lifecycle='DRAFT' order by starts_on for update
  loop
    foreach role_to_use in array array['OUTFIELD','GOALKEEPER'] loop
      -- Preserve draft values for later seasons. For S0 publish the approved
      -- $300 per role. Referral qualification and the $250 live separately.
      select * into prior from public.fieldrush_season_rewards
        where season_id=season.id and rating_track=role_to_use
        order by (status='PUBLISHED') desc,(city_id='phoenix') desc,city_id limit 1;
      insert into public.fieldrush_season_rewards(season_id,rating_track,first_prize_cents,second_prize_cents,
        third_prize_cents,status,revision,published_at)
      values(season.id,role_to_use,
        case when season.id='s1' then 15000 else coalesce(prior.first_prize_cents,15000) end,
        case when season.id='s1' then 10000 else coalesce(prior.second_prize_cents,10000) end,
        case when season.id='s1' then 5000 else coalesce(prior.third_prize_cents,5000) end,
        case when season.id='s1' then 'PUBLISHED' else coalesce(prior.status,'DRAFT') end,
        coalesce(prior.revision,0)+1,
        case when season.id='s1' then now() else prior.published_at end)
      returning * into saved;
      -- Archive every replaced row in the immutable audit log. No games,
      -- payouts, credits or player profiles are copied to a new competition.
      for prior in delete from public.fieldrush_season_rewards
        where season_id=season.id and rating_track=role_to_use and city_id is not null returning *
      loop
        insert into public.fieldrush_season_audit_events(season_id,city_id,rating_track,action,reason,before_state,after_state)
        values(season.id,prior.city_id,role_to_use,case when saved.status='PUBLISHED' then 'REWARD_PUBLISHED' else 'REWARD_SAVED' end,
          'Replace city offers with one shared global role prize.',to_jsonb(prior),to_jsonb(saved));
      end loop;
    end loop;
  end loop;
end;
$offers$;


-- Preserve the public privacy wrapper. The underlying reader uses the same
-- ranking query, tie breaks, role and eligibility minimum as the ladder.
create or replace function public.get_fieldrush_season_rewards_before_sr_privacy(
  season_id_to_use text, city_id_to_use text, rating_track_to_use text
) returns jsonb language plpgsql stable security definer set search_path=public,fieldrush_rating_private,pg_temp as $$
declare
  season public.fieldrush_seasons%rowtype;
  reward public.fieldrush_season_rewards%rowtype;
  result jsonb;
  scope_to_use text:=coalesce(city_id_to_use,'global');
begin
  if auth.uid() is null and coalesce(auth.role(),'')<>'service_role' then raise exception 'You need to sign in again.'; end if;
  select * into season from public.fieldrush_seasons where id=season_id_to_use;
  if season.id is null then raise exception 'Choose an available season.'; end if;
  if not season.visible_to_players or season.lifecycle='DRAFT' then return null; end if;
  perform fieldrush_rating_private.validate_ranking_request(season.starts_on,season.ends_on,rating_track_to_use);
  if scope_to_use<>'global' and not exists(select 1 from public.fieldrush_cities where id=scope_to_use) then
    raise exception 'Choose an available city.';
  end if;
  select * into reward from public.fieldrush_season_rewards
    where season_id=season.id and scope_id=scope_to_use and rating_track=rating_track_to_use and status='PUBLISHED';
  if reward.season_id is null then return null; end if;

  with rankings as materialized (
    select * from fieldrush_rating_private.track_rankings(
      case when reward.city_id is null then 'GLOBAL' else 'CITY' end,reward.city_id,
      rating_track_to_use,season.starts_on,season.ends_on)
    where matches_played>=season.minimum_rated_games
  ), qualified as materialized (
    select row_number() over(order by rank) prize_rank,to_jsonb(r)||jsonb_build_object(
      'leaderboard_rank',r.rank,'rank',row_number() over(order by rank)) payload,profile_id from rankings r
  ), own as (select * from qualified where profile_id=auth.uid()),
  published as (
    select rating_track,jsonb_build_array(first_prize_cents,second_prize_cents,third_prize_cents) places
    from public.fieldrush_season_rewards where season_id=season.id and scope_id=scope_to_use and status='PUBLISHED'
  )
  select to_jsonb(reward)||jsonb_build_object(
    'city_id',reward.scope_id,'season_label',season.label,'season_starts_on',season.starts_on,'season_ends_on',season.ends_on,
    'outfield_prizes_cents',(select places from published where rating_track='OUTFIELD'),
    'goalkeeper_prizes_cents',(select places from published where rating_track='GOALKEEPER'),
    'referral_prize_cents',case when reward.city_id is null and exists(
      select 1 from fieldrush_referral_private.competition where id=season.id) then 25000 else 0 end,
    'minimum_rated_games',season.minimum_rated_games,'total_qualified',(select count(*) from qualified),
    'prize_players',coalesce((select jsonb_agg(payload order by prize_rank) from qualified where prize_rank<=3),'[]'::jsonb),
    'current_player',(select payload from own),
    'next_player',(select q.payload from qualified q join own on q.prize_rank=own.prize_rank+1)) into result;
  return result;
end;
$$;
revoke all on function public.get_fieldrush_season_rewards_before_sr_privacy(text,text,text) from public,anon,authenticated,service_role;

-- Keep the existing admin lock, stale-write protection, publication, correction
-- and audit checks. Only the scope and the new-season draft defaults change.
do $admin$
declare d text;
begin
  d:=pg_get_functiondef('public.admin_save_fieldrush_season(uuid,text,jsonb,integer)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,
    'select saved.id,c.id,t.track from public.fieldrush_cities c cross join (values',
    'select saved.id,null::text,t.track from (values');
  execute d;

  d:=pg_get_functiondef('public.admin_duplicate_fieldrush_season(uuid,text,text,jsonb,integer)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'target.city_id=original.city_id','target.scope_id=original.scope_id');
  execute d;

  d:=pg_get_functiondef('public.admin_save_fieldrush_season_reward(uuid,text,text,text,jsonb,text,text,integer)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,
    $old$if not exists(select 1 from public.fieldrush_cities where id=city_id_to_use) then raise exception 'Choose an available city.'; end if;$old$,
    $new$if coalesce(city_id_to_use,'global')<>'global' then raise exception 'Rewards are shared globally. Choose Global.'; end if;
  city_id_to_use:=null;$new$);
  d:=fieldrush_rating_private.replace_required(d,'and city_id=city_id_to_use and rating_track=rating_track_to_use',
    'and city_id is null and rating_track=rating_track_to_use');
  d:=fieldrush_rating_private.replace_required(d,'on conflict(season_id,city_id,rating_track)','on conflict(season_id,scope_id,rating_track)');
  d:=fieldrush_rating_private.replace_required(d,'return to_jsonb(saved);',
    $new$return to_jsonb(saved)||jsonb_build_object('city_id',saved.scope_id);$new$);
  execute d;

  d:=pg_get_functiondef('public.admin_list_fieldrush_seasons(uuid)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,
    $old$case when exists(select 1 from public.fieldrush_cities c cross join (values('OUTFIELD'),('GOALKEEPER')) t(track)
          where c.active and not exists(select 1 from public.fieldrush_season_rewards r where r.season_id=s.id and r.city_id=c.id
            and r.rating_track=t.track and r.status='PUBLISHED')) then 'Some active-city rewards are not published.' end,$old$,
    $new$case when s.lifecycle<>'ENDED' and exists(select 1 from (values('OUTFIELD'),('GOALKEEPER')) t(track)
          where not exists(select 1 from public.fieldrush_season_rewards r where r.season_id=s.id and r.city_id is null
            and r.rating_track=t.track and r.status='PUBLISHED')) then 'Some global role rewards are unpublished.' end,$new$);
  d:=fieldrush_rating_private.replace_required(d,'to_jsonb(r) order by season_id,city_id,rating_track',
    $new$to_jsonb(r)||jsonb_build_object('city_id',r.scope_id) order by season_id,scope_id,rating_track$new$);
  d:=fieldrush_rating_private.replace_required(d,$old$'published_prize_cents',prize.amount$old$,
    $new$'published_prize_cents',prize.amount,
        'referral_prize_cents',case when exists(select 1 from fieldrush_referral_private.competition where id=s.id)
          then 25000 else 0 end$new$);
  execute d;
end;
$admin$;

-- Present the next public interval separately, never as a playable ladder.
-- Local kickoffs and all user-facing venue times still use the saved city.
do $calendar_reads$
declare d text;
begin
  d:=pg_get_functiondef('public.list_fieldrush_seasons()'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,$old$'current_season_id',$old$,
    $new$'next_season',(select jsonb_build_object('id',id,'label',label,'starts_on',starts_on,'ends_on',ends_on)
      from public.fieldrush_seasons where lifecycle='SCHEDULED' and visible_to_players order by starts_on limit 1),
    'current_season_id',$new$);
  execute d;
  d:=pg_get_functiondef('fieldrush_rating_private.season_track_events(date,date)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'at time zone e.played_timezone',$new$at time zone 'America/Phoenix'$new$);
  execute d;
  d:=pg_get_functiondef('fieldrush_rating_private.track_rating_at(uuid,text,date)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'at time zone event.played_timezone',$new$at time zone 'America/Phoenix'$new$);
  execute d;
  d:=pg_get_functiondef('fieldrush_rating_private.season_zero_track_rating_at(uuid,text,date)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'at time zone g.timezone',$new$at time zone 'America/Phoenix'$new$);
  d:=fieldrush_rating_private.replace_required(d,$old$at time zone coalesce(g.timezone,'America/Phoenix')$old$,
    $new$at time zone 'America/Phoenix'$new$);
  execute d;
end;
$calendar_reads$;
-- Scheduled rollovers must not move when a solo game spans midnight.
-- Clock/start events already freeze its season_id. Finalization and corrections
-- continue using that ID, even after the next season is active. Keep the
-- existing holding path for a legacy live game with no locked attribution.
do $rollover$
declare d text;
begin
  d:=pg_get_functiondef('fieldrush_rating_private.process_season_transitions(date)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'live:=fieldrush_rating_private.live_season_games();',
    $new$select coalesce(jsonb_agg(item),'[]'::jsonb) into live
  from jsonb_array_elements(fieldrush_rating_private.live_season_games()) item
  where not exists (select 1 from public.open_queue_games g
      where item->>'kind'='SOLO' and g.id=(item->>'id')::uuid
        and g.season_id is not null and g.season_locked_at is not null);$new$);
  execute d;
end;
$rollover$;
notify pgrst,'reload schema';
