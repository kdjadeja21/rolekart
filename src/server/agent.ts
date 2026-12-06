// Agent endpoints (spec: "Agent: context", "Agent: results and status"). Pure functions over a
// Queryable so they run against Supabase Postgres in production and PGlite in tests.
import { isoInZone } from "../../supabase/functions/_shared/time.ts";
import { MatchContextV11, SweepContextV11 } from "../contract/context.ts";
import {
  ResultsV11,
  StatusBody,
  evidenceUrlAllowed,
  type ContactInput,
  type JobInput,
  type MatchInput,
  type ResultsBody,
} from "../contract/results.ts";
import { canonicalUrl, companyKey, dedupeKey, normLocation, sha256 } from "../lib/normalize.ts";
import { iso, json, type Db, type Queryable } from "./db.ts";

export type ApiResult = { status: number; body: unknown };
const TERMINAL = new Set(["succeeded", "failed", "timed_out"]);

export interface Config {
  in_flight_cap: number;
  contact_refresh_days: number;
  max_roles: number;
  max_trending: number;
  min_match_pct: number;
  deadline_minutes: number;
  max_batches_per_run: number;
  nonce_window_seconds: number;
}

export async function loadConfig(q: Queryable): Promise<Config> {
  const rows = await q.query<{ key: string; value: unknown }>("select key, value from rolekart.config");
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return m as unknown as Config;
}

interface RunRow {
  id: string;
  profile_id: string | null;
  segment_id: string | null;
  run_type: "sweep" | "match" | "on_demand";
  run_date: string;
  status: string;
  search_mode: "segment" | "fallback_search" | null;
  deadline: string;
  tz: string;
  [k: string]: unknown;
}

async function loadRun(q: Queryable, id: string, lock = false): Promise<RunRow | null> {
  const rows = await q.query<RunRow>(
    `select r.id, r.profile_id, r.segment_id, r.run_type, r.run_date::text as run_date, r.status,
            r.search_mode, rolekart.run_deadline(r.id) as deadline,
            coalesce(u.timezone, s.timezone, 'UTC') as tz
       from public.runs r
       left join public.profiles p on p.id = r.profile_id
       left join public.users u on u.id = p.user_id
       left join public.search_segments s on s.id = r.segment_id
      where r.id = $1 ${lock ? "for update of r" : ""}`,
    [id],
  );
  return rows[0] ?? null;
}

const notFound: ApiResult = { status: 404, body: { error: "run_not_found" } };
const closed: ApiResult = { status: 409, body: { error: "run_closed" } };

// ---------------------------------------------------------------------------------------------
// GET /agent/runs/{id}/context
// ---------------------------------------------------------------------------------------------

export async function getContext(db: Queryable, runId: string, now: Date): Promise<ApiResult> {
  const run = await loadRun(db, runId);
  if (!run) return notFound;
  if (TERMINAL.has(run.status)) return closed;
  const cfg = await loadConfig(db);
  const runInfo = {
    id: run.id,
    type: run.run_type,
    local_date: run.run_date,
    results_ready_by: isoInZone(new Date(run.deadline), run.tz),
  };

  if (run.run_type === "sweep") {
    const [seg] = await db.query<Record<string, unknown>>(
      `select id, segment_key, role_type, locations, is_remote, stack_family, sources
         from public.search_segments where id = $1`,
      [run.segment_id],
    );
    const companies = await db.query<Record<string, unknown>>(
      `select c.id, c.company_key, c.linkedin_url, c.linkedin_checked_at, c.x_handle, c.x_handle_checked_at
         from public.companies c
        where exists (select 1 from public.jobs j join public.runs sw on sw.id = j.last_sweep_id
                       where j.company_id = c.id and sw.segment_id = $1)
        order by c.company_key limit 200`,
      [run.segment_id],
    );
    const contacts = companies.length
      ? await db.query<Record<string, unknown>>(
          `select id, company_id, name, last_checked_at, status,
                  (status <> 'active' or last_checked_at < $2::timestamptz - make_interval(days => $3::int)) as refresh
             from public.contacts
            where company_id = any (array(select jsonb_array_elements_text($1::text::jsonb)::uuid))
            order by name`,
          [json(companies.map((c) => c.id)), now.toISOString(), cfg.contact_refresh_days],
        )
      : [];
    const body = SweepContextV11.parse({
      schema_version: "1.1",
      run: runInfo,
      segment: seg,
      contact_refresh_days: cfg.contact_refresh_days,
      known_companies: companies.map((c) => ({
        company_key: c.company_key,
        linkedin_url: c.linkedin_url,
        linkedin_checked_at: iso(c.linkedin_checked_at),
        x_handle: c.x_handle,
        x_handle_checked_at: iso(c.x_handle_checked_at),
        contacts: contacts
          .filter((k) => k.company_id === c.id)
          .map((k) => ({
            id: k.id,
            name: k.name,
            last_checked_at: iso(k.last_checked_at),
            status: k.status,
            refresh: k.refresh,
          })),
      })),
    });
    return { status: 200, body };
  }

  const [p] = await db.query<Record<string, unknown>>(
    `select id, name, role_types, locations, experience_level, portfolio_url, github_url, linkedin_url,
            x_handle, left(resume_text, 20000) as resume_text, about, skills, sources
       from public.profiles where id = $1`,
    [run.profile_id],
  );
  const searchMode = run.search_mode ?? "fallback_search";
  const jobs =
    searchMode === "segment"
      ? await db.query<Record<string, unknown>>(
          `select j.id, j.title, j.job_type, j.location_text, j.cities, j.is_remote, j.pay_text,
                  j.deadline::text as deadline, j.apply_url, j.source, j.posted_at, j.link_status,
                  c.id as company_id, c.name as company_name, c.website, c.linkedin_url as company_linkedin,
                  c.x_handle as company_x, c.x_status
             from public.jobs j join public.companies c on c.id = j.company_id
            where j.last_sweep_id in (
                    select sw.id from public.runs sw join public.profile_segments ps on ps.segment_id = sw.segment_id
                     where ps.profile_id = $1 and sw.run_type = 'sweep' and sw.run_date = $2::date
                       and sw.status = 'succeeded')
              and j.link_status <> 'closed'
              and not exists (select 1 from public.matches m where m.profile_id = $1 and m.job_id = j.id)
            order by j.posted_at desc nulls last, j.id
            limit 200`,
          [run.profile_id, run.run_date],
        )
      : [];
    const contacts = jobs.length
      ? await db.query<Record<string, unknown>>(
          `select company_id, name, title, role_kind, linkedin_url, x_handle, evidence_url, confidence
             from public.contacts
            where status = 'active'
              and company_id = any (array(select jsonb_array_elements_text($1::text::jsonb)::uuid))
            order by confidence, name`,
          [json([...new Set(jobs.map((j) => j.company_id))])],
        )
      : [];
  const history = await db.query<{ dedupe_key: string; apply_url: string }>(
    `select j.dedupe_key, j.apply_url from public.matches m join public.jobs j on j.id = m.job_id
      where m.profile_id = $1 order by m.created_at desc limit 500`,
    [run.profile_id],
  );
  const body = MatchContextV11.parse({
    schema_version: "1.1",
    run: { ...runInfo, search_mode: searchMode },
    profile: {
      id: p!.id,
      name: p!.name,
      role_types: p!.role_types,
      locations: p!.locations,
      experience_level: p!.experience_level,
      links: {
        portfolio_url: p!.portfolio_url,
        github_url: p!.github_url,
        linkedin_url: p!.linkedin_url,
        x_handle: p!.x_handle,
      },
      resume_text: p!.resume_text,
      about: p!.about,
      skills: p!.skills,
      sources: p!.sources,
    },
    limits: {
      max_roles: cfg.max_roles,
      max_trending: cfg.max_trending,
      min_match_pct: cfg.min_match_pct,
      deadline_minutes: cfg.deadline_minutes,
    },
    candidate_job_ids: jobs.map((j) => j.id),
    jobs: jobs.map((j) => ({
      id: j.id,
      title: j.title,
      job_type: j.job_type,
      location_text: j.location_text,
      cities: j.cities,
      is_remote: j.is_remote,
      pay_text: j.pay_text,
      deadline: j.deadline,
      apply_url: j.apply_url,
      source: j.source,
      posted_at: iso(j.posted_at),
      link_status: j.link_status,
      company: {
        name: j.company_name,
        website: j.website,
        linkedin_url: j.company_linkedin,
        x_handle: j.company_x,
        x_status: j.x_status,
        contacts: contacts
          .filter((k) => k.company_id === j.company_id)
          .slice(0, 2)
          .map(({ company_id: _c, ...k }) => k),
      },
    })),
    history: {
      seen_dedupe_keys: history.map((h) => h.dedupe_key),
      seen_apply_urls: history.map((h) => h.apply_url),
    },
  });
  return { status: 200, body };
}

// ---------------------------------------------------------------------------------------------
// POST /agent/runs/{id}/status
// ---------------------------------------------------------------------------------------------

export async function postStatus(db: Db, runId: string, raw: unknown, now: Date): Promise<ApiResult> {
  const parsed = StatusBody.safeParse(raw);
  if (!parsed.success) return { status: 422, body: { error: "schema_violation", issues: parsed.error.issues } };
  const s = parsed.data;
  const t = now.toISOString();
  return db.tx(async (q) => {
    const run = await loadRun(q, runId, true);
    if (!run) return notFound;
    if (TERMINAL.has(run.status)) return closed;
    if (s.state === "running") {
      await q.query(
        `update public.runs set status = 'running', started_at = coalesce(started_at, $2::timestamptz),
                last_heartbeat_at = $2::timestamptz where id = $1`,
        [runId, t],
      );
      return { status: 200, body: { run_id: runId, status: "running" } };
    }
    await q.query(
      `update public.runs
          set status = $2, finished_at = $3::timestamptz, last_heartbeat_at = $3::timestamptz,
              started_at = coalesce(started_at, dispatched_at, $3::timestamptz),
              duration_ms = (extract(epoch from ($3::timestamptz - coalesce(started_at, dispatched_at, $3::timestamptz))) * 1000)::int,
              tool_calls = $4, pages_fetched = $5, usage_units = $6, cost_estimate = $7,
              stats = $8::text::jsonb, error_code = $9, error_message = $10, schema_version = '1.1'
        where id = $1`,
      [
        runId,
        s.state,
        t,
        s.usage?.tool_calls ?? null,
        s.usage?.pages_fetched ?? null,
        s.usage?.usage_units ?? null,
        s.usage?.cost_estimate ?? null,
        s.stats ? json(s.stats) : null,
        s.state === "failed" ? s.error_code : null,
        s.state === "failed" ? (s.error_message ?? null) : null,
      ],
    );
    let published: string[] | undefined;
    // Partial results from a failed match are still eligible to publish (spec: "Partial results").
    if (run.run_type !== "sweep") published = await publishMatches(q, run, await loadConfig(q), now);
    return { status: 200, body: { run_id: runId, status: s.state, ...(published ? { published: published.length } : {}) } };
  });
}

/**
 * Publish the day's list: top max_roles non-trending + max_trending trending held matches by
 * match_pct, oldest held pool first (they were never published, so they are never repeats).
 * Phase 0 does not re-check links before publishing; that is Phase 2 ("Link re-check").
 */
async function publishMatches(q: Queryable, run: RunRow, cfg: Config, now: Date): Promise<string[]> {
  const rows = await q.query<{ id: string }>(
    `with pool as (
       select m.id, m.is_trending,
              row_number() over (partition by m.is_trending
                                 order by (m.run_id = $2) asc, m.match_pct desc, m.created_at, m.id) as rn
         from public.matches m join public.jobs j on j.id = m.job_id
        where m.profile_id = $1 and m.status = 'held' and m.delivered_at is null and j.link_status <> 'closed'
     ), pick as (
       select id, row_number() over (order by is_trending, rn) as rnk
         from pool where (not is_trending and rn <= $3) or (is_trending and rn <= $4)
     )
     update public.matches m set status = 'selected', delivered_at = $5::timestamptz, rank = pick.rnk
       from pick where m.id = pick.id
     returning m.id`,
    [run.profile_id, run.id, cfg.max_roles, cfg.max_trending, now.toISOString()],
  );
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------------------------
// POST /agent/runs/{id}/results
// ---------------------------------------------------------------------------------------------

export interface RejectedItem {
  index: number;
  field?: string;
  reason: string;
}

/** Schema + rules that need no database. Returns the parsed body or a 422. */
export function validateResults(rawText: string, runId: string): { ok: true; body: ResultsBody } | { ok: false; res: ApiResult } {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    return { ok: false, res: { status: 422, body: { error: "invalid_json" } } };
  }
  const parsed = ResultsV11.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, res: { status: 422, body: { error: "schema_violation", issues: parsed.error.issues } } };
  }
  if (parsed.data.run_id !== runId) {
    return { ok: false, res: { status: 422, body: { error: "run_id_mismatch" } } };
  }
  return { ok: true, body: parsed.data };
}

function allowedContacts(job: JobInput, jobIndex: number, rejected: RejectedItem[]): ContactInput[] {
  return (job.contacts ?? []).filter((c, ci) => {
    if (evidenceUrlAllowed(c.evidence_url)) return true;
    rejected.push({ index: jobIndex, field: `contacts[${ci}]`, reason: "evidence_url_not_allowed" });
    return false;
  });
}

async function upsertJob(
  q: Queryable,
  job: JobInput,
  sweepId: string | null,
  now: string,
  contacts: ContactInput[],
): Promise<{ id: string; canonical: string }> {
  const ck = companyKey(job.company.name, job.company.website);
  const [company] = await q.query<{ id: string }>(
    `insert into public.companies as c (company_key, name, website, linkedin_url, x_handle, x_status,
                                        linkedin_checked_at, x_handle_checked_at, verified_at)
     values ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9::timestamptz)
     on conflict (company_key) do update set
       name = excluded.name,
       website = coalesce(excluded.website, c.website),
       linkedin_url = case when excluded.linkedin_checked_at is not null
                            and (c.linkedin_checked_at is null or excluded.linkedin_checked_at >= c.linkedin_checked_at)
                           then excluded.linkedin_url else c.linkedin_url end,
       linkedin_checked_at = greatest(c.linkedin_checked_at, excluded.linkedin_checked_at),
       x_handle = case when excluded.x_handle_checked_at is not null
                        and (c.x_handle_checked_at is null or excluded.x_handle_checked_at >= c.x_handle_checked_at)
                       then excluded.x_handle else c.x_handle end,
       x_status = case when excluded.x_handle_checked_at is not null
                        and (c.x_handle_checked_at is null or excluded.x_handle_checked_at >= c.x_handle_checked_at)
                       then excluded.x_status else c.x_status end,
       x_handle_checked_at = greatest(c.x_handle_checked_at, excluded.x_handle_checked_at),
       verified_at = excluded.verified_at
     returning id`,
    [
      ck,
      job.company.name,
      job.company.website ?? null,
      job.company.linkedin_url ? canonicalUrl(job.company.linkedin_url) : null,
      job.company.x_handle ?? null,
      job.company.x_status,
      job.company.linkedin_checked_at ?? null,
      job.company.x_handle_checked_at ?? null,
      now,
    ],
  );
  const canonical = canonicalUrl(job.apply_url);
  const dk = dedupeKey(ck, job.title, normLocation(job.cities, job.is_remote, job.location_text), job.job_type);
  const [row] = await q.query<{ id: string }>(
    `insert into public.jobs as j (company_id, title, job_type, location_text, cities, is_remote, pay_text, pay_min,
                                   pay_max, pay_currency, pay_period, deadline, apply_url, canonical_url, source,
                                   source_job_id, posted_at, link_status, link_checked_at, dedupe_key,
                                   first_seen_at, last_seen_at, last_sweep_id)
     values ($1, $2, $3, $4, coalesce(array(select jsonb_array_elements_text($5::text::jsonb)), '{}'), $6, $7, $8, $9, $10,
             $11, $12::date, $13, $14, $15, $16, $17::timestamptz, $18, $19::timestamptz, $20,
             $21::timestamptz, $21::timestamptz, $22)
     on conflict (dedupe_key) do update set
       apply_url = excluded.apply_url, canonical_url = excluded.canonical_url,
       location_text = excluded.location_text, pay_text = excluded.pay_text, pay_min = excluded.pay_min,
       pay_max = excluded.pay_max, pay_currency = excluded.pay_currency, pay_period = excluded.pay_period,
       deadline = coalesce(excluded.deadline, j.deadline), posted_at = coalesce(j.posted_at, excluded.posted_at),
       link_status = excluded.link_status, link_checked_at = excluded.link_checked_at,
       last_seen_at = excluded.last_seen_at, last_sweep_id = coalesce(excluded.last_sweep_id, j.last_sweep_id)
     returning id`,
    [
      company!.id,
      job.title,
      job.job_type,
      job.location_text ?? null,
      json(job.cities ?? []),
      job.is_remote ?? false,
      job.pay?.text ?? null,
      job.pay?.min ?? null,
      job.pay?.max ?? null,
      job.pay?.currency ?? null,
      job.pay?.period ?? null,
      job.deadline ?? null,
      job.apply_url,
      canonical,
      job.source,
      job.source_job_id ?? null,
      job.posted_at ?? null,
      job.link.status,
      job.link.checked_at,
      dk,
      now,
      sweepId,
    ],
  );
  for (const c of contacts) {
    const params = [
      company!.id,
      c.name,
      c.title ?? null,
      c.role_kind,
      c.linkedin_url ? canonicalUrl(c.linkedin_url) : null,
      c.x_handle ?? null,
      c.evidence_url,
      c.confidence,
      c.status ?? "active",
      c.last_checked_at ?? now,
    ];
    if (c.linkedin_url) {
      await q.query(
        `insert into public.contacts (company_id, name, title, role_kind, linkedin_url, x_handle, evidence_url,
                                      confidence, status, last_checked_at, verified_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $10::timestamptz)
         on conflict (company_id, linkedin_url) do update set
           name = excluded.name, title = excluded.title, role_kind = excluded.role_kind,
           x_handle = coalesce(excluded.x_handle, contacts.x_handle), evidence_url = excluded.evidence_url,
           confidence = excluded.confidence, status = excluded.status,
           last_checked_at = excluded.last_checked_at, verified_at = excluded.verified_at`,
        params,
      );
    } else {
      const updated = await q.query(
        `update public.contacts set name = $2, title = $3, role_kind = $4, evidence_url = $7, confidence = $8,
                status = $9, last_checked_at = $10::timestamptz, verified_at = $10::timestamptz
          where company_id = $1 and linkedin_url is null and x_handle = $6 and $5::text is null
          returning id`,
        params,
      );
      if (updated.length === 0) {
        await q.query(
          `insert into public.contacts (company_id, name, title, role_kind, linkedin_url, x_handle, evidence_url,
                                        confidence, status, last_checked_at, verified_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $10::timestamptz)`,
          params,
        );
      }
    }
  }
  return { id: row!.id, canonical };
}

async function storeMatch(
  q: Queryable,
  run: RunRow,
  m: MatchInput,
  index: number,
  cfg: Config,
  jobIdByUrl: Map<string, string>,
  out: { rejected: RejectedItem[]; dropped: Array<RejectedItem & { job_id: string }>; stored: string[] },
) {
  let jobId = m.job_id ?? null;
  if (!jobId && m.apply_url) {
    const cu = canonicalUrl(m.apply_url);
    jobId = jobIdByUrl.get(cu) ?? null;
    if (!jobId) {
      const [j] = await q.query<{ id: string }>(
        "select id from public.jobs where canonical_url = $1 order by last_seen_at desc limit 1",
        [cu],
      );
      jobId = j?.id ?? null;
    }
  }
  const [job] = jobId
    ? await q.query<{ id: string; link_status: string }>("select id, link_status from public.jobs where id = $1", [jobId])
    : [];
  if (!job) {
    out.rejected.push({ index, reason: "unknown_job" }); // rule 5
    return;
  }
  if (job.link_status === "closed") {
    out.dropped.push({ index, job_id: job.id, reason: "closed" }); // rule 3
    return;
  }
  if (m.match.match_pct < cfg.min_match_pct) {
    out.dropped.push({ index, job_id: job.id, reason: "low_match" });
    return;
  }
  const t = m.trending;
  const rows = await q.query<{ id: string }>(
    `insert into public.matches (profile_id, job_id, run_id, status, match_pct, why, matched_skills, missing_skills,
                                 is_trending, trend_reason, skill_gap, is_new)
     values ($1, $2, $3, 'held', $4, $5,
             coalesce(array(select jsonb_array_elements_text($6::text::jsonb)), '{}'),
             coalesce(array(select jsonb_array_elements_text($7::text::jsonb)), '{}'),
             $8, $9, $10::text::jsonb, true)
     on conflict (profile_id, job_id) do nothing
     returning id`,
    [
      run.profile_id,
      job.id,
      run.id,
      m.match.match_pct,
      m.match.why,
      json(m.match.matched_skills ?? []),
      json(m.match.missing_skills ?? []),
      t.is_trending,
      t.trend_reason ?? null,
      t.skill_gap ? json(t.skill_gap) : null,
    ],
  );
  if (rows.length === 0) out.dropped.push({ index, job_id: job.id, reason: "duplicate" });
  else out.stored.push(rows[0]!.id);
}

export async function postResults(db: Db, runId: string, rawText: string, now: Date): Promise<ApiResult> {
  const v = validateResults(rawText, runId);
  if (!v.ok) return v.res;
  const body = v.body;
  const hash = sha256(rawText);
  const t = now.toISOString();

  return db.tx(async (q) => {
    const run = await loadRun(q, runId, true);
    if (!run) return notFound;
    if (TERMINAL.has(run.status)) return closed;
    const expected = run.run_type === "sweep" ? "sweep" : run.search_mode === "segment" ? "match" : "fallback";
    if (body.kind !== expected) {
      return { status: 422, body: { error: "kind_mismatch", expected_kind: expected } };
    }
    const cfg = await loadConfig(q);
    if (body.batch.seq > cfg.max_batches_per_run) return { status: 429, body: { error: "too_many_batches" } };

    const [prev] = await q.query<{ body_hash: string; response: unknown }>(
      "select body_hash, response from rolekart.run_batches where run_id = $1 and seq = $2",
      [runId, body.batch.seq],
    );
    if (prev) {
      return prev.body_hash === hash
        ? { status: 200, body: prev.response }
        : { status: 409, body: { error: "batch_conflict" } };
    }

    const rejected: RejectedItem[] = [];
    const dropped: Array<RejectedItem & { job_id: string }> = [];
    const storedJobIds: string[] = [];
    const storedMatchIds: string[] = [];
    const jobIdByUrl = new Map<string, string>();

    if (body.kind === "sweep" || body.kind === "fallback") {
      for (const [i, job] of body.jobs.entries()) {
        const contacts = allowedContacts(job, i, rejected);
        const { id, canonical } = await upsertJob(q, job, body.kind === "sweep" ? runId : null, t, contacts);
        storedJobIds.push(id);
        jobIdByUrl.set(canonical, id);
      }
    }
    if (body.kind === "match" || body.kind === "fallback") {
      const out = { rejected, dropped, stored: storedMatchIds };
      for (const [i, m] of body.matches.entries()) await storeMatch(q, run, m, i, cfg, jobIdByUrl, out);
      if (body.profile_insights?.skills?.length) {
        await q.query(
          `update public.profiles
              set stack_extracted = coalesce(stack_extracted, '{}'::jsonb) || jsonb_build_object('skills', $2::text::jsonb)
            where id = $1`,
          [run.profile_id, json(body.profile_insights.skills)],
        );
      }
    }

    const response: Record<string, unknown> = {
      batch_seq: body.batch.seq,
      accepted: body.kind === "sweep" ? storedJobIds.length : storedMatchIds.length,
      rejected,
    };
    if (body.kind !== "match") response.stored_job_ids = storedJobIds;
    if (body.kind !== "sweep") {
      response.dropped = dropped;
      response.stored_match_ids = storedMatchIds;
    }

    await q.query(
      `insert into rolekart.run_batches (run_id, seq, body_hash, response) values ($1, $2, $3, $4::text::jsonb)`,
      [runId, body.batch.seq, hash, json(response)],
    );
    await q.query(
      `update public.runs
          set last_heartbeat_at = $2::timestamptz,
              stats = coalesce(stats, '{}'::jsonb) || coalesce($3::text::jsonb, '{}'::jsonb)
        where id = $1`,
      [runId, t, body.summary ? json({ summary: body.summary }) : null],
    );
    return { status: 200, body: response };
  });
}
