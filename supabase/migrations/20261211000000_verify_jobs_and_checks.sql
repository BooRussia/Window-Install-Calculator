-- 3D Opening Verifier (#/verify) — per-job building model + order sheet, and
-- per-opening site-walk results.
--
-- verify_jobs   one row per verified house: the simplified 3D model, the order
--               lines (vendor, quote, unit / R.O. / M.O.) and the plan callouts
--               (schema "anchor-verify/1"). Owner-only, like public.jobs. It can be
--               linked to an Anchor job via job_id so Job Files shows "3D Verify".
-- verify_checks one row per opening: the walk-the-site ✓ / ✗, the note and the
--               field measurement. A row per opening (not a blob) so two phones
--               walking the same house never overwrite each other's results.
--
-- Customer names, addresses and quote totals live here behind RLS instead of
-- in a static file the site would serve publicly.

create table if not exists public.verify_jobs (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  slug        text not null,
  job_id      uuid references public.jobs (id) on delete set null,
  data        jsonb not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint verify_jobs_slug_chk  check (slug ~ '^[a-z0-9-]{1,80}$'),
  constraint verify_jobs_data_size check (pg_column_size(data) <= 1048576),
  constraint verify_jobs_user_slug unique (user_id, slug)
);
create index if not exists verify_jobs_job_idx on public.verify_jobs (job_id);

create table if not exists public.verify_checks (
  verify_id   uuid not null references public.verify_jobs (id) on delete cascade,
  opening_id  text not null,
  status      text,                -- 'ok' | 'bad' | null (measured, not judged yet)
  mode        text,                -- 'mo' | 'ro' | 'unit' — what was checked
  note        text,
  measured_w  text,                -- as typed in the field, e.g. 38 3/4
  measured_h  text,
  updated_by  uuid default auth.uid() references auth.users (id) on delete set null,
  updated_at  timestamptz not null default now(),
  primary key (verify_id, opening_id),
  constraint verify_checks_opening_chk check (char_length(opening_id) between 1 and 40),
  constraint verify_checks_status_chk  check (status is null or status in ('ok','bad')),
  constraint verify_checks_mode_chk    check (mode is null or mode in ('mo','ro','unit')),
  constraint verify_checks_note_len    check (char_length(coalesce(note,'')) <= 2000),
  constraint verify_checks_meas_len    check (char_length(coalesce(measured_w,'')) <= 40 and char_length(coalesce(measured_h,'')) <= 40)
);

alter table public.verify_jobs   enable row level security;
alter table public.verify_checks enable row level security;

drop policy if exists "verify_jobs owner" on public.verify_jobs;
create policy "verify_jobs owner" on public.verify_jobs
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check (
    (select auth.uid()) = user_id
    and (job_id is null or exists (select 1 from public.jobs j where j.id = job_id and j.user_id = (select auth.uid())))
  );

drop policy if exists "verify_checks owner" on public.verify_checks;
create policy "verify_checks owner" on public.verify_checks
  for all to authenticated
  using (exists (select 1 from public.verify_jobs v where v.id = verify_id and v.user_id = (select auth.uid())))
  with check (exists (select 1 from public.verify_jobs v where v.id = verify_id and v.user_id = (select auth.uid())));

revoke all on public.verify_jobs, public.verify_checks from anon;
grant select, insert, update, delete on public.verify_jobs, public.verify_checks to authenticated;
