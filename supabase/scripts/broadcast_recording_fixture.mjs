// Only for a disposable PGlite database. Never run against a shared project.
import { readFile } from "node:fs/promises";

export async function createBroadcastFixture(db, { legacy = false } = {}) {
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create table profiles(id uuid primary key);
    create table referee_profiles(profile_id uuid primary key references profiles,display_name text,phone text,role text,is_active boolean);
    create table clans(id uuid primary key,name text);
    create table fixtures(id uuid primary key,status text,venue text,home_clan_id uuid,away_clan_id uuid,video_url text);
    create table open_queue_games(id uuid primary key,status text,venue text,starts_at timestamptz,video_url text);
    create table fixture_referee_assignments(fixture_id uuid,referee_id uuid);
    create table open_queue_referee_assignments(game_id uuid,referee_id uuid);
    create table broadcast_devices(device_key text primary key,display_name text,status text default 'OFFLINE',obs_connected boolean default false,obs_streaming boolean default false,current_fixture_id uuid,current_open_queue_game_id uuid,last_seen_at timestamptz,error_message text,metadata jsonb);
    create table fixture_broadcasts(fixture_id uuid primary key,status text,stream_requested_at timestamptz,stream_started_at timestamptz,stream_stopped_at timestamptz,recording_ready_at timestamptz,replay_hls_url text,active_video_id text,error_message text,live_input_id text);
    create table open_queue_broadcasts(game_id uuid primary key,status text,stream_requested_at timestamptz,stream_started_at timestamptz,stream_stopped_at timestamptz,recording_ready_at timestamptz,replay_hls_url text,active_video_id text,error_message text,live_input_id text);
    create table broadcast_commands(id uuid primary key default gen_random_uuid(),fixture_id uuid,open_queue_game_id uuid,device_key text,action text,requested_by uuid,status text default 'PENDING',completed_at timestamptz,error_message text);
    create table fixture_events(fixture_id uuid,event_type text,created_at timestamptz);
    create table open_queue_events(game_id uuid,event_type text,occurred_at timestamptz);
  `);
  for (const name of ["20261018000100_paired_broadcast_devices.sql","20261018000200_broadcast_recording_recovery.sql"]) await db.exec(await readFile(new URL(`../migrations/${name}`,import.meta.url),"utf8"));
  if (legacy) return;

  await db.exec(`
    create schema fieldrush_private;
    create function fieldrush_private.staff_identity_is_active(uuid)
      returns boolean language sql as 'select true';
    create table fieldrush_cities(id text primary key, display_name text, timezone text);
    create table fields(id uuid primary key, name text, market_city_id text);
    create function fixture_start_at(date,text) returns timestamptz language sql as
      'select ($1 + $2::time) at time zone ''Asia/Bahrain''';
    create function fixture_end_at(date,text) returns timestamptz language sql as
      'select public.fixture_start_at($1,$2) + interval ''2 hours''';
    alter table open_queue_games add column ends_at timestamptz, add column field_id uuid;
    alter table fixtures add column match_date date, add column time_slot text;
    alter table open_queue_events add column id uuid default gen_random_uuid(), add column minute integer, add column second integer;
    alter table fixture_events add column id uuid default gen_random_uuid(), add column minute integer, add column second integer;
    alter table open_queue_broadcasts alter column status set default 'NOT_CONFIGURED', add column hls_url text;
    alter table fixture_broadcasts alter column status set default 'NOT_CONFIGURED', add column hls_url text;
  `);
  await db.exec(await readFile(new URL("../migrations/20261022000300_broadcast_replay_after_stop.sql", import.meta.url), "utf8"));
}
