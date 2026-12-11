-- Site-walk tags on each opening's result: ✗ reasons (not_built, too_small, too_big,
-- wrong_height, wrong_spot, out_of_square) and "oversize" on a ✓ that measured bigger.
alter table public.verify_checks add column if not exists tags text[];

create or replace function public.verify_share_get(p_token text)
 returns jsonb language sql stable security definer set search_path to 'public'
as $function$
  select jsonb_build_object(
    'data', v.data || jsonb_build_object('orders', coalesce(
      (select jsonb_agg((o.val - 'total' - 'file') order by o.ord)
         from jsonb_array_elements(v.data->'orders') with ordinality as o(val, ord)), '[]'::jsonb)),
    'checks', coalesce(
      (select jsonb_agg(jsonb_build_object(
         'opening_id', c.opening_id, 'status', c.status, 'mode', c.mode, 'note', c.note,
         'measured_w', c.measured_w, 'measured_h', c.measured_h, 'tags', c.tags, 'updated_at', c.updated_at))
         from public.verify_checks c where c.verify_id = v.id), '[]'::jsonb))
  from public.verify_jobs v
  where p_token is not null and v.share_token = p_token;
$function$;

drop function if exists public.verify_share_save(text, text, text, text, text, text, text, timestamptz, boolean);

create function public.verify_share_save(p_token text, p_opening text, p_status text default null, p_mode text default null,
  p_note text default null, p_w text default null, p_h text default null, p_at timestamptz default null,
  p_delete boolean default false, p_tags text[] default null)
 returns boolean language plpgsql security definer set search_path to 'public'
as $function$
declare v_id uuid; v_tags text[];
begin
  select v.id into v_id
    from public.verify_jobs v
   where p_token is not null and v.share_token = p_token
     and exists (select 1 from jsonb_array_elements(v.data->'openings') o where o->>'id' = p_opening);
  if v_id is null then return false; end if;

  if p_delete then
    delete from public.verify_checks where verify_id = v_id and opening_id = p_opening;
    return true;
  end if;

  -- short tag codes only: at most 8, 32 chars each
  select array_agg(t) into v_tags
    from (select left(t, 32) t from unnest(coalesce(p_tags, '{}')) t where t <> '' limit 8) s;

  insert into public.verify_checks (verify_id, opening_id, status, mode, note, measured_w, measured_h, tags, updated_by, updated_at)
  values (v_id, p_opening, nullif(p_status, ''), nullif(p_mode, ''), nullif(p_note, ''), nullif(p_w, ''), nullif(p_h, ''),
          v_tags, auth.uid(), least(coalesce(p_at, now()), now()))
  on conflict (verify_id, opening_id) do update
     set status = excluded.status, mode = excluded.mode, note = excluded.note,
         measured_w = excluded.measured_w, measured_h = excluded.measured_h, tags = excluded.tags,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  return true;
end;
$function$;

revoke all on function public.verify_share_save(text, text, text, text, text, text, text, timestamptz, boolean, text[]) from public;
grant execute on function public.verify_share_save(text, text, text, text, text, text, text, timestamptz, boolean, text[]) to anon, authenticated, service_role;
