-- Independent decisions per discrepancy. A walk save or clear must never
-- update these rows. A revised plan/order invalidates the old decision.
create table public.verify_order_reviews (
  verify_id uuid not null references public.verify_jobs(id) on delete cascade,
  opening_id text not null check (length(opening_id) between 1 and 40),
  code text not null check (code in ('TYPE','COUNT','PANELS','SIZE','MO_RULE')),
  plan_snapshot jsonb not null,
  order_snapshot jsonb not null,
  confirmed_at timestamptz not null default now(),
  primary key (verify_id, opening_id, code)
);
alter table public.verify_order_reviews enable row level security;
revoke all on public.verify_order_reviews from public, anon, authenticated;
grant select on public.verify_order_reviews to authenticated;
create policy "Review job owner" on public.verify_order_reviews for select to authenticated
  using (exists (select 1 from public.verify_jobs j where j.id = verify_id and j.user_id = (select auth.uid())));

-- Invoker rights for the owner's RPC. Also called inside verify_share_get,
-- which already limits the result to the job matching the share token.
create function public.verify_review_list(p_verify_id uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('opening_id', r.opening_id,
    'code', r.code, 'confirmed_at', r.confirmed_at)), '[]'::jsonb)
  from public.verify_jobs v join public.verify_order_reviews r on r.verify_id = v.id
  cross join lateral jsonb_array_elements(v.data->'openings') o
  where v.id = p_verify_id and o->>'id' = r.opening_id
    and o->'plan' = r.plan_snapshot and o->'order' = r.order_snapshot;
$$;
revoke all on function public.verify_review_list(uuid) from public, anon;
grant execute on function public.verify_review_list(uuid) to authenticated;

create function public.verify_review_set(p_opening text, p_code text, p_confirm boolean,
  p_plan jsonb, p_order jsonb, p_token text default null, p_verify_id uuid default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare job_id uuid;
begin
  if p_confirm is null or p_code is null or p_code not in ('TYPE','COUNT','PANELS','SIZE','MO_RULE') then return false; end if;
  select v.id into job_id from public.verify_jobs v
    where ((p_token is not null and v.share_token = p_token)
        or (p_token is null and v.id = p_verify_id and v.user_id = auth.uid()))
      and exists (select 1 from jsonb_array_elements(v.data->'openings') o
        where o->>'id' = p_opening and o->'plan' = p_plan and o->'order' = p_order
          and jsonb_typeof(p_order) = 'object' and jsonb_typeof(p_plan) = 'object')
    for share;
  if job_id is null then return false; end if;
  if p_confirm then
    insert into public.verify_order_reviews (verify_id, opening_id, code, plan_snapshot, order_snapshot)
      values (job_id, p_opening, p_code, p_plan, p_order)
      on conflict (verify_id, opening_id, code) do update
        set plan_snapshot = excluded.plan_snapshot, order_snapshot = excluded.order_snapshot, confirmed_at = now();
  else
    delete from public.verify_order_reviews where verify_id = job_id and opening_id = p_opening and code = p_code;
  end if;
  return true;
end;
$$;
revoke all on function public.verify_review_set(text,text,boolean,jsonb,jsonb,text,uuid) from public;
grant execute on function public.verify_review_set(text,text,boolean,jsonb,jsonb,text,uuid) to anon, authenticated;

create or replace function public.verify_share_get(p_token text)
 returns jsonb language sql stable security definer set search_path to 'public'
as $function$
  select jsonb_build_object(
    'data', v.data || jsonb_build_object('orders', coalesce(
      (select jsonb_agg((o.val - 'total' - 'file') order by o.ord)
         from jsonb_array_elements(v.data->'orders') with ordinality as o(val, ord)), '[]'::jsonb)),
    'reviews', public.verify_review_list(v.id),
    'checks', coalesce(
      (select jsonb_agg(jsonb_build_object(
         'opening_id', c.opening_id, 'status', c.status, 'mode', c.mode, 'note', c.note,
         'measured_w', c.measured_w, 'measured_h', c.measured_h, 'tags', c.tags, 'updated_at', c.updated_at))
         from public.verify_checks c where c.verify_id = v.id), '[]'::jsonb))
  from public.verify_jobs v
  where p_token is not null and v.share_token = p_token;
$function$;
