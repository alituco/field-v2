-- A retry should keep using the same encoded clip, including downloads that
-- were never saved to a player's profile.
create table public.uploaded_replay_clip_requests (
  request_key text primary key check (length(request_key) between 1 and 240),
  provider_video_id text,
  claim_token uuid,
  claimed_at timestamptz,
  created_at timestamptz not null default now(),
  check ((claim_token is null) = (claimed_at is null))
);

alter table public.uploaded_replay_clip_requests enable row level security;
revoke all on public.uploaded_replay_clip_requests from public, anon, authenticated;
grant select, insert, update, delete on public.uploaded_replay_clip_requests to service_role;

create function public.claim_uploaded_replay_clip(request_key_to_use text, token_to_use uuid)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if token_to_use is null then
    raise exception 'A claim token is required.';
  end if;

  insert into public.uploaded_replay_clip_requests as request (request_key, claim_token, claimed_at)
  values (request_key_to_use, token_to_use, clock_timestamp())
  on conflict (request_key) do update
    set claim_token = excluded.claim_token, claimed_at = excluded.claimed_at
    where request.provider_video_id is null
      and (request.claim_token is null or request.claimed_at < clock_timestamp() - interval '2 minutes');
  return found;
end;
$$;

revoke all on function public.claim_uploaded_replay_clip(text, uuid) from public, anon, authenticated;
grant execute on function public.claim_uploaded_replay_clip(text, uuid) to service_role;
