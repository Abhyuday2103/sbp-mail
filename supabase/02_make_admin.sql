-- Run AFTER Abhi has logged in once. Makes Abhi an admin and maps the old HubSpot owner email to him.
update public.profiles set role = 'admin' where email = 'abhi@pacsurfaces.com';
insert into public.owner_map (hubspot_owner_email, profile_id)
  select 'salessupport@pacsurfaces.com', id from public.profiles where email = 'abhi@pacsurfaces.com'
  on conflict (hubspot_owner_email) do update set profile_id = excluded.profile_id;
select email, role from public.profiles;
