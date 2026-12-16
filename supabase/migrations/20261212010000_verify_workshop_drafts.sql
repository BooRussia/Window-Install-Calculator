-- Only the owner can see pricing. Never put a draft in the shared model JSON.
create table public.verify_workshop_drafts (
  verify_id uuid primary key references public.verify_jobs(id) on delete cascade,
  draft jsonb not null check (jsonb_typeof(draft) = 'object' and pg_column_size(draft) <= 1048576),
  revision uuid not null default gen_random_uuid(),
  saved_at timestamptz not null default now()
);
alter table public.verify_workshop_drafts enable row level security;
revoke all on public.verify_workshop_drafts from public, anon, authenticated;
grant select, insert (verify_id, draft), update (draft) on public.verify_workshop_drafts to authenticated;
create policy "Workshop owner" on public.verify_workshop_drafts for all to authenticated
  using (exists (select 1 from public.verify_jobs j where j.id = verify_id and j.user_id = (select auth.uid())))
  with check (exists (select 1 from public.verify_jobs j where j.id = verify_id and j.user_id = (select auth.uid())));

create function public.verify_workshop_stamp() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.revision := gen_random_uuid();
  new.saved_at := now();
  return new;
end;
$$;
revoke all on function public.verify_workshop_stamp() from public, anon, authenticated;
create trigger stamp_workshop before update on public.verify_workshop_drafts
  for each row execute function public.verify_workshop_stamp();
