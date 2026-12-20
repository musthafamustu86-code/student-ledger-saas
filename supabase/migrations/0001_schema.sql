-- =============================================================================
--  Student Ledger SaaS - 0001 schema
--  Multi-tenant tables. Every tenant row carries an institution_id.
--  Money is stored as numeric(14,2) (exact, INR by default).
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

-- ---- Institutions -----------------------------------------------------------
create table public.institutions (
  id            uuid primary key default gen_random_uuid(),
  name          text not null check (char_length(btrim(name)) between 1 and 160),
  slug          text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  address       text not null default '' check (char_length(address) <= 500),
  phone         text not null default '' check (char_length(phone) <= 30),
  email         text not null default '' check (char_length(email) <= 160),
  inst_type     text not null default 'school' check (char_length(inst_type) <= 40),
  status        text not null default 'pending' check (status in ('pending', 'active', 'suspended')),
  created_at    timestamptz not null default now(),
  activated_at  timestamptz,
  suspended_at  timestamptz,
  created_by    uuid
);

create table public.institution_settings (
  institution_id     uuid primary key references public.institutions(id) on delete restrict,
  academic_year      text not null default '' check (char_length(academic_year) <= 40),
  classes            jsonb not null default '[]'::jsonb,
  currency           text not null default 'INR' check (currency ~ '^[A-Z]{3}$'),
  timezone           text not null default 'Asia/Kolkata',
  report_footer      text not null default '' check (char_length(report_footer) <= 300),
  whatsapp_template  text not null default '' check (char_length(whatsapp_template) <= 4000),
  id_prefix          text not null default 'SA' check (id_prefix ~ '^[A-Z0-9]{2,6}$'),
  logo_url           text not null default '' check (logo_url = '' or (logo_url ~ '^https://' and char_length(logo_url) <= 500)),
  updated_at         timestamptz not null default now()
);

-- ---- Users ------------------------------------------------------------------
create table public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  full_name   text not null default '' check (char_length(full_name) <= 120),
  email       text not null default '',
  created_at  timestamptz not null default now()
);

-- The ONLY source of "Super Admin". No client can write this table.
create table public.platform_admins (
  user_id     uuid primary key references public.profiles(id) on delete cascade,
  created_at  timestamptz not null default now()
);

create table public.institution_members (
  id            uuid primary key default gen_random_uuid(),
  institution_id uuid not null references public.institutions(id) on delete restrict,
  user_id       uuid not null references public.profiles(id) on delete cascade,
  role          text not null check (role in ('admin', 'staff')),
  permissions   jsonb not null default '{"register_students":false,"record_transactions":false,"export_reports":true}'::jsonb,
  status        text not null default 'active' check (status in ('active', 'disabled')),
  created_at    timestamptz not null default now(),
  created_by    uuid,
  unique (institution_id, user_id)
);
create index institution_members_user_idx on public.institution_members(user_id);

-- ---- Students ---------------------------------------------------------------
create table public.students (
  id                uuid primary key default gen_random_uuid(),
  institution_id    uuid not null references public.institutions(id) on delete restrict,
  code              text,
  name              text not null check (char_length(btrim(name)) between 1 and 120),
  name_lower        text not null,
  grade             text not null default '' check (char_length(grade) <= 40),
  parent_name       text not null default '' check (char_length(parent_name) <= 120),
  phone             text not null default '' check (char_length(phone) <= 20),
  notes             text not null default '' check (char_length(notes) <= 1000),
  pin               text not null default '' check (pin = '' or pin ~ '^[0-9]{4}$'),
  archived          boolean not null default false,
  balance           numeric(14,2) not null default 0 check (balance >= 0),
  total_deposits    numeric(14,2) not null default 0 check (total_deposits >= 0),
  total_withdrawals numeric(14,2) not null default 0 check (total_withdrawals >= 0),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  created_by        uuid,
  check (balance = total_deposits - total_withdrawals),
  check (code is null or code ~ '^[A-Z0-9]{2,6}-[0-9]{3,}$'),
  unique (institution_id, code),
  unique (id, institution_id)
);
create index students_institution_name_idx on public.students(institution_id, name_lower);
create index students_institution_grade_idx on public.students(institution_id, grade);
create index students_institution_archived_idx on public.students(institution_id, archived, name_lower);
create index students_institution_phone_idx on public.students(institution_id, phone);

-- ---- Transactions (append-only) --------------------------------------------
create table public.transactions (
  id                uuid primary key default gen_random_uuid(),
  institution_id    uuid not null references public.institutions(id) on delete restrict,
  student_id        uuid not null,
  type              text not null check (type in ('deposit', 'withdraw')),
  amount            numeric(14,2) not null check (amount > 0 and amount <= 10000000),
  balance_after     numeric(14,2) not null check (balance_after >= 0),
  note              text not null default '' check (char_length(note) <= 300),
  reason            text not null default '' check (char_length(reason) <= 300),
  tx_date           date not null,
  tx_time           time not null,
  created_at        timestamptz not null default now(),
  created_by        uuid,
  created_by_email  text not null default '',
  client_ref        uuid not null,
  reversal_of       uuid unique references public.transactions(id) on delete restrict,
  foreign key (student_id, institution_id) references public.students(id, institution_id) on delete restrict,
  check (type <> 'withdraw' or char_length(btrim(reason)) >= 3),
  unique (institution_id, client_ref)
);
create index transactions_institution_date_idx on public.transactions(institution_id, tx_date desc);
create index transactions_institution_created_idx on public.transactions(institution_id, created_at desc);
create index transactions_student_created_idx on public.transactions(institution_id, student_id, created_at desc);

-- ---- Dashboard totals per institution (updated only inside RPCs) ------------
create table public.institution_stats (
  institution_id     uuid primary key references public.institutions(id) on delete restrict,
  total_students     integer not null default 0 check (total_students >= 0),
  archived_students  integer not null default 0 check (archived_students >= 0),
  total_deposits     numeric(14,2) not null default 0,
  total_withdrawals  numeric(14,2) not null default 0,
  net_balance        numeric(14,2) not null default 0,
  tx_count           integer not null default 0,
  student_seq        integer not null default 0,
  deposits_by_day    jsonb not null default '{}'::jsonb,
  updated_at         timestamptz not null default now()
);

-- ---- Licences ---------------------------------------------------------------
create table public.licences (
  id             uuid primary key default gen_random_uuid(),
  institution_id uuid not null references public.institutions(id) on delete restrict,
  type           text not null check (type in ('trial', 'monthly', 'yearly', 'lifetime', 'custom')),
  starts_at      timestamptz not null default now(),
  expires_at     timestamptz,
  max_students   integer not null default 1000 check (max_students > 0),
  max_staff      integer not null default 50 check (max_staff > 0),
  notes          text not null default '' check (char_length(notes) <= 500),
  created_by     uuid,
  created_at     timestamptz not null default now(),
  check (type <> 'lifetime' or expires_at is null)
);
create index licences_institution_idx on public.licences(institution_id, created_at desc);

create table public.licence_payments (
  id             uuid primary key default gen_random_uuid(),
  institution_id uuid not null references public.institutions(id) on delete restrict,
  licence_id     uuid references public.licences(id) on delete restrict,
  amount         numeric(14,2) not null check (amount >= 0),
  paid_on        date not null default current_date,
  method         text not null default '' check (char_length(method) <= 60),
  reference      text not null default '' check (char_length(reference) <= 120),
  recorded_by    uuid,
  created_at     timestamptz not null default now()
);
create index licence_payments_institution_idx on public.licence_payments(institution_id, paid_on desc);

create table public.activation_tokens (
  id               uuid primary key default gen_random_uuid(),
  token_hash       text not null unique,
  licence_type     text not null check (licence_type in ('trial', 'monthly', 'yearly', 'lifetime', 'custom')),
  duration_days    integer check (duration_days is null or duration_days > 0),
  max_students     integer not null default 1000 check (max_students > 0),
  max_staff        integer not null default 50 check (max_staff > 0),
  token_expires_at timestamptz not null,
  used_at          timestamptz,
  used_institution_id uuid references public.institutions(id) on delete restrict,
  used_by          uuid,
  revoked_at       timestamptz,
  created_by       uuid,
  created_at       timestamptz not null default now()
);
create index activation_tokens_expiry_idx on public.activation_tokens(token_expires_at);

create table public.audit_logs (
  id             uuid primary key default gen_random_uuid(),
  institution_id uuid references public.institutions(id) on delete restrict,
  actor_id       uuid,
  actor_email    text not null default '',
  action         text not null,
  target_type    text not null default '',
  target_id      text not null default '',
  details        jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now()
);
create index audit_logs_institution_idx on public.audit_logs(institution_id, created_at desc);

-- ---- Private helpers (trusted membership checks) ----------------------------
create or replace function private.is_platform_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_admins pa where pa.user_id = auth.uid());
$$;

create or replace function private.is_member(p_institution uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.institution_members m
    where m.institution_id = p_institution and m.user_id = auth.uid() and m.status = 'active'
  );
$$;

create or replace function private.is_institution_admin(p_institution uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.institution_members m
    where m.institution_id = p_institution and m.user_id = auth.uid()
      and m.status = 'active' and m.role = 'admin'
  );
$$;

create or replace function private.has_permission(p_institution uuid, p_permission text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.institution_members m
    where m.institution_id = p_institution and m.user_id = auth.uid() and m.status = 'active'
      and (m.role = 'admin' or (m.role = 'staff' and (m.permissions ->> p_permission) = 'true'))
  );
$$;

create or replace function private.shares_institution(p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.institution_members a
    join public.institution_members b on a.institution_id = b.institution_id
    where a.user_id = auth.uid() and a.status = 'active'
      and b.user_id = p_user and b.status = 'active'
  );
$$;

create or replace function private.current_licence(p_institution uuid) returns public.licences
language sql stable security definer set search_path = '' as $$
  select l.* from public.licences l
  where l.institution_id = p_institution
  order by l.created_at desc
  limit 1;
$$;

create or replace function private.institution_access(p_institution uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v_status text;
  v_lic public.licences;
begin
  select i.status into v_status from public.institutions i where i.id = p_institution;
  if v_status is null then return 'none'; end if;
  if v_status = 'suspended' then return 'suspended'; end if;
  if v_status = 'pending' then return 'pending'; end if;
  select * into v_lic from private.current_licence(p_institution);
  if v_lic.id is null then return 'expired'; end if;
  if v_lic.starts_at > now() then return 'pending'; end if;
  if v_lic.expires_at is not null and v_lic.expires_at <= now() then return 'expired'; end if;
  return 'ok';
end $$;

create or replace function private.require_write(p_institution uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
declare
  v_access text := private.institution_access(p_institution);
begin
  if v_access = 'suspended' then
    raise exception 'This institution is suspended. Changes are blocked.' using errcode = 'P0001';
  elsif v_access = 'pending' then
    raise exception 'This institution is not active yet.' using errcode = 'P0001';
  elsif v_access = 'expired' then
    raise exception 'The licence has expired. The ledger is read-only until it is renewed.' using errcode = 'P0001';
  elsif v_access <> 'ok' then
    raise exception 'Institution not found.' using errcode = 'P0001';
  end if;
end $$;

revoke all on all functions in schema private from public;
grant execute on all functions in schema private to authenticated;

-- ---- Triggers ---------------------------------------------------------------
-- Create a profile row for every new Auth user.
create or replace function private.handle_auth_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, full_name, email)
  values (
    new.id,
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    coalesce(new.email, '')
  )
  on conflict (id) do update set email = excluded.email;
  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_auth_user();

create trigger on_auth_user_email_updated
  after update of email on auth.users
  for each row execute function private.handle_auth_user();

-- Ledger entries can never be changed or removed.
create or replace function private.block_transaction_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'Ledger entries are permanent and cannot be changed or deleted.' using errcode = 'P0001';
end $$;

create trigger transactions_immutable
  before update or delete on public.transactions
  for each row execute function private.block_transaction_change();
