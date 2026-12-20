-- Student Ledger SaaS - full install (runs 0001 to 0004 in order)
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
-- =============================================================================
--  Student Ledger SaaS - 0002 row level security
--  Reads only, scoped through trusted membership rows.
--  All writes go through SECURITY DEFINER functions (0003_rpc.sql).
--  platform_admins has RLS on and NO policy: nobody can read or write it
--  through the API. It is checked only inside private helpers.
-- =============================================================================

alter table public.institutions         enable row level security;
alter table public.institution_settings enable row level security;
alter table public.profiles             enable row level security;
alter table public.platform_admins      enable row level security;
alter table public.institution_members  enable row level security;
alter table public.students             enable row level security;
alter table public.transactions         enable row level security;
alter table public.institution_stats    enable row level security;
alter table public.licences             enable row level security;
alter table public.licence_payments     enable row level security;
alter table public.activation_tokens    enable row level security;
alter table public.audit_logs           enable row level security;

-- ---- Institutions -----------------------------------------------------------
create policy institutions_select on public.institutions
  for select to authenticated
  using (private.is_member(id) or private.is_platform_admin());

create policy institution_settings_select on public.institution_settings
  for select to authenticated
  using (private.is_member(institution_id) or private.is_platform_admin());

-- ---- Profiles ---------------------------------------------------------------
create policy profiles_select on public.profiles
  for select to authenticated
  using (id = auth.uid() or private.is_platform_admin() or private.shares_institution(id));

-- ---- Memberships ------------------------------------------------------------
create policy institution_members_select on public.institution_members
  for select to authenticated
  using (
    user_id = auth.uid()
    or private.is_institution_admin(institution_id)
    or private.is_platform_admin()
  );

-- ---- Students ---------------------------------------------------------------
create policy students_select on public.students
  for select to authenticated
  using (private.is_member(institution_id));

-- ---- Transactions (append-only; no write policies) --------------------------
create policy transactions_select on public.transactions
  for select to authenticated
  using (private.is_member(institution_id));

-- ---- Stats ------------------------------------------------------------------
create policy institution_stats_select on public.institution_stats
  for select to authenticated
  using (private.is_member(institution_id));

-- ---- Licences ---------------------------------------------------------------
create policy licences_select on public.licences
  for select to authenticated
  using (private.is_institution_admin(institution_id) or private.is_platform_admin());

create policy licence_payments_select on public.licence_payments
  for select to authenticated
  using (private.is_platform_admin());

-- ---- Activation tokens (super admin only) -----------------------------------
create policy activation_tokens_select on public.activation_tokens
  for select to authenticated
  using (private.is_platform_admin());

-- ---- Audit logs -------------------------------------------------------------
-- Institution admins read their own institution logs.
-- The Super Admin reads platform-level logs only (institution_id is null),
-- so routine access to school financial details stays limited.
create policy audit_logs_select on public.audit_logs
  for select to authenticated
  using (
    (institution_id is not null and private.is_institution_admin(institution_id))
    or (institution_id is null and private.is_platform_admin())
  );
-- =============================================================================
--  Student Ledger SaaS - 0003 server-side functions (RPC)
--  Every sensitive write goes through these functions. They run as the table
--  owner and check auth.uid() against trusted membership rows.
-- =============================================================================

create or replace function private.actor_email() returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select p.email from public.profiles p where p.id = auth.uid()), '');
$$;

create or replace function private.audit(
  p_institution uuid, p_action text, p_target_type text, p_target_id text, p_details jsonb default '{}'::jsonb
) returns void language sql security definer set search_path = '' as $$
  insert into public.audit_logs (institution_id, actor_id, actor_email, action, target_type, target_id, details)
  values (p_institution, auth.uid(), private.actor_email(), p_action, p_target_type, p_target_id, coalesce(p_details, '{}'::jsonb));
$$;

create or replace function private.resolve_days(p_type text, p_days integer) returns integer
language plpgsql immutable set search_path = '' as $$
begin
  if p_type = 'lifetime' then return null; end if;
  if p_type = 'monthly' then return 30; end if;
  if p_type = 'yearly' then return 365; end if;
  if p_type = 'trial' then return coalesce(p_days, 14); end if;
  if p_type = 'custom' then
    if p_days is null or p_days <= 0 then raise exception 'Custom validity needs a number of days.'; end if;
    return p_days;
  end if;
  raise exception 'Invalid licence type.';
end $$;

create or replace function private.make_slug(p_name text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_base text;
  v_slug text;
  v_n int := 0;
begin
  v_base := btrim(regexp_replace(lower(coalesce(p_name, '')), '[^a-z0-9]+', '-', 'g'), '-');
  if v_base = '' then v_base := 'institution'; end if;
  v_base := left(v_base, 40);
  v_slug := v_base;
  while exists (select 1 from public.institutions i where i.slug = v_slug) loop
    v_n := v_n + 1;
    v_slug := v_base || '-' || v_n::text;
  end loop;
  return v_slug;
end $$;

-- ---- Profile -----------------------------------------------------------------
create or replace function public.update_my_profile(p_full_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_name text := btrim(coalesce(p_full_name, ''));
  v_row public.profiles;
begin
  if auth.uid() is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  if v_name = '' or char_length(v_name) > 120 then raise exception 'Enter your name (up to 120 characters).'; end if;
  update public.profiles p set full_name = v_name where p.id = auth.uid() returning * into v_row;
  return jsonb_build_object('id', v_row.id, 'full_name', v_row.full_name, 'email', v_row.email);
end $$;

-- ---- Money -------------------------------------------------------------------
create or replace function public.record_transaction(
  p_student_id uuid,
  p_type text,
  p_amount numeric,
  p_note text default '',
  p_reason text default '',
  p_client_ref uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_stu public.students;
  v_inst uuid;
  v_settings public.institution_settings;
  v_existing public.transactions;
  v_note text := btrim(coalesce(p_note, ''));
  v_reason text := btrim(coalesce(p_reason, ''));
  v_new_balance numeric(14,2);
  v_new_dep numeric(14,2);
  v_new_wd numeric(14,2);
  v_tx public.transactions;
  v_day text;
  v_local timestamp;
begin
  if v_uid is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  if p_client_ref is null then raise exception 'Missing request reference.'; end if;
  if p_type not in ('deposit', 'withdraw') then raise exception 'Invalid transaction type.'; end if;
  if p_amount is null or p_amount <= 0 or p_amount > 10000000 or p_amount <> round(p_amount, 2) then
    raise exception 'Enter an amount from 1 to 1,00,00,000 (up to 2 decimals).';
  end if;
  if char_length(v_note) > 300 or char_length(v_reason) > 300 then
    raise exception 'Note or reason is too long.';
  end if;

  select * into v_stu from public.students s where s.id = p_student_id for update;
  if not found then raise exception 'This student no longer exists.'; end if;
  v_inst := v_stu.institution_id;

  if not private.has_permission(v_inst, 'record_transactions') then
    raise exception 'You do not have permission to record transactions.' using errcode = '42501';
  end if;

  -- Duplicate submit safety: the same request reference returns the saved entry.
  select * into v_existing from public.transactions t
    where t.institution_id = v_inst and t.client_ref = p_client_ref;
  if found then
    return jsonb_build_object('tx', to_jsonb(v_existing), 'duplicate', true);
  end if;

  perform private.require_write(v_inst);

  if v_stu.archived then
    raise exception 'Archived students cannot receive new entries. Restore the student first.';
  end if;
  if p_type = 'withdraw' and char_length(v_reason) < 3 then
    raise exception 'A withdrawal needs a reason (at least 3 characters).';
  end if;

  select * into v_settings from public.institution_settings st where st.institution_id = v_inst;

  if p_type = 'withdraw' and p_amount > v_stu.balance then
    raise exception 'Insufficient balance. Available: %', to_char(v_stu.balance, 'FM999999999990.00');
  end if;

  if p_type = 'deposit' then
    v_new_balance := v_stu.balance + p_amount;
    v_new_dep := v_stu.total_deposits + p_amount;
    v_new_wd := v_stu.total_withdrawals;
  else
    v_new_balance := v_stu.balance - p_amount;
    v_new_dep := v_stu.total_deposits;
    v_new_wd := v_stu.total_withdrawals + p_amount;
  end if;

  v_local := now() at time zone coalesce(v_settings.timezone, 'Asia/Kolkata');

  insert into public.transactions (
    institution_id, student_id, type, amount, balance_after, note, reason,
    tx_date, tx_time, created_by, created_by_email, client_ref
  ) values (
    v_inst, p_student_id, p_type, p_amount, v_new_balance, v_note, v_reason,
    v_local::date, v_local::time(0), v_uid, private.actor_email(), p_client_ref
  ) returning * into v_tx;

  update public.students s
    set balance = v_new_balance, total_deposits = v_new_dep, total_withdrawals = v_new_wd, updated_at = now()
    where s.id = p_student_id;

  v_day := 'd' || to_char(v_tx.tx_date, 'YYYYMMDD');
  insert into public.institution_stats as st (
    institution_id, total_deposits, total_withdrawals, net_balance, tx_count, deposits_by_day, updated_at
  ) values (
    v_inst,
    case when p_type = 'deposit' then p_amount else 0 end,
    case when p_type = 'withdraw' then p_amount else 0 end,
    case when p_type = 'deposit' then p_amount else -p_amount end,
    1,
    case when p_type = 'deposit' then jsonb_build_object(v_day, p_amount) else '{}'::jsonb end,
    now()
  )
  on conflict (institution_id) do update set
    total_deposits = st.total_deposits + excluded.total_deposits,
    total_withdrawals = st.total_withdrawals + excluded.total_withdrawals,
    net_balance = st.net_balance + excluded.net_balance,
    tx_count = st.tx_count + 1,
    deposits_by_day = case when p_type = 'deposit'
      then st.deposits_by_day || jsonb_build_object(v_day, coalesce((st.deposits_by_day ->> v_day)::numeric, 0) + p_amount)
      else st.deposits_by_day end,
    updated_at = now();

  perform private.audit(v_inst, 'transaction.create', 'transaction', v_tx.id::text,
    jsonb_build_object('type', p_type, 'amount', p_amount, 'student_id', p_student_id));

  return jsonb_build_object(
    'tx', to_jsonb(v_tx),
    'duplicate', false,
    'totals', jsonb_build_object('balance', v_new_balance, 'totalDeposits', v_new_dep, 'totalWithdrawals', v_new_wd)
  );
end $$;

create or replace function public.reverse_transaction(
  p_tx_id uuid,
  p_reason text,
  p_client_ref uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_orig public.transactions;
  v_stu public.students;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_type text;
  v_new_balance numeric(14,2);
  v_new_dep numeric(14,2);
  v_new_wd numeric(14,2);
  v_tx public.transactions;
  v_settings public.institution_settings;
  v_local timestamp;
begin
  if v_uid is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  if p_client_ref is null then raise exception 'Missing request reference.'; end if;
  if char_length(v_reason) < 3 then raise exception 'A reversal needs a reason (at least 3 characters).'; end if;

  select * into v_orig from public.transactions t where t.id = p_tx_id;
  if not found then raise exception 'This entry no longer exists.'; end if;

  if not private.has_permission(v_orig.institution_id, 'record_transactions') then
    raise exception 'You do not have permission to reverse transactions.' using errcode = '42501';
  end if;

  select * into v_stu from public.students s where s.id = v_orig.student_id for update;
  if not found then raise exception 'This student no longer exists.'; end if;

  if exists (select 1 from public.transactions r where r.client_ref = p_client_ref and r.institution_id = v_orig.institution_id) then
    select * into v_tx from public.transactions t where t.institution_id = v_orig.institution_id and t.client_ref = p_client_ref;
    return jsonb_build_object('tx', to_jsonb(v_tx), 'duplicate', true);
  end if;

  perform private.require_write(v_orig.institution_id);

  if exists (select 1 from public.transactions r where r.reversal_of = p_tx_id) then
    raise exception 'This entry has already been reversed.';
  end if;

  v_type := case when v_orig.type = 'deposit' then 'withdraw' else 'deposit' end;

  if v_type = 'withdraw' and v_orig.amount > v_stu.balance then
    raise exception 'Cannot reverse: the balance is too low. Available: %', to_char(v_stu.balance, 'FM999999999990.00');
  end if;

  if v_type = 'deposit' then
    v_new_balance := v_stu.balance + v_orig.amount;
    v_new_dep := v_stu.total_deposits + v_orig.amount;
    v_new_wd := v_stu.total_withdrawals;
  else
    v_new_balance := v_stu.balance - v_orig.amount;
    v_new_dep := v_stu.total_deposits;
    v_new_wd := v_stu.total_withdrawals + v_orig.amount;
  end if;

  select * into v_settings from public.institution_settings st where st.institution_id = v_orig.institution_id;
  v_local := now() at time zone coalesce(v_settings.timezone, 'Asia/Kolkata');

  insert into public.transactions (
    institution_id, student_id, type, amount, balance_after, note, reason,
    tx_date, tx_time, created_by, created_by_email, client_ref, reversal_of
  ) values (
    v_orig.institution_id, v_orig.student_id, v_type, v_orig.amount, v_new_balance,
    'Reversal of entry ' || to_char(v_orig.tx_date, 'DD Mon YYYY') || ' (' || v_orig.type || ')',
    v_reason, v_local::date, v_local::time(0), v_uid, private.actor_email(), p_client_ref, p_tx_id
  ) returning * into v_tx;

  update public.students s
    set balance = v_new_balance, total_deposits = v_new_dep, total_withdrawals = v_new_wd, updated_at = now()
    where s.id = v_stu.id;

  insert into public.institution_stats as st (institution_id, total_deposits, total_withdrawals, net_balance, tx_count, updated_at)
  values (v_orig.institution_id,
    case when v_type = 'deposit' then v_orig.amount else 0 end,
    case when v_type = 'withdraw' then v_orig.amount else 0 end,
    case when v_type = 'deposit' then v_orig.amount else -v_orig.amount end,
    1, now())
  on conflict (institution_id) do update set
    total_deposits = st.total_deposits + excluded.total_deposits,
    total_withdrawals = st.total_withdrawals + excluded.total_withdrawals,
    net_balance = st.net_balance + excluded.net_balance,
    tx_count = st.tx_count + 1,
    updated_at = now();

  perform private.audit(v_orig.institution_id, 'transaction.reverse', 'transaction', v_tx.id::text,
    jsonb_build_object('original_id', p_tx_id, 'amount', v_orig.amount));

  return jsonb_build_object('tx', to_jsonb(v_tx), 'duplicate', false,
    'totals', jsonb_build_object('balance', v_new_balance, 'totalDeposits', v_new_dep, 'totalWithdrawals', v_new_wd));
end $$;

-- ---- Students ----------------------------------------------------------------
create or replace function public.create_student(p_institution uuid, p_fields jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_name text := btrim(coalesce(p_fields ->> 'name', ''));
  v_grade text := btrim(coalesce(p_fields ->> 'grade', ''));
  v_parent text := btrim(coalesce(p_fields ->> 'parent_name', ''));
  v_phone text := btrim(coalesce(p_fields ->> 'phone', ''));
  v_notes text := btrim(coalesce(p_fields ->> 'notes', ''));
  v_settings public.institution_settings;
  v_lic public.licences;
  v_stats public.institution_stats;
  v_code text;
  v_stu public.students;
begin
  if v_uid is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  if not private.has_permission(p_institution, 'register_students') then
    raise exception 'You do not have permission to register students.' using errcode = '42501';
  end if;
  if v_name = '' or char_length(v_name) > 120 then raise exception 'Student name is required (up to 120 characters).'; end if;
  if char_length(v_grade) > 40 then raise exception 'Class name is too long.'; end if;
  if char_length(v_parent) > 120 then raise exception 'Parent name is too long.'; end if;
  if v_phone !~ '^\+[0-9]{8,15}$' then raise exception 'Enter a valid parent WhatsApp number with country code.'; end if;
  if char_length(v_notes) > 1000 then raise exception 'Notes are too long.'; end if;

  perform private.require_write(p_institution);

  select * into v_lic from private.current_licence(p_institution);
  if v_lic.id is null then raise exception 'No licence found for this institution.'; end if;
  select * into v_settings from public.institution_settings st where st.institution_id = p_institution;

  insert into public.institution_stats (institution_id) values (p_institution)
    on conflict (institution_id) do nothing;
  select * into v_stats from public.institution_stats st where st.institution_id = p_institution for update;

  if (v_stats.total_students + v_stats.archived_students) >= v_lic.max_students then
    raise exception 'Student limit reached (%) for this licence.', v_lic.max_students;
  end if;

  v_code := v_settings.id_prefix || '-' || lpad((v_stats.student_seq + 1)::text, 3, '0');
  insert into public.students (institution_id, code, name, name_lower, grade, parent_name, phone, notes, created_by)
  values (p_institution, v_code, v_name, lower(v_name), v_grade, v_parent, v_phone, v_notes, v_uid)
  returning * into v_stu;

  update public.institution_stats st
    set total_students = st.total_students + 1, student_seq = st.student_seq + 1, updated_at = now()
    where st.institution_id = p_institution;

  perform private.audit(p_institution, 'student.create', 'student', v_stu.id::text,
    jsonb_build_object('code', v_code));
  return to_jsonb(v_stu);
end $$;

create or replace function public.update_student(p_student_id uuid, p_fields jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_stu public.students;
  v_name text;
  v_grade text;
  v_parent text;
  v_phone text;
  v_notes text;
begin
  if v_uid is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  select * into v_stu from public.students s where s.id = p_student_id for update;
  if not found then raise exception 'This student no longer exists.'; end if;
  if not private.has_permission(v_stu.institution_id, 'register_students') then
    raise exception 'You do not have permission to edit students.' using errcode = '42501';
  end if;
  perform private.require_write(v_stu.institution_id);

  v_name := btrim(coalesce(p_fields ->> 'name', v_stu.name));
  v_grade := btrim(coalesce(p_fields ->> 'grade', v_stu.grade));
  v_parent := btrim(coalesce(p_fields ->> 'parent_name', v_stu.parent_name));
  v_phone := btrim(coalesce(p_fields ->> 'phone', v_stu.phone));
  v_notes := btrim(coalesce(p_fields ->> 'notes', v_stu.notes));

  if v_name = '' or char_length(v_name) > 120 then raise exception 'Student name is required (up to 120 characters).'; end if;
  if char_length(v_grade) > 40 then raise exception 'Class name is too long.'; end if;
  if char_length(v_parent) > 120 then raise exception 'Parent name is too long.'; end if;
  if v_phone !~ '^\+[0-9]{8,15}$' then raise exception 'Enter a valid parent WhatsApp number with country code.'; end if;
  if char_length(v_notes) > 1000 then raise exception 'Notes are too long.'; end if;

  update public.students s set
    name = v_name, name_lower = lower(v_name), grade = v_grade, parent_name = v_parent,
    phone = v_phone, notes = v_notes, updated_at = now()
    where s.id = p_student_id returning * into v_stu;

  perform private.audit(v_stu.institution_id, 'student.update', 'student', v_stu.id::text);
  return to_jsonb(v_stu);
end $$;

create or replace function public.set_student_archived(p_student_id uuid, p_archived boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_stu public.students;
begin
  if v_uid is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  select * into v_stu from public.students s where s.id = p_student_id for update;
  if not found then raise exception 'This student no longer exists.'; end if;
  if not private.has_permission(v_stu.institution_id, 'register_students') then
    raise exception 'You do not have permission to archive students.' using errcode = '42501';
  end if;
  perform private.require_write(v_stu.institution_id);

  if v_stu.archived = p_archived then return to_jsonb(v_stu); end if;

  update public.students s set archived = p_archived, updated_at = now() where s.id = p_student_id returning * into v_stu;
  update public.institution_stats st set
    total_students = st.total_students + case when p_archived then -1 else 1 end,
    archived_students = st.archived_students + case when p_archived then 1 else -1 end,
    updated_at = now()
    where st.institution_id = v_stu.institution_id;

  perform private.audit(v_stu.institution_id, case when p_archived then 'student.archive' else 'student.restore' end,
    'student', v_stu.id::text);
  return to_jsonb(v_stu);
end $$;

create or replace function public.set_student_pin(p_student_id uuid, p_pin text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_stu public.students;
  v_pin text := coalesce(p_pin, '');
begin
  if v_uid is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  select * into v_stu from public.students s where s.id = p_student_id for update;
  if not found then raise exception 'This student no longer exists.'; end if;
  if not private.has_permission(v_stu.institution_id, 'register_students') then
    raise exception 'You do not have permission to change PINs.' using errcode = '42501';
  end if;
  perform private.require_write(v_stu.institution_id);
  if v_pin <> '' and v_pin !~ '^[0-9]{4}$' then raise exception 'The PIN must be exactly 4 digits.'; end if;

  update public.students s set pin = v_pin, updated_at = now() where s.id = p_student_id returning * into v_stu;
  perform private.audit(v_stu.institution_id, 'student.pin', 'student', v_stu.id::text);
  return to_jsonb(v_stu);
end $$;

create or replace function public.import_students(p_institution uuid, p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_settings public.institution_settings;
  v_lic public.licences;
  v_stats public.institution_stats;
  v_row jsonb;
  v_i int := 0;
  v_name text;
  v_grade text;
  v_parent text;
  v_phone text;
  v_notes text;
  v_code text;
  v_out jsonb := '[]'::jsonb;
  v_stu public.students;
  v_total int;
begin
  if v_uid is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  if not private.has_permission(p_institution, 'register_students') then
    raise exception 'You do not have permission to register students.' using errcode = '42501';
  end if;
  perform private.require_write(p_institution);
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then raise exception 'No rows to import.'; end if;
  v_total := jsonb_array_length(p_rows);
  if v_total = 0 then return '[]'::jsonb; end if;
  if v_total > 1000 then raise exception 'Import at most 1000 students at a time.'; end if;

  select * into v_lic from private.current_licence(p_institution);
  select * into v_settings from public.institution_settings st where st.institution_id = p_institution;
  insert into public.institution_stats (institution_id) values (p_institution)
    on conflict (institution_id) do nothing;
  select * into v_stats from public.institution_stats st where st.institution_id = p_institution for update;

  if (v_stats.total_students + v_stats.archived_students + v_total) > v_lic.max_students then
    raise exception 'Student limit reached (%): this import adds %, but only % place(s) are left.',
      v_lic.max_students, v_total, greatest(v_lic.max_students - v_stats.total_students - v_stats.archived_students, 0);
  end if;

  for v_row in select value from jsonb_array_elements(p_rows) loop
    v_i := v_i + 1;
    v_name := btrim(coalesce(v_row ->> 'name', ''));
    v_grade := btrim(coalesce(v_row ->> 'grade', ''));
    v_parent := btrim(coalesce(v_row ->> 'parent_name', ''));
    v_phone := btrim(coalesce(v_row ->> 'phone', ''));
    v_notes := btrim(coalesce(v_row ->> 'notes', ''));
    if v_name = '' or char_length(v_name) > 120 then raise exception 'Row %: student name is required.', v_i; end if;
    if char_length(v_grade) > 40 then raise exception 'Row %: class name is too long.', v_i; end if;
    if char_length(v_parent) > 120 then raise exception 'Row %: parent name is too long.', v_i; end if;
    if v_phone !~ '^\+[0-9]{8,15}$' then raise exception 'Row %: invalid parent WhatsApp number.', v_i; end if;
    if char_length(v_notes) > 1000 then raise exception 'Row %: notes are too long.', v_i; end if;

    v_code := v_settings.id_prefix || '-' || lpad((v_stats.student_seq + v_i)::text, 3, '0');
    insert into public.students (institution_id, code, name, name_lower, grade, parent_name, phone, notes, created_by)
    values (p_institution, v_code, v_name, lower(v_name), v_grade, v_parent, v_phone, v_notes, v_uid)
    returning * into v_stu;
    v_out := v_out || jsonb_build_array(to_jsonb(v_stu));
  end loop;

  update public.institution_stats st set
    total_students = st.total_students + v_total,
    student_seq = st.student_seq + v_total,
    updated_at = now()
    where st.institution_id = p_institution;

  perform private.audit(p_institution, 'student.import', 'institution', p_institution::text,
    jsonb_build_object('count', v_total));
  return v_out;
end $$;

create or replace function public.assign_missing_codes(p_institution uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_settings public.institution_settings;
  v_stats public.institution_stats;
  v_row record;
  v_i int := 0;
  v_count int := 0;
begin
  if v_uid is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  if not private.has_permission(p_institution, 'register_students') then
    raise exception 'You do not have permission to change student IDs.' using errcode = '42501';
  end if;
  perform private.require_write(p_institution);

  select * into v_settings from public.institution_settings st where st.institution_id = p_institution;
  select * into v_stats from public.institution_stats st where st.institution_id = p_institution for update;

  for v_row in
    select s.id from public.students s
    where s.institution_id = p_institution and s.code is null
    order by s.name_lower
  loop
    v_i := v_i + 1;
    update public.students s
      set code = v_settings.id_prefix || '-' || lpad((v_stats.student_seq + v_i)::text, 3, '0'), updated_at = now()
      where s.id = v_row.id;
    v_count := v_count + 1;
  end loop;

  if v_count > 0 then
    update public.institution_stats st set student_seq = st.student_seq + v_count, updated_at = now()
      where st.institution_id = p_institution;
    perform private.audit(p_institution, 'student.assign_codes', 'institution', p_institution::text,
      jsonb_build_object('count', v_count));
  end if;
  return jsonb_build_object('count', v_count);
end $$;

-- ---- Institution settings ----------------------------------------------------
create or replace function public.update_institution_profile(p_institution uuid, p_fields jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_row public.institutions;
  v_name text;
  v_address text;
  v_phone text;
  v_email text;
  v_type text;
begin
  if auth.uid() is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  if not private.is_institution_admin(p_institution) then
    raise exception 'Only an institution admin can change these settings.' using errcode = '42501';
  end if;
  perform private.require_write(p_institution);

  select * into v_row from public.institutions i where i.id = p_institution for update;
  if not found then raise exception 'Institution not found.'; end if;

  v_name := btrim(coalesce(p_fields ->> 'name', v_row.name));
  v_address := btrim(coalesce(p_fields ->> 'address', v_row.address));
  v_phone := btrim(coalesce(p_fields ->> 'phone', v_row.phone));
  v_email := btrim(coalesce(p_fields ->> 'email', v_row.email));
  v_type := btrim(coalesce(p_fields ->> 'inst_type', v_row.inst_type));

  if v_name = '' or char_length(v_name) > 160 then raise exception 'Institution name is required (up to 160 characters).'; end if;
  if char_length(v_address) > 500 then raise exception 'Address is too long.'; end if;
  if char_length(v_phone) > 30 then raise exception 'Phone number is too long.'; end if;
  if v_email <> '' and v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter a valid email address.'; end if;
  if char_length(v_email) > 160 then raise exception 'Email is too long.'; end if;
  if char_length(v_type) > 40 then raise exception 'Institution type is too long.'; end if;

  update public.institutions i set name = v_name, address = v_address, phone = v_phone, email = v_email, inst_type = v_type
    where i.id = p_institution returning * into v_row;
  perform private.audit(p_institution, 'institution.profile_update', 'institution', p_institution::text);
  return to_jsonb(v_row);
end $$;

create or replace function public.update_institution_settings(p_institution uuid, p_fields jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_row public.institution_settings;
  v_year text;
  v_classes jsonb;
  v_currency text;
  v_tz text;
  v_footer text;
  v_wa text;
  v_prefix text;
begin
  if auth.uid() is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  if not private.is_institution_admin(p_institution) then
    raise exception 'Only an institution admin can change these settings.' using errcode = '42501';
  end if;
  perform private.require_write(p_institution);

  select * into v_row from public.institution_settings st where st.institution_id = p_institution for update;
  if not found then raise exception 'Settings not found.'; end if;

  v_year := btrim(coalesce(p_fields ->> 'academic_year', v_row.academic_year));
  v_classes := coalesce(p_fields -> 'classes', v_row.classes);
  v_currency := btrim(coalesce(p_fields ->> 'currency', v_row.currency));
  v_tz := btrim(coalesce(p_fields ->> 'timezone', v_row.timezone));
  v_footer := coalesce(p_fields ->> 'report_footer', v_row.report_footer);
  v_wa := coalesce(p_fields ->> 'whatsapp_template', v_row.whatsapp_template);
  v_prefix := upper(btrim(coalesce(p_fields ->> 'id_prefix', v_row.id_prefix)));

  if char_length(v_year) > 40 then raise exception 'Academic year is too long.'; end if;
  if jsonb_typeof(v_classes) <> 'array' or jsonb_array_length(v_classes) > 100 then raise exception 'Classes must be a list (up to 100).'; end if;
  if exists (select 1 from jsonb_array_elements_text(v_classes) c where char_length(c) > 40) then raise exception 'A class name is too long.'; end if;
  if v_currency !~ '^[A-Z]{3}$' then raise exception 'Currency must be a 3-letter code (for example INR).'; end if;
  if not exists (select 1 from pg_timezone_names tz where tz.name = v_tz) then raise exception 'Unknown time zone.'; end if;
  if char_length(v_footer) > 300 then raise exception 'Report footer is too long.'; end if;
  if char_length(v_wa) > 4000 then raise exception 'WhatsApp template is too long.'; end if;
  if v_prefix !~ '^[A-Z0-9]{2,6}$' then raise exception 'Student ID prefix must be 2 to 6 letters or digits.'; end if;

  update public.institution_settings st set
    academic_year = v_year, classes = v_classes, currency = v_currency, timezone = v_tz,
    report_footer = v_footer, whatsapp_template = v_wa, id_prefix = v_prefix, updated_at = now()
    where st.institution_id = p_institution returning * into v_row;

  perform private.audit(p_institution, 'institution.settings_update', 'institution', p_institution::text);
  return to_jsonb(v_row);
end $$;

create or replace function public.set_institution_logo(p_institution uuid, p_url text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_row public.institution_settings;
  v_url text := btrim(coalesce(p_url, ''));
begin
  if auth.uid() is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  if not private.is_institution_admin(p_institution) then
    raise exception 'Only an institution admin can change the logo.' using errcode = '42501';
  end if;
  perform private.require_write(p_institution);
  if v_url <> '' and (v_url !~ '^https://' or char_length(v_url) > 500) then raise exception 'Invalid logo address.'; end if;

  update public.institution_settings st set logo_url = v_url, updated_at = now()
    where st.institution_id = p_institution returning * into v_row;
  perform private.audit(p_institution, 'institution.logo_update', 'institution', p_institution::text);
  return jsonb_build_object('logo_url', v_row.logo_url);
end $$;

-- ---- Staff -------------------------------------------------------------------
create or replace function public.add_staff(
  p_institution uuid, p_email text, p_role text default 'staff', p_permissions jsonb default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_profile public.profiles;
  v_lic public.licences;
  v_count int;
  v_perms jsonb;
  v_member public.institution_members;
begin
  if v_uid is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  if not private.is_institution_admin(p_institution) then
    raise exception 'Only an institution admin can manage staff.' using errcode = '42501';
  end if;
  perform private.require_write(p_institution);
  if p_role <> 'staff' then raise exception 'Use staff role here.'; end if;
  if v_email = '' then raise exception 'Enter the staff email address.'; end if;

  select * into v_profile from public.profiles p where lower(p.email) = v_email limit 1;
  if not found then raise exception 'No login exists for that email yet.'; end if;

  select * into v_lic from private.current_licence(p_institution);
  select count(*) into v_count from public.institution_members m
    where m.institution_id = p_institution and m.status = 'active' and m.role = 'staff';
  if v_count >= v_lic.max_staff then
    raise exception 'Staff limit reached (%) for this licence.', v_lic.max_staff;
  end if;

  v_perms := jsonb_build_object(
    'register_students', coalesce((p_permissions ->> 'register_students') = 'true', false),
    'record_transactions', coalesce((p_permissions ->> 'record_transactions') = 'true', false),
    'export_reports', coalesce((p_permissions ->> 'export_reports') = 'true', true)
  );

  insert into public.institution_members (institution_id, user_id, role, permissions, status, created_by)
  values (p_institution, v_profile.id, 'staff', v_perms, 'active', v_uid)
  on conflict (institution_id, user_id) do update set role = 'staff', permissions = excluded.permissions, status = 'active'
  returning * into v_member;

  perform private.audit(p_institution, 'staff.add', 'member', v_member.id::text, jsonb_build_object('email', v_email));
  return to_jsonb(v_member);
end $$;

create or replace function public.set_member_status(p_member_id uuid, p_status text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_member public.institution_members;
begin
  if auth.uid() is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  select * into v_member from public.institution_members m where m.id = p_member_id for update;
  if not found then raise exception 'Member not found.'; end if;
  if not private.is_institution_admin(v_member.institution_id) then
    raise exception 'Only an institution admin can manage staff.' using errcode = '42501';
  end if;
  if v_member.user_id = auth.uid() then raise exception 'You cannot change your own access.'; end if;
  if v_member.role <> 'staff' then raise exception 'Admins cannot be changed here.'; end if;
  if p_status not in ('active', 'disabled') then raise exception 'Invalid status.'; end if;
  perform private.require_write(v_member.institution_id);

  update public.institution_members m set status = p_status where m.id = p_member_id returning * into v_member;
  perform private.audit(v_member.institution_id, 'staff.status', 'member', v_member.id::text,
    jsonb_build_object('status', p_status));
  return to_jsonb(v_member);
end $$;

create or replace function public.set_member_permissions(p_member_id uuid, p_permissions jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_member public.institution_members;
  v_perms jsonb;
begin
  if auth.uid() is null then raise exception 'Not signed in.' using errcode = '28000'; end if;
  select * into v_member from public.institution_members m where m.id = p_member_id for update;
  if not found then raise exception 'Member not found.'; end if;
  if not private.is_institution_admin(v_member.institution_id) then
    raise exception 'Only an institution admin can manage staff.' using errcode = '42501';
  end if;
  if v_member.role <> 'staff' then raise exception 'Admins always have full access.'; end if;
  perform private.require_write(v_member.institution_id);

  v_perms := jsonb_build_object(
    'register_students', coalesce((p_permissions ->> 'register_students') = 'true', false),
    'record_transactions', coalesce((p_permissions ->> 'record_transactions') = 'true', false),
    'export_reports', coalesce((p_permissions ->> 'export_reports') = 'true', true)
  );
  update public.institution_members m set permissions = v_perms where m.id = p_member_id returning * into v_member;
  perform private.audit(v_member.institution_id, 'staff.permissions', 'member', v_member.id::text);
  return to_jsonb(v_member);
end $$;

-- ---- Activation + onboarding ------------------------------------------------
create or replace function public.validate_activation_token(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_hash text;
  v_tok public.activation_tokens;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then return jsonb_build_object('valid', false, 'reason', 'invalid'); end if;
  v_hash := encode(extensions.digest(p_token, 'sha256'), 'hex');
  select * into v_tok from public.activation_tokens t where t.token_hash = v_hash;
  if not found then return jsonb_build_object('valid', false, 'reason', 'invalid'); end if;
  if v_tok.revoked_at is not null then return jsonb_build_object('valid', false, 'reason', 'revoked'); end if;
  if v_tok.used_at is not null then return jsonb_build_object('valid', false, 'reason', 'used'); end if;
  if v_tok.token_expires_at <= now() then return jsonb_build_object('valid', false, 'reason', 'expired'); end if;
  return jsonb_build_object(
    'valid', true, 'licence_type', v_tok.licence_type, 'duration_days', v_tok.duration_days,
    'max_students', v_tok.max_students, 'max_staff', v_tok.max_staff
  );
end $$;

create or replace function public.complete_onboarding(
  p_token text, p_institution jsonb, p_admin jsonb, p_settings jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_hash text;
  v_tok public.activation_tokens;
  v_profile public.profiles;
  v_name text;
  v_address text;
  v_phone text;
  v_email text;
  v_type text;
  v_full_name text;
  v_year text;
  v_classes jsonb;
  v_currency text;
  v_tz text;
  v_footer text;
  v_wa text;
  v_prefix text;
  v_slug text;
  v_inst public.institutions;
  v_expires timestamptz;
begin
  if v_uid is null then raise exception 'Not signed in. Create the admin account first.' using errcode = '28000'; end if;
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then raise exception 'This activation link is not valid.'; end if;
  v_hash := encode(extensions.digest(p_token, 'sha256'), 'hex');

  select * into v_tok from public.activation_tokens t where t.token_hash = v_hash for update;
  if not found then raise exception 'This activation link is not valid.'; end if;
  if v_tok.revoked_at is not null then raise exception 'This activation link has been cancelled.'; end if;
  if v_tok.token_expires_at <= now() then raise exception 'This activation link has expired.'; end if;
  if v_tok.used_at is not null then
    if v_tok.used_by = v_uid then
      return jsonb_build_object('institution_id', v_tok.used_institution_id, 'replayed', true);
    end if;
    raise exception 'This activation link has already been used.';
  end if;

  select * into v_profile from public.profiles p where p.id = v_uid;
  if not found then raise exception 'Profile missing. Sign out and sign in again.'; end if;

  v_name := btrim(coalesce(p_institution ->> 'name', ''));
  v_address := btrim(coalesce(p_institution ->> 'address', ''));
  v_phone := btrim(coalesce(p_institution ->> 'phone', ''));
  v_email := btrim(coalesce(p_institution ->> 'email', ''));
  v_type := btrim(coalesce(p_institution ->> 'inst_type', 'school'));
  v_full_name := btrim(coalesce(p_admin ->> 'full_name', v_profile.full_name));

  v_year := btrim(coalesce(p_settings ->> 'academic_year', ''));
  v_classes := coalesce(p_settings -> 'classes', '[]'::jsonb);
  v_currency := upper(btrim(coalesce(p_settings ->> 'currency', 'INR')));
  v_tz := btrim(coalesce(p_settings ->> 'timezone', 'Asia/Kolkata'));
  v_footer := coalesce(p_settings ->> 'report_footer', '');
  v_wa := coalesce(p_settings ->> 'whatsapp_template', '');
  v_prefix := upper(btrim(coalesce(p_settings ->> 'id_prefix', 'SA')));

  if v_name = '' or char_length(v_name) > 160 then raise exception 'Institution name is required (up to 160 characters).'; end if;
  if char_length(v_address) > 500 then raise exception 'Address is too long.'; end if;
  if char_length(v_phone) > 30 then raise exception 'Phone number is too long.'; end if;
  if v_email <> '' and (v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or char_length(v_email) > 160) then raise exception 'Enter a valid institution email address.'; end if;
  if char_length(v_type) > 40 then raise exception 'Institution type is too long.'; end if;
  if v_full_name = '' or char_length(v_full_name) > 120 then raise exception 'Administrator name is required.'; end if;
  if char_length(v_year) > 40 then raise exception 'Academic year is too long.'; end if;
  if jsonb_typeof(v_classes) <> 'array' or jsonb_array_length(v_classes) > 100 then raise exception 'Classes must be a list (up to 100).'; end if;
  if exists (select 1 from jsonb_array_elements_text(v_classes) c where char_length(c) > 40) then raise exception 'A class name is too long.'; end if;
  if v_currency !~ '^[A-Z]{3}$' then raise exception 'Currency must be a 3-letter code.'; end if;
  if not exists (select 1 from pg_timezone_names tz where tz.name = v_tz) then raise exception 'Unknown time zone.'; end if;
  if char_length(v_footer) > 300 then raise exception 'Report footer is too long.'; end if;
  if char_length(v_wa) > 4000 then raise exception 'WhatsApp template is too long.'; end if;
  if v_prefix !~ '^[A-Z0-9]{2,6}$' then raise exception 'Student ID prefix must be 2 to 6 letters or digits.'; end if;

  v_slug := private.make_slug(v_name);

  insert into public.institutions (name, slug, address, phone, email, inst_type, status, activated_at, created_by)
  values (v_name, v_slug, v_address, v_phone, v_email, v_type, 'active', now(), v_uid)
  returning * into v_inst;

  insert into public.institution_settings (
    institution_id, academic_year, classes, currency, timezone, report_footer, whatsapp_template, id_prefix
  ) values (v_inst.id, v_year, v_classes, v_currency, v_tz, v_footer, v_wa, v_prefix);

  insert into public.institution_stats (institution_id) values (v_inst.id);

  v_expires := case when v_tok.licence_type = 'lifetime' then null
                    else now() + make_interval(days => coalesce(v_tok.duration_days, 14)) end;
  insert into public.licences (institution_id, type, starts_at, expires_at, max_students, max_staff, created_by)
  values (v_inst.id, v_tok.licence_type, now(), v_expires, v_tok.max_students, v_tok.max_staff, v_uid);

  insert into public.institution_members (institution_id, user_id, role, status, created_by)
  values (v_inst.id, v_uid, 'admin', 'active', v_uid);

  update public.profiles p set full_name = v_full_name where p.id = v_uid;

  update public.activation_tokens t
    set used_at = now(), used_institution_id = v_inst.id, used_by = v_uid
    where t.id = v_tok.id;

  perform private.audit(v_inst.id, 'institution.onboard', 'institution', v_inst.id::text,
    jsonb_build_object('licence_type', v_tok.licence_type));
  perform private.audit(null, 'token.use', 'institution', v_inst.id::text,
    jsonb_build_object('token_id', v_tok.id));

  return jsonb_build_object('institution_id', v_inst.id, 'slug', v_inst.slug, 'replayed', false);
end $$;

-- ---- Super Admin -------------------------------------------------------------
create or replace function public.superadmin_create_token(
  p_licence_type text,
  p_duration_days integer default null,
  p_max_students integer default 1000,
  p_max_staff integer default 50,
  p_expires_hours integer default 72
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_token text;
  v_days integer;
  v_row public.activation_tokens;
begin
  if not private.is_platform_admin() then raise exception 'Only the platform owner can do this.' using errcode = '42501'; end if;
  if p_max_students is null or p_max_students <= 0 then raise exception 'Student limit must be positive.'; end if;
  if p_max_staff is null or p_max_staff <= 0 then raise exception 'Staff limit must be positive.'; end if;
  if p_expires_hours is null or p_expires_hours < 1 or p_expires_hours > 2160 then raise exception 'Link validity must be 1 to 2160 hours.'; end if;

  v_days := private.resolve_days(p_licence_type, p_duration_days);
  v_token := encode(extensions.gen_random_bytes(32), 'hex');

  insert into public.activation_tokens (
    token_hash, licence_type, duration_days, max_students, max_staff, token_expires_at, created_by
  ) values (
    encode(extensions.digest(v_token, 'sha256'), 'hex'), p_licence_type, v_days,
    p_max_students, p_max_staff, now() + make_interval(hours => p_expires_hours), v_uid
  ) returning * into v_row;

  perform private.audit(null, 'token.create', 'token', v_row.id::text,
    jsonb_build_object('licence_type', p_licence_type, 'duration_days', v_days, 'max_students', p_max_students));
  return jsonb_build_object('id', v_row.id, 'token', v_token, 'expires_at', v_row.token_expires_at);
end $$;

create or replace function public.superadmin_revoke_token(p_token_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_row public.activation_tokens;
begin
  if not private.is_platform_admin() then raise exception 'Only the platform owner can do this.' using errcode = '42501'; end if;
  update public.activation_tokens t set revoked_at = now()
    where t.id = p_token_id and t.used_at is null and t.revoked_at is null
    returning * into v_row;
  if not found then raise exception 'Token not found or already used.'; end if;
  perform private.audit(null, 'token.revoke', 'token', v_row.id::text);
  return jsonb_build_object('id', v_row.id, 'revoked_at', v_row.revoked_at);
end $$;

create or replace function public.superadmin_list_tokens() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', t.id, 'licence_type', t.licence_type, 'duration_days', t.duration_days,
    'max_students', t.max_students, 'max_staff', t.max_staff,
    'token_expires_at', t.token_expires_at, 'used_at', t.used_at,
    'used_institution_id', t.used_institution_id, 'used_institution_name', i.name,
    'revoked_at', t.revoked_at, 'created_at', t.created_at
  ) order by t.created_at desc), '[]'::jsonb)
  from public.activation_tokens t
  left join public.institutions i on i.id = t.used_institution_id
  where private.is_platform_admin();
$$;

create or replace function public.superadmin_list_institutions() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', x.id, 'name', x.name, 'slug', x.slug, 'address', x.address, 'phone', x.phone,
    'email', x.email, 'inst_type', x.inst_type, 'status', x.status,
    'created_at', x.created_at, 'activated_at', x.activated_at, 'suspended_at', x.suspended_at,
    'admin_name', x.admin_name, 'admin_email', x.admin_email,
    'licence_type', x.licence_type, 'licence_expires_at', x.licence_expires_at,
    'licence_max_students', x.licence_max_students, 'licence_max_staff', x.licence_max_staff,
    'licence_status', case
      when x.licence_type is null then 'none'
      when x.licence_type = 'lifetime' then 'lifetime'
      when x.licence_expires_at is not null and x.licence_expires_at <= now() then 'expired'
      else 'active' end,
    'student_count', coalesce(x.total_students, 0) + coalesce(x.archived_students, 0),
    'staff_count', x.staff_count
  ) order by x.created_at desc), '[]'::jsonb)
  from (
    select i.id, i.name, i.slug, i.address, i.phone, i.email, i.inst_type, i.status,
      i.created_at, i.activated_at, i.suspended_at,
      a.full_name as admin_name, a.email as admin_email,
      l.type as licence_type, l.expires_at as licence_expires_at,
      l.max_students as licence_max_students, l.max_staff as licence_max_staff,
      s.total_students, s.archived_students,
      (select count(*) from public.institution_members m
        where m.institution_id = i.id and m.status = 'active' and m.role = 'staff') as staff_count
    from public.institutions i
    left join lateral (
      select p.full_name, p.email from public.institution_members m
      join public.profiles p on p.id = m.user_id
      where m.institution_id = i.id and m.role = 'admin' and m.status = 'active'
      order by m.created_at limit 1
    ) a on true
    left join lateral (
      select l2.* from public.licences l2 where l2.institution_id = i.id
      order by l2.created_at desc limit 1
    ) l on true
    left join public.institution_stats s on s.institution_id = i.id
  ) x
  where private.is_platform_admin();
$$;

create or replace function public.superadmin_stats() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_out jsonb;
begin
  if not private.is_platform_admin() then raise exception 'Only the platform owner can do this.' using errcode = '42501'; end if;
  select jsonb_build_object(
    'total_institutions', (select count(*) from public.institutions),
    'active_institutions', (select count(*) from public.institutions where status = 'active'),
    'suspended_institutions', (select count(*) from public.institutions where status = 'suspended'),
    'pending_institutions', (select count(*) from public.institutions where status = 'pending'),
    'expired_licences', (
      select count(distinct i.id) from public.institutions i
      where exists (select 1 from public.licences l where l.institution_id = i.id)
        and not exists (
          select 1 from public.licences l where l.institution_id = i.id and l.type = 'lifetime'
            and l.created_at = (select max(l2.created_at) from public.licences l2 where l2.institution_id = i.id)
        )
        and (select l.expires_at from public.licences l where l.institution_id = i.id order by l.created_at desc limit 1) <= now()
    ),
    'trial_institutions', (
      select count(distinct i.id) from public.institutions i
      where (select l.type from public.licences l where l.institution_id = i.id order by l.created_at desc limit 1) = 'trial'
    ),
    'lifetime_institutions', (
      select count(distinct i.id) from public.institutions i
      where (select l.type from public.licences l where l.institution_id = i.id order by l.created_at desc limit 1) = 'lifetime'
    ),
    'total_users', (select count(*) from public.profiles),
    'total_students', (select coalesce(sum(total_students + archived_students), 0) from public.institution_stats),
    'total_transactions', (select coalesce(sum(tx_count), 0) from public.institution_stats),
    'recorded_revenue', (select coalesce(sum(amount), 0) from public.licence_payments),
    'upcoming_expirations', coalesce((
      select jsonb_agg(jsonb_build_object('institution_id', i.id, 'name', i.name, 'type', l.type, 'expires_at', l.expires_at)
        order by l.expires_at)
      from public.institutions i
      join lateral (
        select l2.* from public.licences l2 where l2.institution_id = i.id order by l2.created_at desc limit 1
      ) l on true
      where l.expires_at is not null and l.expires_at > now() and l.expires_at <= now() + interval '30 days'
    ), '[]'::jsonb)
  ) into v_out;
  return v_out;
end $$;

create or replace function public.superadmin_suspend_institution(p_institution_id uuid, p_reason text default '') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_inst public.institutions;
begin
  if not private.is_platform_admin() then raise exception 'Only the platform owner can do this.' using errcode = '42501'; end if;
  update public.institutions i set status = 'suspended', suspended_at = now()
    where i.id = p_institution_id returning * into v_inst;
  if not found then raise exception 'Institution not found.'; end if;
  perform private.audit(null, 'institution.suspend', 'institution', v_inst.id::text,
    jsonb_build_object('reason', btrim(coalesce(p_reason, ''))));
  return jsonb_build_object('id', v_inst.id, 'status', v_inst.status);
end $$;

create or replace function public.superadmin_activate_institution(p_institution_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_inst public.institutions;
  v_lic public.licences;
begin
  if not private.is_platform_admin() then raise exception 'Only the platform owner can do this.' using errcode = '42501'; end if;
  select * into v_lic from private.current_licence(p_institution_id);
  if v_lic.id is null then raise exception 'Assign a licence first.'; end if;
  if v_lic.expires_at is not null and v_lic.expires_at <= now() then raise exception 'The licence is expired. Renew or extend it first.'; end if;

  update public.institutions i
    set status = 'active', activated_at = coalesce(i.activated_at, now()), suspended_at = null
    where i.id = p_institution_id returning * into v_inst;
  if not found then raise exception 'Institution not found.'; end if;
  perform private.audit(null, 'institution.activate', 'institution', v_inst.id::text);
  return jsonb_build_object('id', v_inst.id, 'status', v_inst.status);
end $$;

create or replace function public.superadmin_assign_licence(
  p_institution_id uuid, p_type text, p_duration_days integer default null,
     p_max_students integer default 1000, p_max_staff integer default 50, p_notes text default ''
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_days integer;
  v_expires timestamptz;
  v_lic public.licences;
  v_inst public.institutions;
begin
  if not private.is_platform_admin() then raise exception 'Only the platform owner can do this.' using errcode = '42501'; end if;
  if not exists (select 1 from public.institutions i where i.id = p_institution_id) then raise exception 'Institution not found.'; end if;
  if p_max_students is null or p_max_students <= 0 then raise exception 'Student limit must be positive.'; end if;
  if p_max_staff is null or p_max_staff <= 0 then raise exception 'Staff limit must be positive.'; end if;
  if char_length(coalesce(p_notes, '')) > 500 then raise exception 'Notes are too long.'; end if;

  v_days := private.resolve_days(p_type, p_duration_days);
  v_expires := case when p_type = 'lifetime' then null else now() + make_interval(days => v_days) end;

  insert into public.licences (institution_id, type, starts_at, expires_at, max_students, max_staff, notes, created_by)
  values (p_institution_id, p_type, now(), v_expires, p_max_students, p_max_staff, coalesce(p_notes, ''), v_uid)
  returning * into v_lic;

  update public.institutions i
    set status = case when i.status = 'pending' then 'active' else i.status end,
        activated_at = coalesce(i.activated_at, now())
    where i.id = p_institution_id returning * into v_inst;

  perform private.audit(null, 'licence.assign', 'institution', p_institution_id::text,
    jsonb_build_object('licence_id', v_lic.id, 'type', p_type, 'days', v_days, 'max_students', p_max_students, 'max_staff', p_max_staff));
  return to_jsonb(v_lic);
end $$;

create or replace function public.superadmin_extend_licence(p_institution_id uuid, p_days integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_lic public.licences;
  v_new timestamptz;
begin
  if not private.is_platform_admin() then raise exception 'Only the platform owner can do this.' using errcode = '42501'; end if;
  if p_days is null or p_days < 1 or p_days > 3650 then raise exception 'Enter 1 to 3650 days.'; end if;

  select * into v_lic from public.licences l
    where l.institution_id = p_institution_id order by l.created_at desc limit 1 for update;
  if not found then raise exception 'No licence found. Assign one first.'; end if;
  if v_lic.type = 'lifetime' or v_lic.expires_at is null then raise exception 'A lifetime licence has no expiry to extend.'; end if;

  v_new := greatest(v_lic.expires_at, now()) + make_interval(days => p_days);
  update public.licences l set expires_at = v_new where l.id = v_lic.id returning * into v_lic;
  perform private.audit(null, 'licence.extend', 'institution', p_institution_id::text,
    jsonb_build_object('days', p_days, 'expires_at', v_new));
  return to_jsonb(v_lic);
end $$;

create or replace function public.superadmin_record_payment(
  p_institution_id uuid, p_licence_id uuid, p_amount numeric, p_paid_on date default current_date,
  p_method text default '', p_reference text default ''
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_row public.licence_payments;
begin
  if not private.is_platform_admin() then raise exception 'Only the platform owner can do this.' using errcode = '42501'; end if;
  if not exists (select 1 from public.institutions i where i.id = p_institution_id) then raise exception 'Institution not found.'; end if;
  if p_amount is null or p_amount < 0 then raise exception 'Amount cannot be negative.'; end if;
  if char_length(coalesce(p_method, '')) > 60 or char_length(coalesce(p_reference, '')) > 120 then raise exception 'Method or reference is too long.'; end if;
  if p_licence_id is not null and not exists (
    select 1 from public.licences l where l.id = p_licence_id and l.institution_id = p_institution_id
  ) then raise exception 'Licence does not belong to this institution.'; end if;

  insert into public.licence_payments (institution_id, licence_id, amount, paid_on, method, reference, recorded_by)
  values (p_institution_id, p_licence_id, p_amount, coalesce(p_paid_on, current_date), coalesce(p_method, ''), coalesce(p_reference, ''), v_uid)
  returning * into v_row;

  perform private.audit(null, 'payment.record', 'institution', p_institution_id::text,
    jsonb_build_object('payment_id', v_row.id, 'amount', p_amount));
  return to_jsonb(v_row);
end $$;

-- ---- Table permissions ------------------------------------------------------
-- RLS still filters rows; these grants only let the role reach the table.
-- Writes go through SECURITY DEFINER RPCs, so authenticated only needs SELECT.
grant usage on schema public to authenticated, service_role;
grant select on all tables in schema public to authenticated;
grant all on all tables in schema public to service_role;

-- ---- Function permissions ----------------------------------------------------
-- Nothing in public is callable by anonymous users, except token validation.
revoke all on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated, service_role;
grant execute on function public.validate_activation_token(text) to anon;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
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
