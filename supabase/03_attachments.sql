-- Private storage for email attachments. The script downloads them with a link that expires after 7 days.
insert into storage.buckets (id, name, public, file_size_limit) values ('mail-files','mail-files', false, 26214400)
  on conflict (id) do nothing;
drop policy if exists files_upload on storage.objects;
create policy files_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'mail-files' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists files_read on storage.objects;
create policy files_read on storage.objects for select to authenticated
  using (bucket_id = 'mail-files' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists files_delete on storage.objects;
create policy files_delete on storage.objects for delete to authenticated
  using (bucket_id = 'mail-files' and (storage.foldername(name))[1] = auth.uid()::text);
