-- Extend the existing recipient-owned outbox. No Firebase activation, device
-- registration, changes to user choices, historical sends or sample campaigns.
alter table fieldrush_private.notification_event_activation
  add column optional_push_started_at timestamptz not null default clock_timestamp();

-- A second opt-in must not revive a delivery queued before an opt-out.
-- A null timestamp on a previously enabled setting means it predates rollout.
alter table public.profile_settings
  add column replays_ready_enabled_at timestamptz,
  add column news_and_offers_enabled_at timestamptz,
  add column ladder_moves_enabled_at timestamptz;

create function fieldrush_private.record_optional_push_opt_ins()
returns trigger language plpgsql set search_path=pg_catalog,pg_temp as $$
begin
  new.replays_ready_enabled_at:=case
    when not new.replays_ready then null
    when tg_op='INSERT' or not old.replays_ready then clock_timestamp()
    else old.replays_ready_enabled_at end;
  new.news_and_offers_enabled_at:=case
    when not new.news_and_offers then null
    when tg_op='INSERT' or not old.news_and_offers then clock_timestamp()
    else old.news_and_offers_enabled_at end;
  -- The default for a player without any settings row is already true.
  new.ladder_moves_enabled_at:=case
    when not new.ladder_moves or tg_op='INSERT' then null
    when not old.ladder_moves then clock_timestamp()
    else old.ladder_moves_enabled_at end;
  return new;
end $$;
revoke all on function fieldrush_private.record_optional_push_opt_ins() from public,anon,authenticated,service_role;
create trigger record_optional_push_opt_ins before insert or update on public.profile_settings
  for each row execute function fieldrush_private.record_optional_push_opt_ins();

-- The signup prompt adds only explicit choices. A late request from the prior
-- signed-in user cannot enroll a different account or reset existing settings.
create function public.opt_in_signup_notifications(owner_id uuid,open_spots boolean,replays_ready boolean,news_and_offers boolean)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public,auth,pg_temp as $$
begin
  if owner_id is null or owner_id is distinct from auth.uid()
    or public.is_fieldrush_account_active(owner_id) is distinct from true then
    raise exception 'Sign in to your own active account.' using errcode='42501';
  end if;
  if $2 is null or $3 is null or $4 is null then
    raise exception 'Specify each optional notification choice.' using errcode='22023';
  end if;
  -- Signup is the first preferences writer. The ordinary settings action
  -- can always override it. A duplicate request can never undo an opt-out.
  insert into public.profile_settings(profile_id,open_spots,replays_ready,news_and_offers)
    values($1,$2,$3,$4) on conflict(profile_id) do nothing;
  return public.get_my_profile_settings();
end $$;
revoke all on function public.opt_in_signup_notifications(uuid,boolean,boolean,boolean) from public,anon,authenticated,service_role;
grant execute on function public.opt_in_signup_notifications(uuid,boolean,boolean,boolean) to authenticated;

-- Null denotes a global publication (including historical Activity notices).
-- Require an explicit audience on every new publication, including retries.
alter table fieldrush_private.notification_news_publications
  add column city_id text references public.fieldrush_cities(id);
drop function public.admin_publish_fieldrush_news(uuid,uuid,text,text,text,timestamptz,boolean);
create function public.admin_publish_fieldrush_news(actor_admin_id uuid,publication_id_to_use uuid,
  title_to_use text,body_to_use text,reason_to_use text,expires_at_to_use timestamptz,
  confirmed_to_use boolean,audience_to_use text)
returns jsonb language plpgsql security definer
set search_path=pg_catalog,public,auth,fieldrush_private,pg_temp as $$
declare existing fieldrush_private.notification_news_publications%rowtype; recipient record; sent integer:=0;
  target_city text:=nullif(audience_to_use,'global');
begin
  if auth.role() is distinct from 'service_role' or public.is_active_moderation_admin(actor_admin_id) is distinct from true then
    raise exception 'Active admin access required.' using errcode='42501'; end if;
  if confirmed_to_use is distinct from true or publication_id_to_use is null
    or char_length(trim(coalesce(title_to_use,''))) not between 2 and 120
    or char_length(trim(coalesce(body_to_use,''))) not between 2 and 300
    or title_to_use !~ '[^[:space:]]' or body_to_use !~ '[^[:space:]]'
    or char_length(trim(coalesce(reason_to_use,''))) not between 10 and 1000 or reason_to_use !~ '[^[:space:]]'
    or expires_at_to_use is null or expires_at_to_use<=clock_timestamp()
    or expires_at_to_use>clock_timestamp()+interval '30 days' then
    raise exception 'Confirm the publication, expiry and an audited reason.' using errcode='22023'; end if;
  if audience_to_use is null or (target_city is not null and not exists(
    select 1 from public.fieldrush_cities where id=target_city and active)) then
    raise exception 'Choose an active city or explicitly choose global.' using errcode='22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fieldrush-news:'||publication_id_to_use::text,0));
  select * into existing from fieldrush_private.notification_news_publications where id=publication_id_to_use;
  if existing.id is not null then
    if existing.city_id is distinct from target_city or existing.actor_admin_id<>actor_admin_id
      or existing.title<>trim(title_to_use) or existing.body<>trim(body_to_use)
      or existing.reason<>trim(reason_to_use) or existing.expires_at<>expires_at_to_use then
      raise exception 'That publication ID already has different content or audience.' using errcode='22023'; end if;
    return jsonb_build_object('id',existing.id,'audience',audience_to_use,
      'recipients',existing.recipient_count,'already_published',true);
  end if;
  insert into fieldrush_private.notification_news_publications(id,actor_admin_id,title,body,reason,expires_at,city_id)
  values(publication_id_to_use,actor_admin_id,trim(title_to_use),trim(body_to_use),trim(reason_to_use),expires_at_to_use,target_city);
  for recipient in select s.profile_id from public.profile_settings s
    join fieldrush_private.accounts a on a.user_id=s.profile_id
    where s.news_and_offers and (target_city is null or a.preferred_city_id=target_city)
      and public.is_fieldrush_account_active(s.profile_id)
  loop
    if fieldrush_private.emit_notification_event(recipient.profile_id,'NEWS_AND_OFFERS','news:'||publication_id_to_use::text,
      trim(title_to_use),trim(body_to_use),null,null,jsonb_build_object('publication_id',publication_id_to_use,
        'audience',audience_to_use,'expires_at',expires_at_to_use)) then sent:=sent+1; end if;
  end loop;
  update fieldrush_private.notification_news_publications set recipient_count=sent where id=publication_id_to_use;
  return jsonb_build_object('id',publication_id_to_use,'audience',audience_to_use,'recipients',sent,'already_published',false);
end $$;
revoke all on function public.admin_publish_fieldrush_news(uuid,uuid,text,text,text,timestamptz,boolean,text)
  from public,anon,authenticated,service_role;
grant execute on function public.admin_publish_fieldrush_news(uuid,uuid,text,text,text,timestamptz,boolean,text) to service_role;

-- Recheck current audience for the worker, notification tap and Activity feed.
-- Never infer the audience from a client-visible title, body or data.audience.
do $migration$
declare d text;
begin
  d:=pg_get_functiondef('fieldrush_private.game_alert_in_region(public.notifications)'::regprocedure);
  execute fieldrush_rating_private.replace_required(d,'when n.type=''OPEN_QUEUE_PARTY_INVITE'' then',
    $new$when n.type='NEWS_AND_OFFERS' then exists(
      select 1 from fieldrush_private.notification_news_publications p
      join fieldrush_private.accounts a on a.user_id=n.recipient_profile_id and a.status='active'
      left join public.fieldrush_cities c on c.id=p.city_id
      where p.id::text=n.data->>'publication_id' and p.expires_at>clock_timestamp()
        and (p.city_id is null or (c.active and c.id=a.preferred_city_id)))
    when n.type='OPEN_QUEUE_PARTY_INVITE' then$new$);
end $migration$;

create function public.my_fieldrush_news_is_visible(notification_id_to_use uuid)
returns boolean language sql stable security definer
set search_path=pg_catalog,public,auth,fieldrush_private,pg_temp as $$
  select exists(select 1 from public.notifications n where n.id=notification_id_to_use
    and n.recipient_profile_id=auth.uid() and n.type='NEWS_AND_OFFERS'
    and fieldrush_private.game_alert_in_region(n));
$$;
revoke all on function public.my_fieldrush_news_is_visible(uuid) from public,anon,authenticated,service_role;
grant execute on function public.my_fieldrush_news_is_visible(uuid) to authenticated;
create policy notifications_news_audience on public.notifications
  as restrictive for select to authenticated using (
    type<>'NEWS_AND_OFFERS' or public.my_fieldrush_news_is_visible(id)
  );

-- Match checkout's commercial deadline, which can precede the actual kickoff.
-- A released seat held by an in-flight reservation isn't available to others.
do $migration$
declare d text;
begin
  d:=pg_get_functiondef('fieldrush_private.replacement_recipient_eligible(uuid,uuid,uuid)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'and g.starts_at>clock_timestamp()',
    $new$and g.starts_at>clock_timestamp()
      and exists(select 1 from public.match_reliability_terms t where t.match_kind='SOLO'
        and t.open_queue_game_id=g.id and t.check_in_deadline_at>clock_timestamp())
      and (select count(*) from public.open_queue_bookings b where b.game_id=g.id and b.status='CONFIRMED')
        + (select count(*) from fieldrush_private.stripe_booking_reservations r
              where r.game_id=g.id and r.status='ACTIVE') < g.capacity$new$);
  execute fieldrush_rating_private.replace_required(d,'and b.role=g.replacement_discount_role)<case',
    $new$and b.role=g.replacement_discount_role)
        + (select count(*) from fieldrush_private.stripe_booking_reservations r where r.game_id=g.id
             and r.role=g.replacement_discount_role and r.status='ACTIVE') < case$new$);
  d:=pg_get_functiondef('fieldrush_private.process_replacement_notifications()'::regprocedure);
  execute fieldrush_rating_private.replace_required(d,'''expires_at'',game.replacement_offer_expires_at,',
    $new$'expires_at',least(game.replacement_offer_expires_at,(select t.check_in_deadline_at
            from public.match_reliability_terms t where t.match_kind='SOLO' and t.open_queue_game_id=game.id)),$new$);
end $migration$;

-- Observe global and city standings together, independently per role. Keep
-- declines in Activity. Never send a push for a drop or double-alert a climb.
alter table fieldrush_private.notification_ladder_snapshots add column global_rank bigint check(global_rank>0);

create or replace function fieldrush_private.observe_notification_ladder()
returns integer language plpgsql security definer
set search_path=pg_catalog,public,fieldrush_private,fieldrush_rating_private,pg_temp as $$
declare season public.fieldrush_seasons%rowtype; player record; sent integer:=0; next_revision bigint;
  rank_scope text; old_place bigint; new_place bigint; role_label text; location_label text;
begin
  select * into season from public.fieldrush_seasons where lifecycle='ACTIVE' and visible_to_players;
  if season.id is null then return 0; end if;
  for player in with canonical as materialized (
    select t.track,r.profile_id,r.primary_city_id,r.primary_city_name,r.rank global_rank,
      row_number() over(partition by t.track,r.primary_city_id order by r.rank) city_rank
    from (values('OUTFIELD'),('GOALKEEPER')) t(track)
    cross join lateral fieldrush_rating_private.track_rankings('GLOBAL',null,t.track,season.starts_on,season.ends_on) r
    where r.matches_played>=season.minimum_rated_games
  ), current_ranks as (
    select c.* from canonical c join public.fieldrush_player_rating_tracks lifetime on lifetime.profile_id=c.profile_id
      and lifetime.rating_track=c.track and lifetime.matches_played>=2
    where public.is_fieldrush_account_active(c.profile_id)
  ), previous as (
    select * from fieldrush_private.notification_ladder_snapshots where season_id=season.id
  )
  select c.*,s.profile_id previous_profile,s.rating_track previous_track,s.city_id previous_city,
      s.city_rank previous_city_rank,s.global_rank previous_global_rank,s.revision previous_revision
    from current_ranks c full join previous s on s.profile_id=c.profile_id and s.rating_track=c.track
    where (c.primary_city_id,c.city_rank,c.global_rank) is distinct from (s.city_id,s.city_rank,s.global_rank)
      and (c.profile_id is not null or s.global_rank is not null)
  loop
    next_revision:=coalesce(player.previous_revision,0)+1;
    if player.profile_id is null then
      -- No longer qualified. Invalidate pending pushes without reusing keys
      -- if the player later requalifies.
      update fieldrush_private.notification_ladder_snapshots set global_rank=null,revision=next_revision,
        observed_at=clock_timestamp() where season_id=season.id and profile_id=player.previous_profile
          and rating_track=player.previous_track;
      continue;
    end if;
    -- The first observation (also after migration or changing city) is silent.
    if player.previous_city=player.primary_city_id and player.previous_global_rank is not null then
      if player.city_rank<player.previous_city_rank and player.global_rank>=player.previous_global_rank then
        rank_scope:='city';
      else
        rank_scope:=case when player.global_rank<>player.previous_global_rank then 'global' else 'city' end;
      end if;
      old_place:=case rank_scope when 'global' then player.previous_global_rank else player.previous_city_rank end;
      new_place:=case rank_scope when 'global' then player.global_rank else player.city_rank end;
      role_label:=case player.track when 'GOALKEEPER' then 'Keeper' else 'Outfield' end;
      location_label:=case rank_scope when 'global' then 'worldwide' else 'in '||player.primary_city_name end;
      if fieldrush_private.emit_notification_event(player.profile_id,'LADDER_MOVE',
        'ladder:'||season.id||':'||player.track||':'||player.profile_id::text||':'||next_revision::text,
        case when new_place<old_place then 'You moved up the rankings' else 'Your rank changed' end,
        format('Your %s rank moved from #%s to #%s %s.',role_label,old_place,new_place,location_label),
        null,null,jsonb_build_object('season_id',season.id,'city_id',player.primary_city_id,
          'rating_track',player.track,'revision',next_revision,'scope',rank_scope,
          'direction',case when new_place<old_place then 'up' else 'down' end,
          'previous_rank',old_place,'rank',new_place,'global_rank',player.global_rank,'city_rank',player.city_rank,
          'expires_at',(season.ends_on+1)::timestamp at time zone 'America/Phoenix')) then sent:=sent+1; end if;
    end if;
    insert into fieldrush_private.notification_ladder_snapshots(season_id,profile_id,rating_track,city_id,city_rank,global_rank,revision)
    values(season.id,player.profile_id,player.track,player.primary_city_id,player.city_rank,player.global_rank,next_revision)
    on conflict(season_id,profile_id,rating_track) do update set city_id=excluded.city_id,city_rank=excluded.city_rank,
      global_rank=excluded.global_rank,revision=excluded.revision,observed_at=clock_timestamp();
  end loop;
  return sent;
end $$;

create or replace function fieldrush_private.enqueue_inserted_notification_push()
returns trigger language plpgsql security definer set search_path=pg_catalog,fieldrush_private,pg_temp as $$
begin
  if new.type='LADDER_MOVE' and new.data->>'direction'='down' then return new; end if;
  perform fieldrush_private.enqueue_notification_push(new.id);
  return new;
end $$;

-- The existing worker still checks account/device binding, local preference,
-- expiry, resolution/read state and live source before dispatch. Approve these
-- four types only when linked to their own server-created event receipt.
alter function fieldrush_private.player_push_preview(uuid) rename to player_push_preview_before_optional;
revoke all on function fieldrush_private.player_push_preview_before_optional(uuid) from public,anon,authenticated,service_role;
create function fieldrush_private.player_push_preview(notification_id_to_use uuid)
returns jsonb language plpgsql stable security definer
set search_path=pg_catalog,public,fieldrush_private,pg_temp as $$
declare n public.notifications%rowtype; preview_title text; preview_body text;
begin
  select * into n from public.notifications where id=notification_id_to_use;
  if not found then return null; end if;
  if n.type not in ('OPEN_QUEUE_REPLACEMENT_AVAILABLE','LADDER_MOVE','REPLAY_READY','NEWS_AND_OFFERS') then
    return fieldrush_private.player_push_preview_before_optional(n.id);
  end if;
  if not exists(
    select 1 from fieldrush_private.notification_event_receipts r
    join fieldrush_private.notification_event_activation activation on activation.singleton
    left join public.profile_settings s on s.profile_id=r.recipient_id
    where r.recipient_id=n.recipient_profile_id and r.notification_type=n.type
      and r.event_key=n.data->>'fieldrush_event_key' and r.notification_id=n.id
      and r.recorded_at>=greatest(activation.optional_push_started_at,
        case n.type when 'NEWS_AND_OFFERS' then s.news_and_offers_enabled_at
          when 'REPLAY_READY' then s.replays_ready_enabled_at
          when 'LADDER_MOVE' then s.ladder_moves_enabled_at
          when 'OPEN_QUEUE_REPLACEMENT_AVAILABLE' then s.open_spots_enabled_at end)
  ) then return null; end if;
  if n.type='OPEN_QUEUE_REPLACEMENT_AVAILABLE' then
    select 'A spot just opened',format('%s at %s. Open the game to check the position and price.',
      to_char(g.starts_at at time zone g.timezone,'Dy, Mon FMDD FMHH12:MI AM'),left(g.venue,110))
      into preview_title,preview_body from public.open_queue_games g where g.id=n.related_entity_id;
  elsif n.type='REPLAY_READY' then
    -- Both normal stream recordings and recovered uploads attach through
    -- REPLAY_READY. Never send private video identifiers or URLs.
    preview_title:='Your replay is ready';
    preview_body:='Watch the replay from your match in Fieldrush.';
  elsif n.type='LADDER_MOVE' then
    if n.data->>'direction' is distinct from 'up' or not exists(
      select 1 from fieldrush_private.notification_ladder_snapshots s
      where s.profile_id=n.recipient_profile_id and s.season_id=n.data->>'season_id'
        and s.rating_track=n.data->>'rating_track' and s.city_id=n.data->>'city_id'
        and s.revision::text=n.data->>'revision' and s.global_rank::text=n.data->>'global_rank'
        and s.city_rank::text=n.data->>'city_rank'
    ) then return null; end if;
    preview_title:='You moved up the rankings';
    preview_body:=n.body;
  else
    -- Only the explicitly approved player-facing copy. No audit reason, staff
    -- ID, recipient list or hidden metadata from the publication.
    select p.title,p.body into preview_title,preview_body
      from fieldrush_private.notification_news_publications p
      where p.id::text=n.data->>'publication_id' and p.expires_at>clock_timestamp();
  end if;
  if preview_title is null or preview_body is null then return null; end if;
  return jsonb_build_object('preview_version',1,'notification_type',n.type,
    'title',left(regexp_replace(preview_title,'[[:cntrl:]]',' ','g'),120),
    'body',left(regexp_replace(preview_body,'[[:cntrl:]]',' ','g'),300));
end $$;
revoke all on function fieldrush_private.player_push_preview(uuid) from public,anon,authenticated,service_role;
notify pgrst,'reload schema';
