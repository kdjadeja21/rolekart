-- Advisor fix after applying Phase 0 on the RoleKart project (srfnpqxlfiytfksbxcoe, ap-south-1).
-- Covers public.matches.job_id, which had no covering index (lint 0001_unindexed_foreign_keys).
-- The unique (profile_id, job_id) index does not cover lookups or cascades by job_id alone.

create index matches_job_id_idx on public.matches (job_id);
