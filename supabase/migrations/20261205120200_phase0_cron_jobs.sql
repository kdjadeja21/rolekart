-- RoleKart Phase 0: register pg_cron jobs (spec: "Scheduling"). All scheduling runs in Supabase;
-- nothing runs on Vercel Cron. Schedules are UTC; the functions filter by each profile's or
-- segment's local time. Secrets are read from Vault by name inside the functions.
--
-- Apply this only after the Vault secrets in docs/phase0-runbook.md exist and the
-- dispatch-runs Edge Function is deployed. cron.schedule() with an existing job name updates it.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

select cron.schedule('rolekart-tick',            '*/15 * * * *', $$select rolekart.tick_queue_runs()$$);
select cron.schedule('rolekart-dispatch',        '*/15 * * * *', $$select rolekart.dispatch_queued_runs()$$);
select cron.schedule('rolekart-reap',            '*/5 * * * *',  $$select rolekart.reap_stuck_runs()$$);
select cron.schedule('rolekart-cleanup',         '15 3 * * *',   $$select rolekart.cleanup_old_rows()$$);
select cron.schedule('rolekart-contact-refresh', '0 2 1 * *',    $$select rolekart.flag_stale_contacts()$$);
