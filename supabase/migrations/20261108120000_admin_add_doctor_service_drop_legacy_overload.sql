-- Issue #86 integration diagnosis: `admin_add_doctor_service` was deployed
-- with two overlapping overloads:
--   * (text, text)             from 20261104150000 (pre-pricing era)
--   * (text, text, numeric)    from 20261106140000 (issue #85 pricing), with
--                              `p_price_egp numeric default null`
-- PostgREST cannot disambiguate the two entry points for the same 2-field
-- RPC body and answers PGRST203 (HTTP 300), which the admin gateway maps to
-- `backend_unavailable` — every eligibility write through the HTTP admin API
-- was failing on a freshly migrated database.
--
-- The legacy 2-arg overload is forward-dropped (never edit applied history).
-- 2-arity calls keep working because the 3-arg definition declares a default
-- for `p_price_egp`, so `{ p_doctor, p_service }` RPC bodies resolve to the
-- 3-arg function with a null price — exactly the behavior the 2-arg overload
-- anchored in 20261106140000 (lines 2120-2125) intended.

drop function if exists public.admin_add_doctor_service(text, text);

-- Re-affirm the intended surface on the surviving signature.
revoke execute on function public.admin_add_doctor_service(text, text, numeric)
  from public, anon;
grant execute on function public.admin_add_doctor_service(text, text, numeric)
  to authenticated;
