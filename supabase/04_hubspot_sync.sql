-- SBP Mail Toolkit: HubSpot sync. Paste all of this into Supabase > SQL Editor > New query > Run. Safe to run again.

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

-- 1. New columns
alter table public.contacts  add column if not exists hs_missing_at timestamptz;   -- set when HubSpot no longer has the contact
alter table public.contacts  add column if not exists hs_updated_at timestamptz;   -- HubSpot's last change time
alter table public.companies add column if not exists hubspot_owner_email text;    -- who owns it in HubSpot, even if no toolkit login

-- 2. A private secret that only the database and the sync know
create schema if not exists private;
revoke all on schema private from anon, authenticated;
create table if not exists private.settings (key text primary key, value text not null);
insert into private.settings (key, value)
  values ('sync_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
  on conflict (key) do nothing;

-- 3. Sync history (everyone logged in can see if the sync is running; only the sync writes it)
create table if not exists public.sync_runs (
  id bigint generated always as identity primary key,
  ran_at timestamptz not null default now(),
  ok boolean not null,
  message text,
  counts jsonb
);
alter table public.sync_runs enable row level security;
drop policy if exists sr_read on public.sync_runs;
create policy sr_read on public.sync_runs for select to authenticated using (true);

-- 4. Same company-name cleanup the web page uses
create or replace function public.norm_name(s text) returns text language sql immutable as $$
  select trim(regexp_replace(
    regexp_replace(
      regexp_replace(replace(lower(coalesce(s, '')), '&', ' and '), '[^a-z0-9 ]+', ' ', 'g'),
      '\m(llc|inc|incorporated|corp|corporation|co|company|ltd|limited|the)\M', ' ', 'g'),
    '\s+', ' ', 'g'));
$$;

create or replace function private.secret_ok(p_secret text) returns boolean
language sql stable security definer set search_path = private as $$
  select exists (select 1 from private.settings where key = 'sync_secret' and value = p_secret);
$$;

-- 5. Which HubSpot owners belong to a toolkit rep
create or replace function public.hs_mapped(p_secret text, p_owners jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not private.secret_ok(p_secret) then raise exception 'bad secret'; end if;
  return coalesce((
    select jsonb_agg(o->>'id')
    from jsonb_array_elements(p_owners) o
    where exists (select 1 from public.owner_map om where om.hubspot_owner_email = lower(o->>'email') and om.profile_id is not null)
       or exists (select 1 from auth.users u join public.profiles pr on pr.id = u.id where lower(u.email) = lower(o->>'email'))
  ), '[]'::jsonb);
end $$;

-- 6. Apply one full pull from HubSpot
create or replace function public.hs_apply(p_secret text, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r record;
  v_id uuid; v_kid uuid; v_kupd timestamptz; v_old_owner uuid;
  n_new_co int := 0; n_moved int := 0; n_unassigned int := 0;
  n_new_k int := 0; n_upd_k int := 0; n_removed int := 0; n_known int;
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
           nullif(c->>'state', '') as state, nullif(c->>'zip', '') as zip
    from jsonb_array_elements(p->'companies') c;
  create temp table t_k on commit drop as
    select k->>'id' as hs_id, k->>'company_id' as hs_co,
           nullif(k->>'firstname', '') as fn, nullif(k->>'lastname', '') as ln, nullif(lower(k->>'email'), '') as email,
           coalesce(nullif(k->>'phone', ''), nullif(k->>'mobilephone', '')) as phone,
           nullif(k->>'jobtitle', '') as title, nullif(k->>'city', '') as city,
           nullif(k->>'updated', '')::timestamptz as upd
    from jsonb_array_elements(p->'contacts') k;

  -- safety: a pull that looks badly incomplete must not unassign half the book
  select count(*) into n_known from public.companies where hubspot_id is not null and owner_id is not null;
  if n_known > 20 and (select count(*) from t_co) < n_known * 0.5 then
    raise exception 'HubSpot returned % companies but the toolkit has % synced. Stopped to be safe.', (select count(*) from t_co), n_known;
  end if;

  -- companies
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
      insert into public.companies (name, norm_name, domain, owner_id, hubspot_id, in_hubspot, hubspot_owner_email, addresses)
      values (coalesce(r.name, '(no name)'), public.norm_name(r.name), r.domain, r.pid, r.hs_id, true, r.own_email,
              case when coalesce(r.addr, r.city) is null then '[]'::jsonb
                   else jsonb_build_array(jsonb_build_object('type', 'billing', 'street', r.addr, 'city', r.city, 'state', r.state, 'zip', r.zip)) end);
      n_new_co := n_new_co + 1;
    else
      if v_old_owner is distinct from r.pid then n_moved := n_moved + 1; end if;
      update public.companies set
        hubspot_id = r.hs_id, in_hubspot = true, hubspot_owner_email = r.own_email,
        owner_id = r.pid,                                   -- HubSpot decides who owns the account
        domain = coalesce(domain, r.domain),
        addresses = case when addresses = '[]'::jsonb and coalesce(r.addr, r.city) is not null
                         then jsonb_build_array(jsonb_build_object('type', 'billing', 'street', r.addr, 'city', r.city, 'state', r.state, 'zip', r.zip))
                         else addresses end
      where id = v_id;
    end if;
    if r.pid is null then n_unassigned := n_unassigned + 1; end if;
  end loop;

  -- companies that left every toolkit rep in HubSpot: hide them (nobody owns them in the toolkit)
  update public.companies set owner_id = null
   where hubspot_id is not null and owner_id is not null and hubspot_id not in (select hs_id from t_co);

  -- contacts
  for r in select t.*, c.id as co_id from t_k t join public.companies c on c.hubspot_id = t.hs_co loop
    v_kid := null; v_kupd := null;
    select id, updated_at into v_kid, v_kupd from public.contacts where hubspot_id = r.hs_id;
    if v_kid is null and r.email is not null then
      -- a contact the rep added by hand: same email at the same company, same first name if it's a shared inbox
      select k.id, k.updated_at into v_kid, v_kupd from public.contacts k
       where k.hubspot_id is null and lower(k.email) = r.email and k.company_id = r.co_id
         and (lower(coalesce(k.first_name, '')) = lower(coalesce(r.fn, ''))
              or (select count(*) from public.contacts x where lower(x.email) = r.email and x.company_id = r.co_id and x.hubspot_id is null) = 1)
       order by (lower(coalesce(k.first_name, '')) = lower(coalesce(r.fn, ''))) desc
       limit 1;
    end if;
    if v_kid is null then
      insert into public.contacts (company_id, first_name, last_name, email, phone, title, city, status, hubspot_id, in_hubspot, hs_updated_at)
      values (r.co_id, r.fn, r.ln, r.email, r.phone, r.title, r.city, 'Active', r.hs_id, true, r.upd);
      n_new_k := n_new_k + 1;
    else
      -- newest change wins; HubSpot never blanks out a field
      update public.contacts set
        hubspot_id = r.hs_id, in_hubspot = true, hs_missing_at = null, company_id = r.co_id, hs_updated_at = r.upd,
        first_name = case when r.fn is not null and (first_name is null or r.upd > v_kupd) then r.fn else first_name end,
        last_name  = case when r.ln is not null and (last_name  is null or r.upd > v_kupd) then r.ln else last_name end,
        email      = case when r.email is not null and (email is null or r.upd > v_kupd) then r.email else email end,
        phone      = case when r.phone is not null and (phone is null or r.upd > v_kupd) then r.phone else phone end,
        title      = case when r.title is not null and (title is null or r.upd > v_kupd) then r.title else title end,
        city       = case when r.city is not null and (city is null or r.upd > v_kupd) then r.city else city end,
        status     = case when status = 'Removed in HubSpot' then 'Active' else status end
      where id = v_kid;
      n_upd_k := n_upd_k + 1;
    end if;
  end loop;

  -- contacts HubSpot no longer has at a synced company: keep them, grey them out once
  with gone as (
    update public.contacts k set hs_missing_at = now(), status = 'Removed in HubSpot'
      from public.companies c
     where k.company_id = c.id and c.hubspot_id in (select hs_id from t_co)
       and k.hubspot_id is not null and k.hubspot_id not in (select hs_id from t_k)
       and k.hs_missing_at is null
    returning k.id)
  select count(*) into n_removed from gone;

  v_counts := jsonb_build_object('companies', (select count(*) from t_co), 'new_companies', n_new_co, 'moved', n_moved,
    'no_toolkit_owner', n_unassigned, 'contacts', (select count(*) from t_k), 'new_contacts', n_new_k, 'removed', n_removed);
  insert into public.sync_runs (ok, message, counts) values (true, 'Synced', v_counts);
  delete from public.sync_runs where ran_at < now() - interval '30 days';
  return v_counts;
end $$;

create or replace function public.hs_fail(p_secret text, p_message text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not private.secret_ok(p_secret) then raise exception 'bad secret'; end if;
  insert into public.sync_runs (ok, message) values (false, left(p_message, 500));
end $$;

-- 7. Start a sync now (admins, from the Admin tab)
create or replace function public.request_sync() returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  perform net.http_post(
    url := 'https://nglfnbzfpvapoeuqayrz.supabase.co/functions/v1/hubspot',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-sync-secret', (select value from private.settings where key = 'sync_secret')),
    body := '{"action":"sync"}'::jsonb,
    timeout_milliseconds := 150000);
end $$;
revoke execute on function public.request_sync() from public, anon;
grant execute on function public.request_sync() to authenticated;

-- 8. Every hour at :07
select cron.schedule('sbp-hubspot-sync', '7 * * * *', $cron$
  select net.http_post(
    url := 'https://nglfnbzfpvapoeuqayrz.supabase.co/functions/v1/hubspot',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-sync-secret', (select value from private.settings where key = 'sync_secret')),
    body := '{"action":"sync"}'::jsonb,
    timeout_milliseconds := 150000);
$cron$);

select 'HubSpot sync is set up' as done;
