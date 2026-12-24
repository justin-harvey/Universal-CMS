-- mail-first-cms: let editors open files in the private documents bucket.
-- Needed to read an emailed PDF before approving it. Still closed to the public.
begin;
drop policy if exists documents_editor_read on storage.objects;
create policy documents_editor_read on storage.objects
  for select to authenticated
  using (bucket_id = 'documents' and public.is_editor());
commit;
