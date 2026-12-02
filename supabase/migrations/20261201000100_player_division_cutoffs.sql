-- At a shared cutoff, the player qualifies for the higher division.
create or replace function public.fieldrush_division_for_rating(rating_to_use integer)
returns integer language sql immutable set search_path = public, pg_temp as $$
  select case
    when rating_to_use >= 1400 then 1
    when rating_to_use >= 1250 then 2
    when rating_to_use >= 1100 then 3
    when rating_to_use >= 900 then 4
    else 5
  end;
$$;

create or replace function fieldrush_referral_private.person(profile_to_use uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
  select jsonb_build_object('id',p.id,'name',p.display_name,'username',p.username,
    'division',case when r.matches_played >= 2 then public.fieldrush_division_for_rating(r.skill_rating) end,
    'rating_visible',coalesce(r.matches_played,0)>=2)
  from fieldrush_referral_private.players p left join public.fieldrush_player_rating_tracks r
    on r.profile_id=p.id and r.rating_track='OUTFIELD' where p.id=profile_to_use;
$$;
