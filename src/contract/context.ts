// Sweep and match context shapes, v1.1 (frozen in Phase 0). The API validates what it builds
// against these before responding, so the bot can rely on them.
import { z } from "zod";

const dateTime = z.iso.datetime({ offset: true });

const RunInfo = z
  .object({
    id: z.uuid(),
    type: z.enum(["sweep", "match", "on_demand"]),
    local_date: z.iso.date(),
    results_ready_by: dateTime,
    search_mode: z.enum(["segment", "fallback_search"]).optional(),
  })
  .strict();

export const SweepContextV11 = z
  .object({
    schema_version: z.literal("1.1"),
    run: RunInfo,
    segment: z
      .object({
        id: z.uuid(),
        segment_key: z.string(),
        role_type: z.enum(["full_time", "internship", "contract", "freelance"]),
        locations: z.array(z.string()),
        is_remote: z.boolean(),
        stack_family: z.string(),
        sources: z.array(z.string()),
      })
      .strict(),
    contact_refresh_days: z.int().min(1),
    known_companies: z.array(
      z
        .object({
          company_key: z.string(),
          linkedin_url: z.string().nullable(),
          linkedin_checked_at: dateTime.nullable(),
          x_handle: z.string().nullable(),
          x_handle_checked_at: dateTime.nullable(),
          contacts: z.array(
            z
              .object({
                id: z.uuid(),
                name: z.string(),
                last_checked_at: dateTime,
                status: z.enum(["active", "stale", "left"]),
                refresh: z.boolean(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict();

const ContextJob = z
  .object({
    id: z.uuid(),
    title: z.string(),
    job_type: z.string(),
    location_text: z.string().nullable(),
    cities: z.array(z.string()),
    is_remote: z.boolean(),
    pay_text: z.string().nullable(),
    deadline: z.iso.date().nullable(),
    apply_url: z.string(),
    source: z.string(),
    posted_at: dateTime.nullable(),
    link_status: z.enum(["ok", "closed", "unverified", "blocked"]),
    company: z
      .object({
        name: z.string(),
        website: z.string().nullable(),
        linkedin_url: z.string().nullable(),
        x_handle: z.string().nullable(),
        x_status: z.enum(["found", "not_found"]),
        contacts: z.array(
          z
            .object({
              name: z.string(),
              title: z.string().nullable(),
              role_kind: z.string().nullable(),
              linkedin_url: z.string().nullable(),
              x_handle: z.string().nullable(),
              evidence_url: z.string(),
              confidence: z.enum(["high", "medium", "low"]),
            })
            .strict(),
        ),
      })
      .strict(),
  })
  .strict();

export const MatchContextV11 = z
  .object({
    schema_version: z.literal("1.1"),
    run: RunInfo,
    profile: z
      .object({
        id: z.uuid(),
        name: z.string(),
        role_types: z.array(z.string()),
        locations: z.array(z.string()),
        experience_level: z.string().nullable(),
        links: z
          .object({
            portfolio_url: z.string().nullable(),
            github_url: z.string().nullable(),
            linkedin_url: z.string().nullable(),
            x_handle: z.string().nullable(),
          })
          .strict(),
        resume_text: z.string().max(20000).nullable(),
        about: z.string().nullable(),
        skills: z.array(z.string()),
        sources: z.array(z.string()),
      })
      .strict(),
    limits: z
      .object({
        max_roles: z.int(),
        max_trending: z.int(),
        min_match_pct: z.int(),
        deadline_minutes: z.int(),
      })
      .strict(),
    candidate_job_ids: z.array(z.uuid()),
    jobs: z.array(ContextJob),
    history: z
      .object({ seen_dedupe_keys: z.array(z.string()), seen_apply_urls: z.array(z.string()) })
      .strict(),
  })
  .strict();

export type SweepContext = z.infer<typeof SweepContextV11>;
export type MatchContext = z.infer<typeof MatchContextV11>;
