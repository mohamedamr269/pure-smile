-- Server-side rate limiting for the public clinic API (issue #64).
--
-- The public discovery endpoints are unauthenticated reads, so abuse has to
-- be bounded server-side. The rate limit is a DB fixed-window counter, NOT a
-- per-process in-memory counter: it survives worker restarts/rebalancing and
-- is shared by every edge worker serving the function.
--
-- Bounded storage/behavior by design:
--   * at most one row per client key (primary key on client_key);
--   * every call expires rows whose window ended more than two windows ago
--     (indexed on window_started_at), so rows live at most two windows and
--     the table size is bounded by request volume without any cron job;
--   * the caller may only shift the limit/window within tight clamps
--     (1..240 hits, 10..3600 seconds), so the boundary can never turn the
--     limiter off or widen it unboundedly;
--   * the key arrives pre-hashed (SHA-256) from the handler; the limiter
--     stores no IP address, header value, or other identifier.
--
-- The RPC is executable ONLY by service_role. The public edge function
-- reaches it with the platform-provided service-role key, kept strictly
-- inside the function; every anonymous (anon) and authenticated caller is
-- revoked, so no caller can ever POST it directly with a fresh arbitrary
-- client key on every request — that would mint unbounded rows and bypass
-- the endpoint's rate limits entirely. Catalog and availability reads
-- remain anon-key reads with RLS authoritative.

create table if not exists public.public_api_rate_limits (
  client_key text primary key,
  window_started_at timestamptz not null,
  hits integer not null check (hits >= 0)
);

create index if not exists public_api_rate_limits_window_idx
  on public.public_api_rate_limits (window_started_at);

alter table public.public_api_rate_limits enable row level security;
revoke all on table public.public_api_rate_limits from anon, authenticated,
  public;

-- Anonymous HTTP traffic is the limiter's own subject; it must never read the
-- counters.
create policy "No direct rate-limit table access"
  on public.public_api_rate_limits for select
  to anon, authenticated
  using (false);

create or replace function public.check_public_api_rate_limit(
  p_client_key text,
  p_limit integer default 60,
  p_window_seconds integer default 60
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  -- Bounded knobs: the handler cannot disable or unbound the limiter.
  v_limit int := greatest(1, least(coalesce(p_limit, 60), 240));
  v_window int := greatest(10, least(coalesce(p_window_seconds, 60), 3600));
  v_key text;
  v_window_start timestamptz;
  v_hits int;
  v_reset_in int;
begin
  if p_client_key is null or btrim(p_client_key) = ''
     or length(p_client_key) > 128 then
    -- An unusable key still counts, against one shared bounded bucket —
    -- requests can never rate-limit-bypass by omitting identifying data.
    v_key := 'unidentified';
  else
    v_key := left(btrim(p_client_key), 128);
  end if;

  -- Bounded storage: expire everything whose window ended more than two
  -- windows ago on any call (no cron; the index keeps this cheap).
  delete from public.public_api_rate_limits
   where window_started_at < v_now - (v_window * 2 * interval '1 second');

  -- One atomic fixed-window increment per key: concurrent requests serialize
  -- on the row and the CASE picks new-window vs mid-window in one statement.
  insert into public.public_api_rate_limits as r
    (client_key, window_started_at, hits)
  values (v_key, v_now, 1)
  on conflict (client_key) do update
    set window_started_at = case
          when r.window_started_at < v_now - (v_window * interval '1 second')
            then v_now
          else r.window_started_at end,
        hits = case
          when r.window_started_at < v_now - (v_window * interval '1 second')
            then 1
          else r.hits + 1 end
  returning window_started_at, hits
    into v_window_start, v_hits;

  v_reset_in := greatest(
    1,
    ceil(extract(epoch from (v_window_start + (v_window * interval '1 second') - v_now)))::int
  );

  if v_hits > v_limit then
    return jsonb_build_object(
      'allowed', false,
      'limit', v_limit,
      'remaining', 0,
      'retry_after_seconds', v_reset_in
    );
  end if;

  return jsonb_build_object(
    'allowed', true,
    'limit', v_limit,
    'remaining', v_limit - v_hits,
    'retry_after_seconds', null
  );
end;
$$;

-- EXECUTE belongs to service_role alone (the public edge function's own
-- server credential — anon and authenticated callers are explicitly revoked
-- so the limiter cannot be driven directly with arbitrary fresh keys).
revoke execute on function public.check_public_api_rate_limit(text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.check_public_api_rate_limit(text, integer, integer)
  to service_role;

comment on function public.check_public_api_rate_limit(text, integer, integer) is
  'Internal-only fixed-window rate-limit increment for the public clinic API (issue #64). EXECUTE is granted to service_role only: the public-clinic-api edge function invokes it server-side with its service-role key; anon/authenticated cannot call it directly, so rate-limit counters cannot be minted or bypassed with arbitrary client keys.';

comment on table public.public_api_rate_limits is
  'Fixed-window rate-limit counters for the public clinic API (issue #64). One row per pre-hashed client key; bounded storage via per-call expiration in check_public_api_rate_limit(). Holds no personal data — keys are SHA-256 digests computed by the handler.';
