// Result schema v1.1 (frozen in Phase 0). Mirrors src/contract/results-v1.1.schema.json, which is
// copied verbatim from docs/backend-design.md; test/contract.test.ts checks both accept the fixtures.
// Where zod is stricter than the JSON Schema it implements the spec's "rules JSON Schema cannot
// express" (http(s)-only URLs, no matches in sweep batches, no job bodies in match batches).
import { z } from "zod";

export const SCHEMA_VERSION = "1.1" as const;

const httpUrl = z.url({ protocol: /^https?$/ });
const dateTime = z.iso.datetime({ offset: true });

export const Contact = z
  .object({
    name: z.string().min(1),
    title: z.string().nullable().optional(),
    role_kind: z.enum(["founder", "cto", "recruiter", "other"]),
    linkedin_url: z.string().regex(/^https:\/\/([a-z]+\.)?linkedin\.com\/in\//).nullable().optional(),
    x_handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/).nullable().optional(),
    evidence_url: httpUrl,
    confidence: z.enum(["high", "medium", "low"]),
    status: z.enum(["active", "stale", "left"]).optional(),
    last_checked_at: dateTime.nullable().optional(),
  })
  .strict()
  .refine((c) => c.linkedin_url != null || c.x_handle != null, {
    message: "contact needs linkedin_url or x_handle",
  });

export const Company = z
  .object({
    name: z.string().min(1),
    website: httpUrl.nullable().optional(),
    linkedin_url: z.string().regex(/^https:\/\/([a-z]+\.)?linkedin\.com\/company\//).nullable().optional(),
    linkedin_checked_at: dateTime.nullable().optional(),
    x_handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/).nullable().optional(),
    x_handle_checked_at: dateTime.nullable().optional(),
    x_status: z.enum(["found", "not_found"]),
  })
  .strict();

export const JOB_TYPES = ["full_time", "internship", "contract", "freelance"] as const;
export const SOURCES = ["internshala", "linkedin", "wellfound", "yc", "hn", "company_site", "other"] as const;

export const Job = z
  .object({
    title: z.string().min(1),
    company: Company,
    job_type: z.enum(JOB_TYPES),
    location_text: z.string().nullable().optional(),
    cities: z.array(z.string()).optional(),
    is_remote: z.boolean().optional(),
    pay: z
      .looseObject({
        text: z.string().optional(),
        min: z.int().nullable().optional(),
        max: z.int().nullable().optional(),
        currency: z.string().nullable().optional(),
        period: z.enum(["month", "year", "hour", "project"]).nullable().optional(),
      })
      .nullable()
      .optional(),
    deadline: z.iso.date().nullable().optional(),
    apply_url: httpUrl,
    source: z.enum(SOURCES),
    source_job_id: z.string().nullable().optional(),
    posted_at: dateTime.nullable().optional(),
    link: z
      .object({
        status: z.enum(["ok", "closed", "unverified", "blocked"]),
        http_status: z.int().nullable().optional(),
        checked_at: dateTime,
      })
      .strict(),
    contacts: z.array(Contact).max(2).optional(),
  })
  .strict();

export const Trending = z
  .object({
    is_trending: z.boolean(),
    trend_reason: z.string().max(300).optional(),
    skill_gap: z
      .object({
        skills: z.array(z.string()).min(1),
        suggested_project: z.string().max(200).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((t) => !t.is_trending || (t.trend_reason !== undefined && t.skill_gap !== undefined), {
    message: "trending roles need trend_reason and skill_gap",
  });

export const MatchItem = z
  .object({
    job_id: z.uuid().optional(),
    apply_url: httpUrl.optional(),
    match: z
      .object({
        match_pct: z.int().min(0).max(100),
        why: z.string().min(1).max(400),
        matched_skills: z.array(z.string()).optional(),
        missing_skills: z.array(z.string()).optional(),
      })
      .strict(),
    trending: Trending,
  })
  .strict()
  .refine((m) => m.job_id !== undefined || m.apply_url !== undefined, {
    message: "match needs job_id or apply_url",
  });

const Batch = z.object({ seq: z.int().min(1), final: z.boolean() }).strict();
const ProfileInsights = z.object({ skills: z.array(z.string()).max(60).optional() }).strict();
const Summary = z
  .object({
    sources_searched: z.array(z.string()).optional(),
    candidates_found: z.int().min(0).optional(),
    link_checked: z.int().min(0).optional(),
    contacts_refreshed: z.int().min(0).optional(),
    contacts_reused: z.int().min(0).optional(),
  })
  .strict();

const base = {
  schema_version: z.literal(SCHEMA_VERSION),
  run_id: z.uuid(),
  batch: Batch,
  profile_insights: ProfileInsights.optional(),
  summary: Summary.optional(),
};

export const SweepResultsV11 = z
  .object({ ...base, kind: z.literal("sweep"), jobs: z.array(Job).max(50) })
  .strict();
export const MatchResultsV11 = z
  .object({ ...base, kind: z.literal("match"), matches: z.array(MatchItem).max(50) })
  .strict();
export const FallbackResultsV11 = z
  .object({
    ...base,
    kind: z.literal("fallback"),
    jobs: z.array(Job).max(50),
    matches: z.array(MatchItem).max(50),
  })
  .strict();

export const ResultsV11 = z.discriminatedUnion("kind", [SweepResultsV11, MatchResultsV11, FallbackResultsV11]);

export type ResultsBody = z.infer<typeof ResultsV11>;
export type JobInput = z.infer<typeof Job>;
export type ContactInput = z.infer<typeof Contact>;
export type MatchInput = z.infer<typeof MatchItem>;

/** Rule 1: evidence must be a page that proves employment, not a LinkedIn / X search or feed page. */
export function evidenceUrlAllowed(url: string): boolean {
  const u = new URL(url);
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const social = /(^|\.)(linkedin\.com|x\.com|twitter\.com)$/.test(host);
  if (!social) return true;
  return !/^\/(search|feed|explore|home)(\/|$)/.test(u.pathname);
}

// Status calls from the bot (spec: "Agent: results and status").
const Usage = z
  .object({
    tool_calls: z.int().min(0).optional(),
    pages_fetched: z.int().min(0).optional(),
    usage_units: z.number().min(0).optional(),
    cost_estimate: z.number().min(0).nullable().optional(),
  })
  .strict();
const Stats = z.record(z.string(), z.union([z.number(), z.string(), z.boolean(), z.record(z.string(), z.number())]));

export const StatusBody = z.discriminatedUnion("state", [
  z.object({ state: z.literal("running") }).strict(),
  z.object({ state: z.literal("succeeded"), stats: Stats.optional(), usage: Usage.optional() }).strict(),
  z
    .object({
      state: z.literal("failed"),
      stats: Stats.optional(),
      usage: Usage.optional(),
      error_code: z.string().min(1).max(100),
      error_message: z.string().max(2000).optional(),
    })
    .strict(),
]);
export type StatusInput = z.infer<typeof StatusBody>;
