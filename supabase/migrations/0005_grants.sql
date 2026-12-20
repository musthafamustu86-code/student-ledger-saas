-- =====================================================================
-- Student Ledger SaaS - 0005 table grants
-- RLS policies filter rows; these grants let the roles reach the tables.
-- Writes go through SECURITY DEFINER RPCs, so authenticated only needs SELECT.
-- service_role needs full access for admin scripts, backups and maintenance.
-- =====================================================================

grant usage on schema public to authenticated, service_role;
grant select on all tables in schema public to authenticated;
grant all on all tables in schema public to service_role;
