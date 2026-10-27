-- Forward fix for an already-applied migration (issue #2, hotfix):
-- public.migrate_legacy_appointments() re-created with two corrections.
-- The applied file itself is intentionally left untouched so its recorded
-- checksum in supabase_migrations.schema_migrations stays valid; on a fresh
-- stack both apply in order and this definition wins.
--
-- Correction 1 — legacy display field consistency on anchor:
--   When a legacy row is safely anchored, its human-facing display column
--   appointment_time is rewritten with the canonical UI format derived from
--   the actual Cairo wall clock being anchored ('HH12:MI AM', e.g.
--   '03:30 PM'). Legacy rows may carry loose spellings ('15:30', '3:30 PM'),
--   and a row displaying '15:30' while anchored at 15:30 Cairo is harmless,
--   but the display column must not contradict the anchored instant after
--   reconciliation or a later manual time edit.
--
-- Correction 2 — preserve known service duration on unreconciled rows:
--   In the known-doctor reconciliation path (unparseable time, or missing
--   buffer), the row stays unanchored (starts_at NULL) and flagged, but a
--   KNOWN service duration (>0) is now persisted on the appointment row
--   (duration_minutes = v_duration). It is recorded data the staff view can
--   use to reconcile the visit; no buffer is invented, no anchor is set.
--
-- Semantics otherwise identical: name mapping, explicit duration+buffer
-- anchor rule, deterministic day closure, unrecognized rows retained and
-- flagged, service_role-only execution, idempotent re-runs (anchored rows
-- are never reprocessed since the loop selects starts_at is null, so the
-- display rewrite and duration write happen exactly once per row).

create or replace function public.migrate_legacy_appointments()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  v_legacy_time time;
  v_duration int;
  v_buffer int;
  v_doctor_exists boolean;
begin
  -- Map recognized legacy doctor display names to catalog slugs (never
  -- touching rows already stored as slugs).
  update public.appointments a
     set doctor = d.slug
    from public.doctors d
   where a.doctor is not null
     and a.doctor != d.slug
     and (
       btrim(lower(a.doctor)) = btrim(lower(d.name_en))
       or btrim(a.doctor) = btrim(d.name_ar)
       or (d.slug = 'dr-mariam-ahmed' and btrim(lower(a.doctor)) in ('dr. sarah mitchell', 'dr sarah mitchell', 'sarah mitchell', 'dr-sarah-mitchell'))
     );

  -- Map recognized legacy service display names to catalog slugs.
  update public.appointments a
     set service = s.slug
    from public.services s
   where a.service is not null
     and a.service != s.slug
     and (
       btrim(lower(a.service)) = btrim(lower(s.name_en))
       or btrim(a.service) = btrim(s.name_ar)
     );

  for r in
    select id, doctor, service, appointment_date, appointment_time
      from public.appointments
     where starts_at is null
       and appointment_date is not null
       and status in ('confirmed', 'pending')
  loop
    v_doctor_exists := exists (
      select 1 from public.doctors where slug = r.doctor
    );

    v_legacy_time := null;
    if r.appointment_time is not null then
      begin
        v_legacy_time := btrim(r.appointment_time)::time;
      exception when others then
        begin
          v_legacy_time := to_timestamp(btrim(r.appointment_time), 'HH12:MI AM')::time;
        exception when others then
          v_legacy_time := null;
        end;
      end;
    end if;

    v_duration := null;
    v_buffer := null;
    if r.service is not null then
      select duration_minutes, buffer_minutes
        into v_duration, v_buffer
        from public.services
       where slug = r.service
       limit 1;
    end if;

    -- Anchoring requires EXPLICIT configuration of both duration and buffer
    -- (issue #2: never assume either). A known-doctor legacy visit whose
    -- service lacks duration>0 or a non-negative buffer cannot be anchored
    -- safely; it stays unanchored and the doctor's Cairo day closes for
    -- reconciliation until staff complete the service configuration and
    -- re-run this migration. Every legacy row that cannot be safely anchored
    -- gets needs_reconciliation = true, a persistent staff-facing marker
    -- (NOTICE alone is not a staff signal); a successful anchor clears it.
    if v_doctor_exists and v_legacy_time is not null
       and v_duration is not null and v_duration > 0
       and v_buffer is not null and v_buffer >= 0 then
      begin
        update public.appointments
           set starts_at = (r.appointment_date + v_legacy_time) at time zone 'Africa/Cairo',
               duration_minutes = v_duration,
               buffer_minutes = v_buffer,
               -- Keep the human-facing display consistent with the anchored
               -- Cairo wall clock (canonical UI shape, e.g. '03:30 PM').
               appointment_time = to_char(
                 r.appointment_date + v_legacy_time, 'HH12:MI AM'
               ),
               needs_reconciliation = false
         where id = r.id;
      exception
        when exclusion_violation then
          -- Conflicting legacy appointment: leave unanchored, flag it, and
          -- safely close doctor's day
          update public.appointments set needs_reconciliation = true where id = r.id;
          insert into public.schedule_exceptions (doctor_slug, exception_date, kind, reason_ar, reason_en)
          values (r.doctor, r.appointment_date, 'closed', 'مطلوب مراجعة: تعارض موعد سابق', 'Reconciliation required: conflicting legacy appointment')
          on conflict (doctor_slug, exception_date) do update
            set kind = 'closed', starts_at_local = null, ends_at_local = null, reason_en = excluded.reason_en;
          raise notice 'Legacy appointment % on % for doctor % requires reconciliation due to overlap conflict', r.id, r.appointment_date, r.doctor;
      end;
    elsif v_doctor_exists then
      -- Unparseable time, or incomplete service configuration (duration or
      -- buffer missing): flag the row, close the entire day for that doctor
      -- so online booking cannot double-book while it awaits reconciliation.
      -- A KNOWN duration (>0) is preserved on the row as recorded data for
      -- reconciliation; no buffer is invented and no anchor is set (starts_at
      -- stays NULL, buffer untouched).
      update public.appointments
         set needs_reconciliation = true,
             duration_minutes = case
               when v_duration is not null and v_duration > 0 then v_duration
               else appointments.duration_minutes
             end
       where id = r.id;
      insert into public.schedule_exceptions (doctor_slug, exception_date, kind, reason_ar, reason_en)
      values (r.doctor, r.appointment_date, 'closed', 'مطلوب مراجعة: موعد قديم غير محدد بدقة', 'Reconciliation required: unparsed legacy appointment')
      on conflict (doctor_slug, exception_date) do update
        set kind = 'closed', starts_at_local = null, ends_at_local = null, reason_en = excluded.reason_en;
      raise notice 'Legacy appointment % on % for doctor % requires reconciliation: unparsed time or incomplete service configuration', r.id, r.appointment_date, r.doctor;
    else
      -- Doctor could not be mapped to any catalog doctor: the row stays in
      -- place (staff-visible), keeps its original name untouched, and is
      -- flagged for manual reconciliation. We cannot safely block capacity
      -- for a doctor we do not know.
      update public.appointments set needs_reconciliation = true where id = r.id;
      raise notice 'Legacy appointment % on % has unknown doctor %; requires reconciliation', r.id, r.appointment_date, r.doctor;
    end if;
  end loop;
end;
$$;
-- Permissions preserved/re-asserted (same as the original migration):
revoke execute on function public.migrate_legacy_appointments() from public, anon, authenticated;
grant execute on function public.migrate_legacy_appointments() to service_role;
