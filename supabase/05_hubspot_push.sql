-- SBP Mail Toolkit: lets the toolkit add new contacts and companies to HubSpot under the right owner.
-- Paste into Supabase > SQL Editor > New query > Run. Safe to run again.
create or replace function public.my_hubspot_owner_emails() returns text[]
language sql stable security definer set search_path = public as $$
  select array(
    select hubspot_owner_email from public.owner_map where profile_id = auth.uid()
    union
    select lower(email) from auth.users where id = auth.uid()
  );
$$;
revoke execute on function public.my_hubspot_owner_emails() from public, anon;
grant execute on function public.my_hubspot_owner_emails() to authenticated;
select 'Done' as result;
