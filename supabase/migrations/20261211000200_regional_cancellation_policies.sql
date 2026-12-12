-- NULL inherits the parent setting. Each occurrence takes its city's current
-- terms at creation. A later city or schedule edit never changes a game's offer.
create function fieldrush_private.valid_solo_cancellation_policy(policy jsonb)
returns boolean language plpgsql immutable strict set search_path=pg_catalog as $$
declare
  keys text[] := array['earlyHours','lateHours','earlyRefundBps','lateRefundBps','veryLateRefundBps'];
  key text;
begin
  if jsonb_typeof(policy)<>'object' or not policy ?& keys or policy - keys <> '{}'::jsonb then
    return false;
  end if;
  foreach key in array keys loop
    if jsonb_typeof(policy->key)<>'number' then return false; end if;
    if key like '%RefundBps' and
       ((policy->>key) !~ '^[0-9]+$' or (policy->>key)::numeric not between 0 and 10000) then
      return false;
    end if;
  end loop;
  return (policy->>'earlyHours')::numeric <= 8760
    and (policy->>'lateHours')::numeric >= 0
    and (policy->>'earlyHours')::numeric > (policy->>'lateHours')::numeric;
end;
$$;

alter table public.fieldrush_cities add column cancellation_policy jsonb
  check (fieldrush_private.valid_solo_cancellation_policy(cancellation_policy));
alter table public.game_schedules add column cancellation_override jsonb
  check (fieldrush_private.valid_solo_cancellation_policy(cancellation_override));
alter table public.open_queue_games add column cancellation_override jsonb
  check (fieldrush_private.valid_solo_cancellation_policy(cancellation_override));
comment on column public.open_queue_games.cancellation_override is
  'Frozen override of the global solo cancellation bands, from the game, schedule or city at creation.';

-- Only the fee percentages and the two time boundaries are configurable here.
-- The published policy still owns strikes, deposits, replacement spots and no-shows.
create function fieldrush_private.apply_solo_cancellation_policy(policy jsonb, rules jsonb)
returns jsonb language plpgsql immutable set search_path=pg_catalog as $$
begin
  if rules is null then return policy; end if;
  policy := jsonb_set(policy,'{solo,cancellations,early,minimumHoursBeforeKickoff}',rules->'earlyHours',false);
  policy := jsonb_set(policy,'{solo,cancellations,late,minimumHoursBeforeKickoff}',rules->'lateHours',false);
  policy := jsonb_set(policy,'{solo,cancellations,early,refundBps}',rules->'earlyRefundBps',false);
  policy := jsonb_set(policy,'{solo,cancellations,late,refundBps}',rules->'lateRefundBps',false);
  return jsonb_set(policy,'{solo,cancellations,veryLate,refundBps}',rules->'veryLateRefundBps',false);
end;
$$;

create function fieldrush_private.solo_cancellation_policy(policy jsonb)
returns jsonb language sql immutable strict set search_path=pg_catalog as $$
  select jsonb_build_object(
    'earlyHours',policy#>'{solo,cancellations,early,minimumHoursBeforeKickoff}',
    'lateHours',policy#>'{solo,cancellations,late,minimumHoursBeforeKickoff}',
    'earlyRefundBps',policy#>'{solo,cancellations,early,refundBps}',
    'lateRefundBps',policy#>'{solo,cancellations,late,refundBps}',
    'veryLateRefundBps',policy#>'{solo,cancellations,veryLate,refundBps}');
$$;
revoke all on function fieldrush_private.valid_solo_cancellation_policy(jsonb),
  fieldrush_private.apply_solo_cancellation_policy(jsonb,jsonb),
  fieldrush_private.solo_cancellation_policy(jsonb) from public,anon,authenticated;
grant execute on function fieldrush_private.valid_solo_cancellation_policy(jsonb) to service_role;

-- Reuse the audited, locked city and schedule writers. Omission on update
-- preserves a setting, explicit JSON null clears it.
do $migration$
declare d text;
begin
  d:=pg_get_functiondef('public.admin_save_fieldrush_city(uuid,text,jsonb)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,
    $a$'country_code','timezone','active'))$a$,$a$'country_code','timezone','active','cancellation_policy'))$a$);
  d:=fieldrush_rating_private.replace_required(d,'country_code,timezone,active)','country_code,timezone,active,cancellation_policy)');
  d:=fieldrush_rating_private.replace_required(d,
    $a$merged->>'timezone',(merged->>'active')::boolean)$a$,
    $a$merged->>'timezone',(merged->>'active')::boolean,nullif(merged->'cancellation_policy','null'::jsonb))$a$);
  d:=fieldrush_rating_private.replace_required(d,'active=excluded.active returning',
    'active=excluded.active,cancellation_policy=excluded.cancellation_policy returning');
  execute d;

  d:=pg_get_functiondef('public.admin_save_game_schedule(uuid,uuid,jsonb)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,
    $a$'price_fils','age_label','is_active'$a$,$a$'price_fils','age_label','is_active','cancellation_override'$a$);
  d:=fieldrush_rating_private.replace_required(d,'age_label,is_active,created_by,','age_label,is_active,cancellation_override,created_by,');
  d:=fieldrush_rating_private.replace_required(d,
    $a$(merged->>'is_active')::boolean,actor_admin_id,$a$,
    $a$(merged->>'is_active')::boolean,nullif(merged->'cancellation_override','null'::jsonb),actor_admin_id,$a$);
  d:=fieldrush_rating_private.replace_required(d,
    $a$update public.game_schedules set name=$a$,
    $a$update public.game_schedules set cancellation_override=nullif(merged->'cancellation_override','null'::jsonb),name=$a$);
  execute d;

  d:=pg_get_functiondef('fieldrush_private.generate_game_schedule(uuid)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'age_label,created_by_staff_id,','age_label,cancellation_override,created_by_staff_id,');
  d:=fieldrush_rating_private.replace_required(d,'s.age_label,s.created_by,','s.age_label,s.cancellation_override,s.created_by,');
  execute d;
end;
$migration$;

-- Add the override to the actual INSERT, before any other match terms are bound.
-- Both old and new app contracts use the same formation, minimum and audit code.
do $migration$
declare d text;
begin
  d:=pg_get_functiondef('public.admin_create_open_queue_game(uuid,uuid,timestamptz,integer,text,integer,integer,integer,integer,integer,integer)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'FUNCTION public.admin_create_open_queue_game(',
    'FUNCTION fieldrush_private.create_regional_solo_game(');
  d:=fieldrush_rating_private.replace_required(d,'attackers_per_side_to_use integer)',
    'attackers_per_side_to_use integer, cancellation_override_to_use jsonb)');
  d:=fieldrush_rating_private.replace_required(d,'age_label,created_by_staff_id,','age_label,cancellation_override,created_by_staff_id,');
  d:=fieldrush_rating_private.replace_required(d,'age_text,actor_admin_id,','age_text,cancellation_override_to_use,actor_admin_id,');
  execute d;

  d:=pg_get_functiondef('public.admin_create_open_queue_game_with_minimum(uuid,uuid,timestamptz,integer,text,integer,integer,integer,integer,integer,integer,integer)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'minimum_players_to_use integer)',
    'minimum_players_to_use integer, cancellation_override_to_use jsonb)');
  d:=fieldrush_rating_private.replace_required(d,'public.admin_create_open_queue_game(',
    'fieldrush_private.create_regional_solo_game(');
  d:=fieldrush_rating_private.replace_required(d,
    $a$attackers_per_side_to_use);
  select to_jsonb(g) into before_game$a$,
    $a$attackers_per_side_to_use,cancellation_override_to_use);
  select to_jsonb(g) into before_game$a$);
  execute d;
end;
$migration$;

revoke all on function fieldrush_private.create_regional_solo_game(uuid,uuid,timestamptz,integer,text,integer,integer,integer,integer,integer,integer,jsonb)
  from public,anon,authenticated,service_role;
revoke all on function public.admin_create_open_queue_game_with_minimum(uuid,uuid,timestamptz,integer,text,integer,integer,integer,integer,integer,integer,integer,jsonb)
  from public,anon,authenticated;
grant execute on function public.admin_create_open_queue_game_with_minimum(uuid,uuid,timestamptz,integer,text,integer,integer,integer,integer,integer,integer,integer,jsonb)
  to service_role;

create or replace function public.admin_create_open_queue_game(
  actor_admin_id uuid,field_id_to_use uuid,starts_at_to_use timestamptz,price_fils_to_use integer,
  age_label_to_use text,duration_minutes_to_use integer,highest_division_to_use integer,lowest_division_to_use integer,
  goalkeepers_per_side_to_use integer,defenders_per_side_to_use integer,attackers_per_side_to_use integer
) returns uuid language sql security definer set search_path=public,pg_temp as $$
  select fieldrush_private.create_regional_solo_game($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,null::jsonb);
$$;
create or replace function public.admin_create_open_queue_game_with_minimum(
  actor_admin_id uuid,field_id_to_use uuid,starts_at_to_use timestamptz,price_fils_to_use integer,
  age_label_to_use text,duration_minutes_to_use integer,highest_division_to_use integer,lowest_division_to_use integer,
  goalkeepers_per_side_to_use integer,defenders_per_side_to_use integer,attackers_per_side_to_use integer,
  minimum_players_to_use integer
) returns uuid language sql security definer set search_path=public,pg_temp as $$
  select public.admin_create_open_queue_game_with_minimum($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,null::jsonb);
$$;

do $migration$
declare d text;
begin
  -- The existing city-binding trigger already holds a share lock on the correct
  -- market. Resolve once there, including when a schedule generates a new game.
  d:=pg_get_functiondef('public.bind_game_market_city()'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,$a$if tg_op='UPDATE' then$a$,$a$if tg_op='UPDATE' then
    if new.cancellation_override is distinct from old.cancellation_override then
      raise exception 'A scheduled game cancellation policy cannot change. Create a new game instead.';
    end if;$a$);
  d:=fieldrush_rating_private.replace_required(d,'new.market_city_id:=market.id;',
    'new.market_city_id:=market.id;
  new.cancellation_override:=coalesce(new.cancellation_override,market.cancellation_policy);');
  execute d;

  d:=pg_get_functiondef('public.bind_fieldrush_solo_format_terms()'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'where id = new.open_queue_game_id;',
    'where id = new.open_queue_game_id;
    new.policy_snapshot := fieldrush_private.apply_solo_cancellation_policy(new.policy_snapshot,g.cancellation_override);');
  execute d;

  d:=pg_get_functiondef('public.preview_open_queue_booking_cost(uuid,text)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,$a$'policy_version_id', terms_to_use.policy_version_id,$a$,
    $a$'policy_version_id', terms_to_use.policy_version_id,
    'cancellation_policy', fieldrush_private.solo_cancellation_policy(terms_to_use.policy_snapshot),$a$);
  execute d;

  -- The general reliability screen describes the user's city defaults. The
  -- checkout and the cancellation quote both describe the game's own snapshot.
  d:=pg_get_functiondef('public.get_my_reliability_status()'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'zone text; checked_at timestamptz;',
    'zone text; city_rules jsonb; checked_at timestamptz;');
  d:=fieldrush_rating_private.replace_required(d,'select c.timezone into zone from fieldrush_private.accounts a',
    'select c.timezone,c.cancellation_policy into zone,city_rules from fieldrush_private.accounts a');
  d:=fieldrush_rating_private.replace_required(d,$a$'cancellations',policy#>'{solo,cancellations}'$a$,
    $a$'cancellations',fieldrush_private.apply_solo_cancellation_policy(policy,city_rules)#>'{solo,cancellations}'$a$);
  execute d;

  -- A half-hour threshold must produce the same instant in both the band
  -- decision and the displayed cutoff. Keep sub-percent refunds exact in text.
  d:=pg_get_functiondef('public.open_queue_cancellation_quote(uuid,uuid,timestamptz)'::regprocedure);
  d:=fieldrush_rating_private.replace_required(d,'make_interval(hours => early_hours::integer)',
    'make_interval(secs => early_hours * 3600)');
  d:=fieldrush_rating_private.replace_required(d,'make_interval(hours => late_hours::integer)',
    'make_interval(secs => late_hours * 3600)');
  -- The provider's original-method ledger pays whole cents, truncating fractional
  -- cents. Quote the actual transfer for new custom rules without changing legacy
  -- entitlements or the independently administered reliability deposit.
  d:=fieldrush_rating_private.replace_required(d,'  if booking_to_preview.reliability_deposit_fils > 0 then',
    $a$  if game_to_preview.cancellation_override is not null and game_to_preview.currency='USD' then
    fee_refund_fils := (fee_refund_fils / 10) * 10;
  end if;
  if booking_to_preview.reliability_deposit_fils > 0 then$a$);
  d:=fieldrush_rating_private.replace_required(d,'round(refund_bps_to_use / 100.0)::integer ||',
    'trim_scale(refund_bps_to_use / 100.0) ||');
  d:=fieldrush_rating_private.replace_required(d,$a$'explanation', explanation_to_use$a$,
    $a$'explanation', case when public.payment_refund_summary(booking_to_preview.payment_intent_id)->>'refund_destination'='ORIGINAL_PAYMENT_METHOD'
      then replace(explanation_to_use,'your Field Wallet','your original payment method')
      else explanation_to_use end$a$);
  execute d;
end;
$migration$;
notify pgrst,'reload schema';
