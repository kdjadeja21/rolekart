// User endpoints (spec: "REST endpoints", "Profiles", "Trigger a run", "Reading results").
// Every query runs inside a transaction as the Postgres role `authenticated` with the caller's JWT
// claims set, so Row Level Security enforces ownership (auth.uid()). The few steps that need more
// (identity_key lookup, queueing a run) switch back to the service role only after ownership has
// been checked under RLS. Pure functions over a Db, so tests run them on PGlite.
import { z } from "zod";
import { iso, json, type Db, type Queryable } from "./db.ts";
import { isUuid } from "./auth.ts";
import type { AuthUser } from "./user-auth.ts";

export type ApiResult = { status: number; body: unknown };

const ROLE_TYPES = ["full_time", "internship", "contract", "freelance"] as const;
const LEVELS = ["student", "fresher", "junior", "mid", "senior"] as const;
export const DEFAULT_TIMEZONE = "Asia/Kolkata";
export const DEFAULT_ON_DEMAND_PER_DAY = 3;

const notFound = (what: string): ApiResult => ({ status: 404, body: { error: `${what}_not_found` } });

// ---------------------------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------------------------

async function actAs(q: Queryable, user: AuthUser) {
  await q.query(
    "select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)",
    [json({ sub: user.id, role: "authenticated", email: user.email }), user.id],
  );
  await q.query("set local role authenticated");
}

/** Run fn in one transaction as `authenticated` with the user's claims (RLS applies). */
export function withUser<T>(db: Db, user: AuthUser, fn: (q: Queryable) => Promise<T>): Promise<T> {
  return db.tx(async (q) => {
    await actAs(q, user);
    return fn(q);
  });
}

/** Service-role step inside a user transaction. Only call after ownership was checked under RLS. */
async function asService<T>(q: Queryable, user: AuthUser, fn: () => Promise<T>): Promise<T> {
  await q.query("reset role");
  // On error the transaction is aborted and rolled back, so the role is only restored on success.
  const out = await fn();
  await q.query("set local role authenticated");
  return out;
}

export function validTimezone(tz: string | null | undefined): string {
  if (!tz || tz.length > 64) return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return tz;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

/** Bootstrap the public.users row on first use (id and email from the verified JWT). */
async function ensureUser(q: Queryable, user: AuthUser, timezone?: string) {
  await q.query(
    `insert into public.users (id, email, timezone) values ($1, $2, $3) on conflict (id) do nothing`,
    [user.id, user.email, validTimezone(timezone)],
  );
}

export async function getMe(db: Db, user: AuthUser, timezone?: string): Promise<ApiResult> {
  return withUser(db, user, async (q) => {
    await ensureUser(q, user, timezone);
    const [u] = await q.query(
      "select id, email, timezone, created_at from public.users where id = $1",
      [user.id],
    );
    return { status: 200, body: { ...u, created_at: iso(u!.created_at) } };
  });
}

// ---------------------------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------------------------

const blankToNull = (v: unknown) => (typeof v === "string" && v.trim() === "" ? null : v);
const optText = (max: number) => z.preprocess(blankToNull, z.string().trim().max(max).nullable().optional());
const optUrl = z.preprocess(
  blankToNull,
  z.string().trim().max(500).url().refine((u) => /^https?:\/\//i.test(u), "must be http(s)").nullable().optional(),
);

const ProfileFields = z.object({
  name: z.string().trim().min(1).max(120),
  person_email: z.preprocess(blankToNull, z.string().trim().max(254).email().nullable().optional()),
  role_types: z.array(z.enum(ROLE_TYPES)).min(1).max(4).transform((a) => [...new Set(a)]),
  locations: z.array(z.string().trim().min(1).max(80)).min(1).max(10),
  experience_level: z.preprocess(blankToNull, z.enum(LEVELS).nullable().optional()),
  about: optText(4000),
  portfolio_url: optUrl,
  github_url: optUrl,
  linkedin_url: optUrl,
  x_handle: z.preprocess(blankToNull, z.string().trim().regex(/^@?[A-Za-z0-9_]{1,15}$/).nullable().optional()),
  skills: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
  run_days: z.array(z.number().int().min(1).max(7)).min(1).max(7).transform((a) => [...new Set(a)].sort()).optional(),
  results_ready_by: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  is_active: z.boolean().optional(),
});
type ProfileInput = z.infer<typeof ProfileFields>;
// identity_key (and any other unknown key) sent by the client is dropped, as the spec requires.
const CreateProfile = ProfileFields;
const PatchProfile = ProfileFields.partial().refine((o) => Object.keys(o).length > 0, "empty patch");

const hasIdentity = (p: Partial<ProfileInput>) =>
  Boolean(p.person_email || p.linkedin_url || p.github_url || p.portfolio_url);

const unprocessable = (issues: z.core.$ZodIssue[]): ApiResult => ({
  status: 422,
  body: { error: "invalid_profile", issues: issues.map((i) => ({ path: i.path, message: i.message })) },
});
const identityRequired: ApiResult = {
  status: 422,
  body: {
    error: "identity_required",
    message: "Add the person's email or a LinkedIn, GitHub or portfolio URL.",
  },
};

const PROFILE_COLUMNS = `p.id, p.name, p.person_email, p.identity_key, p.role_types, p.locations, p.experience_level,
  p.about, p.portfolio_url, p.github_url, p.linkedin_url, p.x_handle, p.skills, p.run_days,
  to_char(p.results_ready_by, 'HH24:MI') as results_ready_by, p.is_active, (p.resume_path is not null) as resume_uploaded,
  p.created_at, p.updated_at,
  coalesce((select array_agg(s.segment_key order by s.segment_key)
              from public.profile_segments ps join public.search_segments s on s.id = ps.segment_id
             where ps.profile_id = p.id), '{}') as segments`;

function profileOut(r: Record<string, unknown>): Record<string, unknown> {
  const segments = (r.segments as string[]) ?? [];
  return {
    ...r,
    run_days: (r.run_days as unknown[]).map(Number),
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
    segments,
    search_mode: segments.length ? "segment" : "fallback_search",
  };
}

async function readProfile(q: Queryable, id: string) {
  const [r] = await q.query(`select ${PROFILE_COLUMNS} from public.profiles p where p.id = $1`, [id]);
  return r ? profileOut(r) : null;
}

/** Server-computed identity_key for these inputs (rolekart.compute_identity_key, same as the trigger). */
async function identityKey(q: Queryable, user: AuthUser, p: Partial<ProfileInput>): Promise<string | null> {
  return asService(q, user, async () => {
    const [r] = await q.query<{ k: string | null }>(
      "select rolekart.compute_identity_key($1, $2, $3, $4) as k",
      [p.person_email ?? null, p.linkedin_url ?? null, p.github_url ?? null, p.portfolio_url ?? null],
    );
    return r?.k ?? null;
  });
}

async function conflictingProfile(q: Queryable, user: AuthUser, key: string, exceptId: string | null) {
  const [r] = await q.query<{ id: string }>(
    "select id from public.profiles where user_id = $1 and identity_key = $2 and ($3::uuid is null or id <> $3::uuid)",
    [user.id, key, exceptId],
  );
  return r?.id ?? null;
}

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "23505";

export async function createProfile(
  db: Db,
  user: AuthUser,
  raw: unknown,
  idempotencyKey: string | null,
  timezone?: string,
): Promise<ApiResult> {
  if (idempotencyKey !== null && (idempotencyKey.length < 1 || idempotencyKey.length > 200)) {
    return { status: 422, body: { error: "invalid_idempotency_key" } };
  }
  const parsed = CreateProfile.safeParse(raw);
  if (!parsed.success) return unprocessable(parsed.error.issues);
  const p = parsed.data;
  if (!hasIdentity(p)) return identityRequired;

  try {
    return await withUser(db, user, async (q) => {
      await ensureUser(q, user, timezone);
      if (idempotencyKey) {
        // Serialise concurrent retries of the same key; the second sees the first one's stored reply.
        await q.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${user.id}:${idempotencyKey}`]);
        const [prev] = await q.query<{ status_code: number; body: unknown }>(
          "select status_code, body from public.idempotency_keys where user_id = $1 and key = $2",
          [user.id, idempotencyKey],
        );
        if (prev) return { status: prev.status_code, body: prev.body, replayed: true } as ApiResult;
      }

      const key = await identityKey(q, user, p);
      const existing = key ? await conflictingProfile(q, user, key, null) : null;
      let res: ApiResult;
      if (existing) {
        res = { status: 409, body: { error: "profile_exists", profile_id: existing } };
      } else {
        const [row] = await q.query<{ id: string }>(
          `insert into public.profiles (user_id, name, person_email, identity_key, role_types, locations, experience_level,
                                        about, portfolio_url, github_url, linkedin_url, x_handle, skills, run_days,
                                        results_ready_by, is_active)
           values ($1, $2, $3, '', array(select jsonb_array_elements_text($4::text::jsonb)),
                   array(select jsonb_array_elements_text($5::text::jsonb)), $6, $7, $8, $9, $10, $11,
                   array(select jsonb_array_elements_text($12::text::jsonb)),
                   array(select (jsonb_array_elements_text($13::text::jsonb))::smallint), $14::time, $15::boolean)
           returning id`,
          [
            user.id, p.name, p.person_email ?? null, json(p.role_types), json(p.locations), p.experience_level ?? null,
            p.about ?? null, p.portfolio_url ?? null, p.github_url ?? null, p.linkedin_url ?? null,
            p.x_handle ? p.x_handle.replace(/^@/, "") : null, json(p.skills ?? []), json(p.run_days ?? [1, 3, 5]),
            p.results_ready_by ?? "07:00", p.is_active ?? true,
          ],
        );
        const out = (await readProfile(q, row!.id))!;
        res = {
          status: 201,
          body: {
            id: out.id, name: out.name, identity_key: out.identity_key, resume_uploaded: out.resume_uploaded,
            is_active: out.is_active, search_mode: out.search_mode, segments: out.segments,
          },
        };
      }
      if (idempotencyKey) {
        await q.query(
          "insert into public.idempotency_keys (user_id, key, status_code, body) values ($1, $2, $3, $4::text::jsonb)",
          [user.id, idempotencyKey, res.status, json(res.body)],
        );
      }
      return res;
    });
  } catch (e) {
    // Lost a race with a concurrent create of the same person (unique (user_id, identity_key)).
    if (isUniqueViolation(e)) return { status: 409, body: { error: "profile_exists" } };
    throw e;
  }
}

export async function listProfiles(db: Db, user: AuthUser): Promise<ApiResult> {
  return withUser(db, user, async (q) => {
    const rows = await q.query(`select ${PROFILE_COLUMNS} from public.profiles p order by p.created_at, p.id`);
    return { status: 200, body: { items: rows.map(profileOut) } };
  });
}

export async function getProfile(db: Db, user: AuthUser, id: string): Promise<ApiResult> {
  if (!isUuid(id)) return notFound("profile");
  return withUser(db, user, async (q) => {
    const p = await readProfile(q, id);
    return p ? { status: 200, body: p } : notFound("profile");
  });
}

const PATCH_SQL: Record<keyof ProfileInput, (i: number) => string> = {
  name: (i) => `$${i}`,
  person_email: (i) => `$${i}`,
  role_types: (i) => `array(select jsonb_array_elements_text($${i}::text::jsonb))`,
  locations: (i) => `array(select jsonb_array_elements_text($${i}::text::jsonb))`,
  experience_level: (i) => `$${i}`,
  about: (i) => `$${i}`,
  portfolio_url: (i) => `$${i}`,
  github_url: (i) => `$${i}`,
  linkedin_url: (i) => `$${i}`,
  x_handle: (i) => `$${i}`,
  skills: (i) => `array(select jsonb_array_elements_text($${i}::text::jsonb))`,
  run_days: (i) => `array(select (jsonb_array_elements_text($${i}::text::jsonb))::smallint)`,
  results_ready_by: (i) => `$${i}::time`,
  is_active: (i) => `$${i}::boolean`,
};

export async function patchProfile(db: Db, user: AuthUser, id: string, raw: unknown): Promise<ApiResult> {
  if (!isUuid(id)) return notFound("profile");
  const parsed = PatchProfile.safeParse(raw);
  if (!parsed.success) return unprocessable(parsed.error.issues);
  const patch = parsed.data;
  try {
    return await withUser(db, user, async (q) => {
      const [cur] = await q.query<Partial<ProfileInput>>(
        `select person_email, linkedin_url, github_url, portfolio_url from public.profiles where id = $1 for update`,
        [id],
      );
      if (!cur) return notFound("profile");
      const merged = { ...cur, ...patch };
      if (!hasIdentity(merged)) return identityRequired;
      const key = await identityKey(q, user, merged);
      const other = key ? await conflictingProfile(q, user, key, id) : null;
      if (other) return { status: 409, body: { error: "profile_exists", profile_id: other } };

      const sets: string[] = [];
      const params: unknown[] = [id];
      for (const [k, v] of Object.entries(patch) as [keyof ProfileInput, unknown][]) {
        let value: unknown = v;
        if (Array.isArray(v)) value = json(v);
        else if (k === "x_handle" && typeof v === "string") value = v.replace(/^@/, "");
        params.push(value ?? null);
        sets.push(`${k} = ${PATCH_SQL[k](params.length)}`);
      }
      await q.query(`update public.profiles set ${sets.join(", ")} where id = $1`, params);
      return { status: 200, body: await readProfile(q, id) };
    });
  } catch (e) {
    if (isUniqueViolation(e)) return { status: 409, body: { error: "profile_exists" } };
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------

const RUN_COLUMNS = `r.id, r.profile_id, r.run_type, r.run_date::text as run_date, r.status, r.search_mode, r.requested_by,
  r.dispatch_attempts, r.created_at, r.dispatched_at, r.started_at, r.finished_at, r.duration_ms, r.tool_calls,
  r.pages_fetched, r.usage_units, r.cost_estimate, r.error_code, r.error_message,
  (select count(*)::int from public.matches m where m.run_id = r.id and m.status = 'selected') as published`;

function runOut(r: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...r };
  for (const k of ["created_at", "dispatched_at", "started_at", "finished_at"]) out[k] = iso(r[k]);
  for (const k of ["usage_units", "cost_estimate"]) out[k] = r[k] == null ? null : Number(r[k]);
  return out;
}

const RunRequest = z.object({
  profile_id: z.string().refine(isUuid, "must be a uuid"),
  run_type: z.literal("on_demand").optional(),
});

export interface TriggerOptions {
  now?: Date;
  /** Ask the dispatcher to send queued runs right away instead of waiting for the next cron tick. */
  kick?: boolean;
}

export async function triggerRun(db: Db, user: AuthUser, raw: unknown, opts: TriggerOptions = {}): Promise<ApiResult> {
  const parsed = RunRequest.safeParse(raw);
  if (!parsed.success) {
    return { status: 422, body: { error: "invalid_request", issues: parsed.error.issues.map((i) => ({ path: i.path, message: i.message })) } };
  }
  const profileId = parsed.data.profile_id;
  const now = (opts.now ?? new Date()).toISOString();
  const res = await withUser(db, user, async (q): Promise<ApiResult> => {
    const [p] = await q.query<{ is_active: boolean }>("select is_active from public.profiles where id = $1", [profileId]);
    if (!p) return notFound("profile");
    if (!p.is_active) return { status: 409, body: { error: "profile_inactive" } };

    // Ownership is proven above under RLS; queueing needs the service role (functions are revoked).
    return asService(q, user, async () => {
      await q.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`runs:${user.id}`]);
      const [active] = await q.query<{ id: string }>(
        `select id from public.runs where profile_id = $1 and run_type = 'on_demand'
            and status in ('queued','dispatched','running') order by created_at desc limit 1`,
        [profileId],
      );
      if (active) return { status: 409, body: { error: "run_in_progress", run_id: active.id } };

      const [lim] = await q.query<{ limit: number; used: number }>(
        `select coalesce((select (value #>> '{}')::int from rolekart.config where key = 'on_demand_runs_per_user_per_day'), $3::int) as limit,
                (select count(*)::int from public.runs r join public.profiles p on p.id = r.profile_id
                  where p.user_id = $1 and r.run_type = 'on_demand'
                    and r.run_date = ($2::timestamptz at time zone u.timezone)::date) as used
           from public.users u where u.id = $1`,
        [user.id, now, DEFAULT_ON_DEMAND_PER_DAY],
      );
      if (lim && lim.used >= lim.limit) {
        return { status: 429, body: { error: "on_demand_limit_reached", limit: lim.limit } };
      }

      const [t] = await q.query<{ r: Record<string, unknown> }>(
        "select rolekart.trigger_run_now($1, $2::timestamptz) as r",
        [profileId, now],
      );
      const r = t!.r;
      if (r.status === "existing_active") return { status: 409, body: { error: "run_in_progress", run_id: r.run_id } };
      return {
        status: 202,
        body: {
          run_id: r.run_id,
          status: "queued",
          profile_id: profileId,
          search_mode: r.search_mode,
          waiting_on_sweeps: r.waiting_on_sweeps,
          sweep_ids: r.sweep_ids,
        },
      };
    });
  });
  if (res.status === 202 && opts.kick) {
    try {
      await db.query("select rolekart.dispatch_queued_runs()");
    } catch (e) {
      // The pg_cron dispatcher picks it up within 15 minutes anyway.
      console.log(JSON.stringify({ msg: "dispatch_kick_failed", error: e instanceof Error ? e.message : "error" }));
    }
  }
  return res;
}

export async function getRun(db: Db, user: AuthUser, id: string): Promise<ApiResult> {
  if (!isUuid(id)) return notFound("run");
  return withUser(db, user, async (q) => {
    // RLS: only match / on_demand runs of the user's own profiles are visible (never sweeps).
    const [r] = await q.query(`select ${RUN_COLUMNS} from public.runs r where r.id = $1`, [id]);
    if (!r) return notFound("run");
    const sweeps = await asService(q, user, () =>
      q.query<{ segment_key: string; status: string }>(
        `select s.segment_key, sw.status
           from public.runs me
           join public.profile_segments ps on ps.profile_id = me.profile_id
           join public.runs sw on sw.segment_id = ps.segment_id and sw.run_type = 'sweep' and sw.run_date = me.run_date
           join public.search_segments s on s.id = sw.segment_id
          where me.id = $1 order by s.segment_key`,
        [id],
      ),
    );
    return { status: 200, body: { ...runOut(r), sweeps } };
  });
}

export async function listProfileRuns(db: Db, user: AuthUser, profileId: string): Promise<ApiResult> {
  if (!isUuid(profileId)) return notFound("profile");
  return withUser(db, user, async (q) => {
    const [p] = await q.query("select id from public.profiles where id = $1", [profileId]);
    if (!p) return notFound("profile");
    const rows = await q.query(
      `select ${RUN_COLUMNS} from public.runs r where r.profile_id = $1 order by r.created_at desc, r.id limit 30`,
      [profileId],
    );
    return { status: 200, body: { items: rows.map(runOut) } };
  });
}

// ---------------------------------------------------------------------------------------------
// Matches and usage
// ---------------------------------------------------------------------------------------------

const MatchQuery = z.object({
  since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  min_match: z.coerce.number().int().min(0).max(100).optional(),
  trending: z.enum(["true", "false"]).optional(),
  is_new: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  cursor: z.string().max(64).optional(),
});

const encodeCursor = (offset: number) => Buffer.from(JSON.stringify({ o: offset })).toString("base64url");
function decodeCursor(c: string | undefined): number | null {
  if (!c) return 0;
  try {
    const o = (JSON.parse(Buffer.from(c, "base64url").toString()) as { o?: unknown }).o;
    return Number.isInteger(o) && (o as number) >= 0 ? (o as number) : null;
  } catch {
    return null;
  }
}

/**
 * Published matches (status selected) for one of the user's profiles, newest day first.
 * NEW = never seen (is_new and seen_at is null). Contacts whose status is stale or left are never
 * returned (explicit filter here, and RLS on contacts allows only active rows).
 */
export async function listMatches(db: Db, user: AuthUser, profileId: string, params: URLSearchParams): Promise<ApiResult> {
  if (!isUuid(profileId)) return notFound("profile");
  const parsed = MatchQuery.safeParse(Object.fromEntries(params));
  if (!parsed.success) return { status: 422, body: { error: "invalid_query" } };
  const f = parsed.data;
  const offset = decodeCursor(f.cursor);
  if (offset === null) return { status: 422, body: { error: "invalid_cursor" } };
  const limit = f.limit ?? 20;
  return withUser(db, user, async (q) => {
    const [p] = await q.query("select id from public.profiles where id = $1", [profileId]);
    if (!p) return notFound("profile");
    const rows = await q.query<Record<string, unknown>>(
      `select m.id, m.match_pct, (m.is_new and m.seen_at is null) as is_new, m.is_trending, m.trend_reason, m.why,
              m.matched_skills, m.missing_skills, m.skill_gap, m.rank, m.delivered_at, m.seen_at, m.run_id,
              j.title, j.job_type, j.location_text, j.pay_text, j.deadline::text as deadline, j.apply_url, j.source,
              j.link_status, j.link_checked_at, j.posted_at,
              c.id as company_id, c.name as company_name, c.website, c.linkedin_url as company_linkedin,
              c.x_handle as company_x, c.x_status
         from public.matches m
         join public.jobs j on j.id = m.job_id
         join public.companies c on c.id = j.company_id
        where m.profile_id = $1 and m.status = 'selected' and m.delivered_at is not null
          and ($2::date is null or m.delivered_at >= $2::date)
          and ($3::int is null or m.match_pct >= $3::int)
          and ($4::boolean is null or m.is_trending = $4::boolean)
          and ($5::boolean is null or (m.is_new and m.seen_at is null) = $5::boolean)
        order by m.delivered_at desc, m.rank nulls last, m.id
        limit $6 offset $7`,
      [profileId, f.since ?? null, f.min_match ?? null, f.trending ? f.trending === "true" : null,
       f.is_new ? f.is_new === "true" : null, limit + 1, offset],
    );
    const page = rows.slice(0, limit);
    const companyIds = [...new Set(page.map((r) => r.company_id as string))];
    const contacts = companyIds.length
      ? await q.query<Record<string, unknown>>(
          `select company_id, name, title, role_kind, linkedin_url, x_handle, evidence_url, confidence
             from public.contacts
            where status = 'active' and company_id = any (array(select jsonb_array_elements_text($1::text::jsonb)::uuid))
            order by case confidence when 'high' then 0 when 'medium' then 1 else 2 end, name`,
          [json(companyIds)],
        )
      : [];
    const items = page.map((r) => ({
      id: r.id,
      match_pct: r.match_pct,
      is_new: r.is_new,
      is_trending: r.is_trending,
      trend_reason: r.trend_reason,
      why: r.why,
      matched_skills: r.matched_skills,
      missing_skills: r.missing_skills,
      skill_gap: r.skill_gap,
      rank: r.rank,
      run_id: r.run_id,
      delivered_at: iso(r.delivered_at),
      seen_at: iso(r.seen_at),
      job: {
        title: r.title,
        job_type: r.job_type,
        location_text: r.location_text,
        pay_text: r.pay_text,
        deadline: r.deadline,
        apply_url: r.apply_url,
        source: r.source,
        posted_at: iso(r.posted_at),
        link_status: r.link_status,
        link_checked_at: iso(r.link_checked_at),
        may_be_closed: r.link_status !== "ok",
      },
      company: {
        name: r.company_name,
        website: r.website,
        linkedin_url: r.company_linkedin,
        x_handle: r.company_x,
        x_status: r.x_status,
        contacts: contacts
          .filter((k) => k.company_id === r.company_id)
          .slice(0, 3)
          .map(({ company_id: _c, ...k }) => k),
      },
    }));
    return {
      status: 200,
      body: { items, next_cursor: rows.length > limit ? encodeCursor(offset + limit) : null },
    };
  });
}

export async function markSeen(db: Db, user: AuthUser, matchId: string, now = new Date()): Promise<ApiResult> {
  if (!isUuid(matchId)) return notFound("match");
  return withUser(db, user, async (q) => {
    const rows = await q.query<{ id: string; seen_at: unknown }>(
      "update public.matches set seen_at = coalesce(seen_at, $2::timestamptz) where id = $1 returning id, seen_at",
      [matchId, now.toISOString()],
    );
    const r = rows[0];
    return r ? { status: 200, body: { id: r.id, is_new: false, seen_at: iso(r.seen_at) } } : notFound("match");
  });
}

export async function profileUsage(db: Db, user: AuthUser, profileId: string): Promise<ApiResult> {
  if (!isUuid(profileId)) return notFound("profile");
  return withUser(db, user, async (q) => {
    const [p] = await q.query("select id from public.profiles where id = $1", [profileId]);
    if (!p) return notFound("profile");
    const rows = await q.query<Record<string, unknown>>(
      `select week_start::text as week_start, run_type, runs::int as runs, duration_ms::bigint as duration_ms,
              tool_calls::bigint as tool_calls, pages_fetched::bigint as pages_fetched, usage_units, cost_estimate
         from public.usage_by_profile_week where profile_id = $1 order by week_start desc, run_type limit 52`,
      [profileId],
    );
    const num = (v: unknown) => (v == null ? null : Number(v));
    return {
      status: 200,
      body: {
        items: rows.map((r) => ({
          ...r,
          duration_ms: num(r.duration_ms),
          tool_calls: num(r.tool_calls),
          pages_fetched: num(r.pages_fetched),
          usage_units: num(r.usage_units),
          cost_estimate: num(r.cost_estimate),
        })),
      },
    };
  });
}
