-- Before 1.0.5 the checkout sheet always promises 100/50/0% at 24/10 hours.
-- Only require support for regional terms on a new, paid player quote whose
-- actual refund schedule differs. Capability hints never grant permissions.
-- The service-role capture path and the existing-intent resume path must keep
-- working even for a player who has not yet updated.
do $migration$
declare
  preview text := pg_get_functiondef('public.preview_open_queue_booking_cost(uuid,text)'::regprocedure);
begin
  execute fieldrush_rating_private.replace_required(preview,
    $before$  return jsonb_build_object(
    'formation',$before$,
    $after$  if match_fee_fils > 0
      and auth.role() = 'authenticated'
      and current_setting('request.path', true) = '/rpc/preview_open_queue_booking_cost'
      and (nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-fieldrush-refund-terms')
        is distinct from 'regional-v1'
      and fieldrush_private.solo_cancellation_policy(terms_to_use.policy_snapshot) is distinct from
        '{"earlyHours":24,"lateHours":10,"earlyRefundBps":10000,"lateRefundBps":5000,"veryLateRefundBps":0}'::jsonb
    then
      raise exception 'Update Fieldrush to review the refund terms and book this game.';
    end if;
    return jsonb_build_object(
    'formation',$after$);
end;
$migration$;
