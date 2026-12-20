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

-- ---- Table access for the authenticated role --------------------------------
-- RLS policies above filter rows; these grants let the role reach the tables.
-- Writes go through SECURITY DEFINER RPCs, so authenticated only needs SELECT.
grant usage on schema public to authenticated;
grant select on all tables in schema public to authenticated;
