-- =============================================================================
--  Student Ledger SaaS - 0004 logo storage
--  Public read bucket "logos". Only an institution admin can upload or replace
--  a file inside their own institution folder: logos/<institution_id>/...
--  Max 300 KB; PNG, JPEG or WebP only (the browser compresses before upload).
-- =============================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('logos', 'logos', true, 307200, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do update set
  public = true,
  file_size_limit = 307200,
  allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp'];

-- Safe helper: true when the first folder of an object path is an institution
-- id and the caller is an active admin of that institution.
create or replace function private.can_manage_logo(p_name text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare
  v_first text;
begin
  v_first := (storage.foldername(p_name))[1];
  if v_first is null or v_first !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    return false;
  end if;
  return private.is_institution_admin(v_first::uuid);
end $$;

revoke all on function private.can_manage_logo(text) from public, anon;
grant execute on function private.can_manage_logo(text) to authenticated;

create policy logos_public_read on storage.objects
  for select to public
  using (bucket_id = 'logos');

create policy logos_admin_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'logos' and private.can_manage_logo(name));

create policy logos_admin_update on storage.objects
  for update to authenticated
  using (bucket_id = 'logos' and private.can_manage_logo(name))
  with check (bucket_id = 'logos' and private.can_manage_logo(name));

create policy logos_admin_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'logos' and private.can_manage_logo(name));
