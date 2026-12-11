-- 3D Verify — public share link (#/v/<share_token>).
--
-- Anyone with the link can open the 3D model and order sheet and record
-- walk-the-site ✓ / ✗, notes and measurements — no Anchor account needed, the
-- same unguessable-link model as the public quote / e-sign links. The token is
-- 32 random hex chars; NULL means sharing is off. The owner turns it on, makes a
-- new one (old link stops working) or turns it off from the verifier.
--
-- Anonymous callers never touch the tables directly (RLS stays owner-only):
-- they go through these two SECURITY DEFINER functions, which only ever reach
-- the one model the token points at. Vendor quote totals and source file names
-- are stripped from what the public link returns.

alter table public.verify_jobs add column if not exists share_token text;
alter table public.verify_jobs drop constraint if exists verify_jobs_share_token_chk;
alter table public.verify_jobs add constraint verify_jobs_share_token_chk
  check (share_token is null or share_token ~ '^[A-Za-z0-9_-]{24,64}$');
create unique index if not exists verify_jobs_share_token_idx on public.verify_jobs (share_token) where share_token is not null;

create or replace function public.verify_share_get(p_token text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'data', v.data || jsonb_build_object('orders', coalesce(
      (select jsonb_agg((o.val - 'total' - 'file') order by o.ord)
         from jsonb_array_elements(v.data->'orders') with ordinality as o(val, ord)), '[]'::jsonb)),
    'checks', coalesce(
      (select jsonb_agg(jsonb_build_object(
         'opening_id', c.opening_id, 'status', c.status, 'mode', c.mode, 'note', c.note,
         'measured_w', c.measured_w, 'measured_h', c.measured_h, 'updated_at', c.updated_at))
         from public.verify_checks c where c.verify_id = v.id), '[]'::jsonb))
  from public.verify_jobs v
  where p_token is not null and v.share_token = p_token;
$$;

create or replace function public.verify_share_save(
  p_token text, p_opening text,
  p_status text default null, p_mode text default null, p_note text default null,
  p_w text default null, p_h text default null, p_at timestamptz default null,
  p_delete boolean default false)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare v_id uuid;
begin
  -- only a real opening of the model the token points at
  select v.id into v_id
    from public.verify_jobs v
   where p_token is not null and v.share_token = p_token
     and exists (select 1 from jsonb_array_elements(v.data->'openings') o where o->>'id' = p_opening);
  if v_id is null then return false; end if;

  if p_delete then
    delete from public.verify_checks where verify_id = v_id and opening_id = p_opening;
    return true;
  end if;

  insert into public.verify_checks (verify_id, opening_id, status, mode, note, measured_w, measured_h, updated_by, updated_at)
  values (v_id, p_opening, nullif(p_status, ''), nullif(p_mode, ''), nullif(p_note, ''), nullif(p_w, ''), nullif(p_h, ''),
          auth.uid(), least(coalesce(p_at, now()), now()))
  on conflict (verify_id, opening_id) do update
     set status = excluded.status, mode = excluded.mode, note = excluded.note,
         measured_w = excluded.measured_w, measured_h = excluded.measured_h,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  return true;
end;
$$;

revoke all on function public.verify_share_get(text) from public;
revoke all on function public.verify_share_save(text, text, text, text, text, text, text, timestamptz, boolean) from public;
grant execute on function public.verify_share_get(text) to anon, authenticated;
grant execute on function public.verify_share_save(text, text, text, text, text, text, text, timestamptz, boolean) to anon, authenticated;
