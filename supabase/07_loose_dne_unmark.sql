-- 07: loose contacts list, do-not-email from HubSpot, unmark a cancelled send.
-- Run once in the Supabase SQL Editor. Safe to run again.

-- 1. HubSpot contacts with no company. They stay out of every list; each rep just sees theirs so they can fix them in HubSpot.
create table if not exists public.hs_loose (
  hubspot_id text primary key,
  rep_id uuid references public.profiles(id) on delete cascade,
  name text, email text,
  synced_at timestamptz not null default now()
);
alter table public.hs_loose enable row level security;
drop policy if exists hl_read on public.hs_loose;
create policy hl_read on public.hs_loose for select using (rep_id = auth.uid() or public.is_admin());

-- 2. Do not email: HubSpot's unsubscribe and hard bounce flags
alter table public.contacts add column if not exists hs_dne text;   -- 'Unsubscribed in HubSpot' or 'Bounced in HubSpot'

-- 3. Unmark: remember who each send stamped
alter table public.campaigns add column if not exists recipient_ids uuid[];
alter table public.campaigns add column if not exists stamped_at timestamptz;
alter table public.campaigns add column if not exists unmarked_at timestamptz;

create or replace function public.unmark_campaign(p_id uuid) returns int
language plpgsql security definer set search_path = public as $$
declare v record; n int;
begin
  select * into v from public.campaigns where id = p_id;
  if v.id is null then raise exception 'Send not found'; end if;
  if v.rep_id <> auth.uid() and not public.is_admin() then raise exception 'Not allowed'; end if;
  if v.unmarked_at is not null then return 0; end if;
  -- only clears the stamp this send made; a later send's stamp stays
  update public.contacts set last_emailed_at = null
   where id = any(coalesce(v.recipient_ids, '{}')) and last_emailed_at = v.stamped_at;
  get diagnostics n = row_count;
  update public.campaigns set unmarked_at = now() where id = p_id;
  return n;
end $$;
grant execute on function public.unmark_campaign(uuid) to authenticated;

-- 4. hs_apply: same as 06, plus do-not-email and loose contacts
create or replace function public.hs_apply(p_secret text, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r record;
  v_id uuid; v_kid uuid; v_kupd timestamptz; v_old_owner uuid;
  n_new_co int := 0; n_moved int := 0; n_unassigned int := 0;
  n_new_k int := 0; n_upd_k int := 0; n_removed int := 0; n_known int; n_loose int := 0; n_dne int := 0;
  v_counts jsonb;
begin
  if not private.secret_ok(p_secret) then raise exception 'bad secret'; end if;

  create temp table t_own on commit drop as
    select o->>'id' as hs_id, lower(o->>'email') as email from jsonb_array_elements(p->'owners') o;
  create temp table t_map on commit drop as
    select t.hs_id, t.email,
           coalesce((select om.profile_id from public.owner_map om where om.hubspot_owner_email = t.email),
                    (select u.id from auth.users u join public.profiles pr on pr.id = u.id where lower(u.email) = t.email limit 1)) as pid
    from t_own t;
  create temp table t_co on commit drop as
    select c->>'id' as hs_id, nullif(c->>'name', '') as name,
           nullif(regexp_replace(lower(coalesce(c->>'domain', '')), '^(https?://)?(www\.)?|/.*$', '', 'g'), '') as domain,
           c->>'owner_id' as own, nullif(c->>'address', '') as addr, nullif(c->>'city', '') as city,
           nullif(c->>'state', '') as state, nullif(c->>'zip', '') as zip,
           nullif(c->>'type', '') as ctype, nullif(c->>'deals', '')::int as deals
    from jsonb_array_elements(p->'companies') c;
  create temp table t_k on commit drop as
    select k->>'id' as hs_id, k->>'company_id' as hs_co,
           nullif(k->>'firstname', '') as fn, nullif(k->>'lastname', '') as ln, nullif(lower(k->>'email'), '') as email,
           coalesce(nullif(k->>'phone', ''), nullif(k->>'mobilephone', '')) as phone,
           nullif(k->>'jobtitle', '') as title, nullif(k->>'city', '') as city,
           nullif(k->>'updated', '')::timestamptz as upd,
           nullif(k->>'last_contacted', '')::timestamptz as lastc,
           case when lower(coalesce(k->>'optout', '')) = 'true' then 'Unsubscribed in HubSpot'
                when coalesce(k->>'bounce', '') <> '' then 'Bounced in HubSpot' end as dne
    from jsonb_array_elements(p->'contacts') k;

  select count(*) into n_known from public.companies where hubspot_id is not null and owner_id is not null;
  if n_known > 20 and (select count(*) from t_co) < n_known * 0.5 then
    raise exception 'HubSpot returned % companies but the toolkit has % synced. Stopped to be safe.', (select count(*) from t_co), n_known;
  end if;

  for r in select t.*, m.pid, m.email as own_email from t_co t left join t_map m on m.hs_id = t.own loop
    v_id := null;
    select id, owner_id into v_id, v_old_owner from public.companies where hubspot_id = r.hs_id;
    if v_id is null and r.pid is not null then
      select id, owner_id into v_id, v_old_owner from public.companies
       where hubspot_id is null and owner_id = r.pid
         and (norm_name = public.norm_name(r.name) or (r.domain is not null and domain = r.domain))
       limit 1;
    end if;
    if v_id is null then
      insert into public.companies (name, norm_name, domain, owner_id, hubspot_id, in_hubspot, hubspot_owner_email, state, city, company_type, num_deals, addresses)
      values (coalesce(r.name, '(no name)'), public.norm_name(r.name), r.domain, r.pid, r.hs_id, true, r.own_email, r.state, r.city, r.ctype, r.deals,
              case when coalesce(r.addr, r.city) is null then '[]'::jsonb
                   else jsonb_build_array(jsonb_build_object('type', 'billing', 'street', r.addr, 'city', r.city, 'state', r.state, 'zip', r.zip)) end);
      n_new_co := n_new_co + 1;
    else
      if v_old_owner is distinct from r.pid then n_moved := n_moved + 1; end if;
      update public.companies set
        hubspot_id = r.hs_id, in_hubspot = true, hubspot_owner_email = r.own_email,
        owner_id = r.pid,
        domain = coalesce(domain, r.domain),
        state = coalesce(r.state, state), city = coalesce(r.city, city),
        company_type = coalesce(r.ctype, company_type), num_deals = coalesce(r.deals, num_deals),
        addresses = case when addresses = '[]'::jsonb and coalesce(r.addr, r.city) is not null
                         then jsonb_build_array(jsonb_build_object('type', 'billing', 'street', r.addr, 'city', r.city, 'state', r.state, 'zip', r.zip))
                         else addresses end
      where id = v_id;
    end if;
    if r.pid is null then n_unassigned := n_unassigned + 1; end if;
  end loop;

  update public.companies set owner_id = null
   where hubspot_id is not null and owner_id is not null and hubspot_id not in (select hs_id from t_co);

  for r in select t.*, c.id as co_id from t_k t join public.companies c on c.hubspot_id = t.hs_co loop
    v_kid := null; v_kupd := null;
    select id, updated_at into v_kid, v_kupd from public.contacts where hubspot_id = r.hs_id;
    if v_kid is null and r.email is not null then
      select k.id, k.updated_at into v_kid, v_kupd from public.contacts k
       where k.hubspot_id is null and lower(k.email) = r.email and k.company_id = r.co_id
         and (lower(coalesce(k.first_name, '')) = lower(coalesce(r.fn, ''))
              or (select count(*) from public.contacts x where lower(x.email) = r.email and x.company_id = r.co_id and x.hubspot_id is null) = 1)
       order by (lower(coalesce(k.first_name, '')) = lower(coalesce(r.fn, ''))) desc
       limit 1;
    end if;
    if v_kid is null then
      insert into public.contacts (company_id, first_name, last_name, email, phone, title, city, status, hubspot_id, in_hubspot, hs_updated_at, hs_last_contacted, hs_dne)
      values (r.co_id, r.fn, r.ln, r.email, r.phone, r.title, r.city, coalesce(r.dne, 'Active'), r.hs_id, true, r.upd, r.lastc, r.dne);
      n_new_k := n_new_k + 1;
    else
      update public.contacts set
        hubspot_id = r.hs_id, in_hubspot = true, hs_missing_at = null, company_id = r.co_id, hs_updated_at = r.upd,
        hs_last_contacted = coalesce(r.lastc, hs_last_contacted),
        first_name = case when r.fn is not null and (first_name is null or r.upd > v_kupd) then r.fn else first_name end,
        last_name  = case when r.ln is not null and (last_name  is null or r.upd > v_kupd) then r.ln else last_name end,
        email      = case when r.email is not null and (email is null or r.upd > v_kupd) then r.email else email end,
        phone      = case when r.phone is not null and (phone is null or r.upd > v_kupd) then r.phone else phone end,
        title      = case when r.title is not null and (title is null or r.upd > v_kupd) then r.title else title end,
        city       = case when r.city is not null and (city is null or r.upd > v_kupd) then r.city else city end,
        -- unsubscribe always wins. A bounce is applied when HubSpot first flags it; a rep who sets it back to Active keeps it Active.
        status     = case when r.dne = 'Unsubscribed in HubSpot' then r.dne
                          when r.dne is not null and hs_dne is distinct from r.dne then r.dne
                          when r.dne is null and status in ('Unsubscribed in HubSpot', 'Bounced in HubSpot') then 'Active'
                          when status = 'Removed in HubSpot' then 'Active'
                          else status end,
        hs_dne     = r.dne
      where id = v_kid;
      n_upd_k := n_upd_k + 1;
    end if;
  end loop;
  select count(*) into n_dne from t_k where dne is not null;

  with gone as (
    update public.contacts k set hs_missing_at = now(), status = 'Removed in HubSpot'
      from public.companies c
     where k.company_id = c.id and c.hubspot_id in (select hs_id from t_co)
       and k.hubspot_id is not null and k.hubspot_id not in (select hs_id from t_k)
       and k.hs_missing_at is null
    returning k.id)
  select count(*) into n_removed from gone;

  -- loose contacts: replace the whole list each sync
  if p ? 'loose' then
    delete from public.hs_loose;
    insert into public.hs_loose (hubspot_id, rep_id, name, email)
    select l->>'id', m.pid, nullif(trim(coalesce(l->>'firstname', '') || ' ' || coalesce(l->>'lastname', '')), ''), nullif(lower(l->>'email'), '')
      from jsonb_array_elements(p->'loose') l join t_map m on m.hs_id = l->>'owner_id'
     where m.pid is not null
    on conflict (hubspot_id) do nothing;
    select count(*) into n_loose from public.hs_loose;
  end if;

  v_counts := jsonb_build_object('companies', (select count(*) from t_co), 'new_companies', n_new_co, 'moved', n_moved,
    'no_toolkit_owner', n_unassigned, 'contacts', (select count(*) from t_k), 'new_contacts', n_new_k, 'removed', n_removed,
    'do_not_email', n_dne, 'no_company', n_loose);
  insert into public.sync_runs (ok, message, counts) values (true, 'Synced', v_counts);
  delete from public.sync_runs where ran_at < now() - interval '30 days';
  return v_counts;
end $$;

select 'Done' as result;
