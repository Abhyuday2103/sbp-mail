-- SBP Mail Toolkit: database setup. Paste all of this into Supabase > SQL Editor > New query > Run. Safe to run once.

-- 1. Rep profiles (one row per login)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  full_name text,
  title text,
  mobile text,
  office text,
  sig_extra text,                 -- optional extra signature lines the rep pastes
  role text not null default 'rep' check (role in ('rep','admin')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- 2. HubSpot owner -> toolkit rep (e.g. salessupport@pacsurfaces.com -> Abhi)
create table if not exists public.owner_map (
  hubspot_owner_email text primary key,
  profile_id uuid references public.profiles(id) on delete set null
);

-- 3. Companies
create table if not exists public.companies (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  norm_name text not null,
  domain text,
  owner_id uuid references public.profiles(id) on delete set null,
  hubspot_id text unique,
  in_hubspot boolean not null default false,
  addresses jsonb not null default '[]'::jsonb,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists companies_owner_idx on public.companies(owner_id);
create index if not exists companies_norm_idx on public.companies(norm_name);

-- 4. Contacts (several people may share one email = shared inbox)
create table if not exists public.contacts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  first_name text,
  last_name text,
  email text,
  phone text,
  title text,
  city text,
  region text,
  tier text,
  status text default 'Active',
  notes text,
  hubspot_id text,
  in_hubspot boolean not null default false,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists contacts_company_idx on public.contacts(company_id);
create index if not exists contacts_email_idx on public.contacts(lower(email));

-- 5. Send log (one row each time a rep clicks Generate)
create table if not exists public.campaigns (
  id uuid primary key default gen_random_uuid(),
  rep_id uuid not null references public.profiles(id) on delete cascade,
  subject text,
  list_label text,
  recipient_count int,
  created_at timestamptz not null default now()
);

-- 6. Last names picked per shared inbox (for the "Last time: DJ" hint)
create table if not exists public.inbox_picks (
  rep_id uuid not null references public.profiles(id) on delete cascade,
  email text not null,
  contact_ids uuid[] not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (rep_id, email)
);

-- Auto-create a profile when someone is invited and signs in
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email) values (new.id, lower(new.email))
  on conflict (id) do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Helper: is the current user an admin?
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin' and active);
$$;

create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from public.profiles where id = auth.uid();
$$;

-- Row Level Security
alter table public.profiles    enable row level security;
alter table public.owner_map   enable row level security;
alter table public.companies   enable row level security;
alter table public.contacts    enable row level security;
alter table public.campaigns   enable row level security;
alter table public.inbox_picks enable row level security;

-- profiles: see/edit yourself; admin sees all and can change roles/active
drop policy if exists p_self_read on public.profiles;
create policy p_self_read on public.profiles for select using (id = auth.uid() or public.is_admin());
drop policy if exists p_self_update on public.profiles;
create policy p_self_update on public.profiles for update using (id = auth.uid())
  with check (id = auth.uid() and role = public.my_role());
drop policy if exists p_admin_update on public.profiles;
create policy p_admin_update on public.profiles for update using (public.is_admin());

-- owner_map: admin only
drop policy if exists om_admin on public.owner_map;
create policy om_admin on public.owner_map for all using (public.is_admin()) with check (public.is_admin());

-- companies: rep works on their own; admin can read everything (read only)
drop policy if exists c_read on public.companies;
create policy c_read on public.companies for select using (owner_id = auth.uid() or public.is_admin());
drop policy if exists c_insert on public.companies;
create policy c_insert on public.companies for insert with check (owner_id = auth.uid() and created_by = auth.uid());
drop policy if exists c_update on public.companies;
create policy c_update on public.companies for update using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists c_delete on public.companies;
create policy c_delete on public.companies for delete using (owner_id = auth.uid() and not in_hubspot);

-- contacts: follow their company's owner
drop policy if exists k_read on public.contacts;
create policy k_read on public.contacts for select using (
  public.is_admin() or exists (select 1 from public.companies c where c.id = company_id and c.owner_id = auth.uid()));
drop policy if exists k_write on public.contacts;
create policy k_write on public.contacts for all using (
  exists (select 1 from public.companies c where c.id = company_id and c.owner_id = auth.uid()))
  with check (exists (select 1 from public.companies c where c.id = company_id and c.owner_id = auth.uid()));

-- campaigns: rep adds and reads own; admin reads all
drop policy if exists cp_read on public.campaigns;
create policy cp_read on public.campaigns for select using (rep_id = auth.uid() or public.is_admin());
drop policy if exists cp_insert on public.campaigns;
create policy cp_insert on public.campaigns for insert with check (rep_id = auth.uid());

-- inbox_picks: own only
drop policy if exists ip_own on public.inbox_picks;
create policy ip_own on public.inbox_picks for all using (rep_id = auth.uid()) with check (rep_id = auth.uid());

-- Storage bucket for signature logo and email images (public read so recipients can see them)
insert into storage.buckets (id, name, public) values ('mail-images','mail-images', true)
  on conflict (id) do nothing;
drop policy if exists img_upload on storage.objects;
create policy img_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'mail-images' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists img_delete on storage.objects;
create policy img_delete on storage.objects for delete to authenticated
  using (bucket_id = 'mail-images' and (storage.foldername(name))[1] = auth.uid()::text);
