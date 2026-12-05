# RoleKart backend design

Your API owns all data. In the MVP, a shared overnight search sweep fills the global jobs table once per segment, then per-profile match runs score those jobs and write results to the DB, read via the results API and dashboard. Grok Bot is a stateless worker the API wakes for each sweep or match. Email is a later phase.

## Contents

- [Overview and flow](#overview-and-flow)
- [Data model](#data-model)
- [REST endpoints](#rest-endpoints)
  - [Profiles](#profiles)
  - [Trigger a run](#trigger-a-run)
  - [Agent: context](#agent-context)
  - [Agent: results and status](#agent-results-and-status)
  - [Reading results](#reading-results)
- [Auth and security](#auth-and-security)
- [Reliability](#reliability)
- [Scheduling](#scheduling)
- [Result JSON schema](#result-json-schema)
- [Open questions](#open-questions)
- [MVP build plan](#mvp-build-plan)
- [Future: email delivery](#future-email-delivery)
- [Changelog](#changelog)

## Overview and flow

> **Key design choices**
>
> The backend is the source of truth. In the MVP, delivery is results stored in the DB and read via the results API and dashboard; email comes later. The bot never sends email. All scheduling runs in Supabase pg_cron; Vercel hosts only the API route handlers and the dashboard. Overnight work is split: one shared search sweep per segment (normalized role type, location or remote, and broad stack family), then per-profile match runs that score already-fetched jobs and do not search again. Profiles with no segment fall back to a per-profile search. Scheduled match runs are capped at 3 per week per profile (Mon, Wed, Fri), queued around midnight local and finished by 07:00. Dedupe, NEW tags, caps, identity keys, and contact visibility are computed server-side, never trusted from the bot.

**Stack:** Supabase (Postgres, Auth, Storage, pg_cron, pg_net, Vault, and an Edge Function for dispatch). Vercel hosts only the API route handlers and the dashboard.

**Trigger:** A Supabase Edge Function, invoked by pg_cron via pg_net, POSTs a signed payload to the routine's webhook URL (URL and secret from Vault) with run_id, run_type, callback_url, and profile_id (match) or segment_id (sweep)

**Worker:** Grok Bot: a sweep crawls sources, verifies links, and upserts jobs, companies, and contacts; a match scores existing jobs (match %, why, trending, skill gap) and writes matches

**Shared search:** One search per segment per morning, not one search per profile. Expected effect: many profiles in the same segment share a single crawl.

**Cadence (MVP):** Up to 3 scheduled match runs per week per profile, Mon, Wed and Fri (run_days default {1,3,5}, configurable later). Sweeps run first around 00:00-01:30 local of the segment's region; matches follow so results are on the dashboard by 07:00.

**Delivery (MVP):** Results stored in the DB and read via the results API and dashboard. Email is a later phase.

**Sources:** Internshala, LinkedIn guest search, Wellfound, YC jobs, HN Who's Hiring

Mermaid source of the same flow, for docs and READMEs:

```mermaid
sequenceDiagram
  participant C as pg_cron (Supabase)
  participant E as Edge Function
  participant D as Supabase Postgres
  participant B as Grok Bot (routine)
  participant A as RoleKart API (Vercel)
  participant U as User (dashboard)
  C->>D: tick_queue_runs() every 15 min
  Note right of D: queue due sweeps, then matches, by local time
  C->>E: net.http_post dispatch-runs
  Note right of E: URL and auth from Vault; concurrency limit
  E->>B: POST signed webhook (run_type=sweep, segment_id)
  B->>A: GET /agent/runs/{id}/context
  A->>D: read segment + companies due for contact refresh
  A-->>B: context JSON
  Note over B: crawl sources, verify links, refresh contacts older than 30 days
  B->>A: POST /agent/runs/{id}/results (jobs, companies, contacts)
  A->>D: upsert jobs on dedupe_key, companies, contacts
  B->>A: POST status succeeded + usage
  C->>E: net.http_post dispatch-runs (matches)
  E->>B: POST signed webhook (run_type=match, profile_id)
  B->>A: GET context (profile, candidate job_ids, history)
  Note over B: score existing jobs only; do not search again
  B->>A: POST results (matches referencing job_ids)
  A->>D: validate, set is_new, upsert matches
  B->>A: POST status succeeded + usage
  A->>D: re-check selected links, pick final list
  A->>U: results on dashboard by 07:00 local
  C->>D: reap_stuck_runs() every 5 min
```

## Data model

Postgres on Supabase. All writes from the bot go through the API with the service-role key held server-side only; the bot never touches the database directly. The deliveries table is not in the MVP; it is specified under Future: email delivery.

```sql
create table users (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  timezone text not null,                       -- IANA, e.g. Asia/Kolkata
  created_at timestamptz not null default now()
);

create table profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  name text not null,                           -- "Adityasinh", "Priya (switching to PM)"
  person_email text,                            -- the job-seeker's email; may differ from users.email
  identity_key text not null,                   -- server-computed; unique per account, see below
  role_types text[] not null,                   -- subset of full_time, internship, contract, freelance
  locations text[] not null,                    -- cities and/or 'Remote'
  experience_level text,                        -- student | fresher | junior | mid | senior
  about text,                                   -- free text, for users with no links or resume
  portfolio_url text, github_url text, linkedin_url text, x_handle text,
  resume_path text,                             -- Storage object path (private bucket)
  resume_text text,                             -- extracted server-side from the PDF
  skills text[] not null default '{}',          -- user-declared
  stack_extracted jsonb,                        -- skills, projects, seniority inferred by the bot
  sources text[] not null default '{internshala,linkedin,wellfound,yc,hn}',
  run_days smallint[] not null default '{1,3,5}', -- ISO weekdays; Mon, Wed, Fri. Configurable later.
  results_ready_by time not null default '07:00', -- local 'visible from' hour; results must be stored by then
  channels text[] not null default '{dashboard}', -- email is added later; see Future: email delivery
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (run_days <> '{}' and run_days <@ '{1,2,3,4,5,6,7}'::smallint[]),
  -- identity_key must always be derivable: person_email, or a LinkedIn, GitHub, or portfolio URL.
  -- resume-only or about-only profiles must also supply person_email.
  check (person_email is not null or linkedin_url is not null
         or github_url is not null or portfolio_url is not null),
  unique (user_id, identity_key)
);
-- identity_key is computed server-side, never taken from the client:
--   lower(trim(person_email)) if person_email is set,
--   else normalized LinkedIn URL, else normalized GitHub URL, else normalized portfolio URL.
-- Normalization: lowercase, strip trailing slash and tracking query params, canonical host.

create table search_segments (
  id uuid primary key default gen_random_uuid(),
  segment_key text not null unique,             -- role_type|normalized_locations|stack_family
  role_type text not null,                      -- one of full_time, internship, contract, freelance
  locations text[] not null,                    -- cities and/or 'Remote', normalized
  is_remote boolean not null default false,
  stack_family text not null,                   -- fullstack | frontend | backend | data | mobile | other
  timezone text not null,                       -- IANA; overnight window is local to this region
  sources text[] not null default '{internshala,linkedin,wellfound,yc,hn}',
  created_at timestamptz not null default now()
);

create table profile_segments (
  profile_id uuid not null references profiles(id) on delete cascade,
  segment_id uuid not null references search_segments(id) on delete cascade,
  primary key (profile_id, segment_id)
);
-- The API upserts segments and mappings when a profile is created or its prefs/stack change.

create table runs (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid references profiles(id) on delete cascade,          -- null on sweep
  segment_id uuid references search_segments(id) on delete cascade,   -- set on sweep; optional on match
  run_type text not null check (run_type in ('sweep','match','on_demand')),
  -- sweep = shared search for one segment; match = scheduled per-profile scoring (replaces old 'daily');
  -- on_demand = user-triggered; uses today's sweep if it exists, otherwise fallback per-profile search.
  -- 'weekly' is future (email).
  run_date date not null,                       -- local date of the morning the results are for
  status text not null default 'queued'
    check (status in ('queued','dispatched','running','succeeded','failed','timed_out')),
  search_mode text check (search_mode in ('segment','fallback_search')), -- match/on_demand only
  requested_by text not null,                   -- 'cron' | 'user'
  dispatch_attempts int not null default 0,
  dispatched_at timestamptz, started_at timestamptz,
  last_heartbeat_at timestamptz, finished_at timestamptz,
  duration_ms int,                              -- set on finish: finished_at - started_at, in ms
  tool_calls int,
  pages_fetched int,
  usage_units numeric,                          -- tokens or other units the bot reports; unit is opaque
  cost_estimate numeric,                        -- nullable; filled only if reported; this design sets no prices
  error_code text, error_message text,
  schema_version text,
  stats jsonb,                                  -- found, link_checked, kept, dropped by reason
  created_at timestamptz not null default now(),
  check (
    (run_type = 'sweep' and segment_id is not null and profile_id is null) or
    (run_type in ('match','on_demand') and profile_id is not null)
  )
);
create unique index runs_one_match_per_morning on runs (profile_id, run_type, run_date)
  where run_type = 'match';
create unique index runs_one_sweep_per_morning on runs (segment_id, run_date)
  where run_type = 'sweep';

create table companies (
  id uuid primary key default gen_random_uuid(),
  company_key text not null unique,             -- website domain, else normalized name
  name text not null,
  website text,
  linkedin_url text,
  x_handle text,
  x_status text not null default 'not_found' check (x_status in ('found','not_found')),
  linkedin_checked_at timestamptz,
  x_handle_checked_at timestamptz,
  verified_at timestamptz
);

create table contacts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  name text not null,
  title text,
  role_kind text check (role_kind in ('founder','cto','recruiter','other')),
  linkedin_url text,
  x_handle text,
  evidence_url text not null,                   -- page that proves the person works there
  confidence text not null check (confidence in ('high','medium','low')),
  status text not null default 'active' check (status in ('active','stale','left')),
  last_checked_at timestamptz not null default now(),
  verified_at timestamptz not null default now(),
  check (linkedin_url is not null or x_handle is not null),
  unique (company_id, linkedin_url)
);
-- Contact refresh: if a company appears in a sweep and last_checked_at is older than
-- contact_refresh_days (server config, default 30), the bot re-checks and updates the row.
-- Fresher contacts are reused as-is. status stale or left is hidden from users.

create table jobs (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id),
  title text not null,
  job_type text not null,                       -- full_time | internship | contract | freelance
  location_text text,
  cities text[] not null default '{}',
  is_remote boolean not null default false,
  pay_text text, pay_min int, pay_max int, pay_currency text, pay_period text,
  deadline date,
  apply_url text not null,
  canonical_url text not null,                  -- tracking params stripped
  source text not null,                         -- internshala | linkedin | wellfound | yc | hn | other
  source_job_id text,
  posted_at timestamptz,
  link_status text not null default 'unverified'
    check (link_status in ('ok','closed','unverified','blocked')),
  link_checked_at timestamptz,
  dedupe_key text not null unique,              -- sha256(company_key|title_norm|location_norm|job_type)
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_sweep_id uuid references runs(id)
);

create table matches (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references profiles(id) on delete cascade,
  job_id uuid not null references jobs(id),
  run_id uuid not null references runs(id),
  status text not null default 'selected' check (status in ('selected','held','dropped')),
  drop_reason text,                             -- duplicate | closed | low_match | over_cap
  match_pct smallint not null check (match_pct between 0 and 100),
  why text not null,
  matched_skills text[] not null default '{}',
  missing_skills text[] not null default '{}',
  is_trending boolean not null default false,
  trend_reason text,
  skill_gap jsonb,                              -- {skills: [...], suggested_project: "..."}
  is_new boolean not null default true,         -- server-computed
  rank smallint,
  delivered_at timestamptz,                     -- set when published to the dashboard (the day's list)
  seen_at timestamptz,                          -- user opened it; clears the NEW tag
  created_at timestamptz not null default now(),
  unique (profile_id, job_id)                   -- the "old picks never repeat" guarantee
);

create table agent_nonces (
  nonce text primary key,
  run_id uuid not null,
  seen_at timestamptz not null default now()    -- purge rows older than the timestamp window
);

create table idempotency_keys (
  user_id uuid not null references users(id) on delete cascade,
  key text not null,
  status_code int not null,
  body jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, key)
);
```

Usage is reported on the final status call and stored on the run. Weekly totals are read from these views. Sweep usage is attributed to the segment; match and on-demand usage to the profile. This design does not allocate sweep cost across profiles and does not set a price.

```sql
-- Duration is also stored as duration_ms on finish (finished_at - started_at).
-- cost_estimate is summed only when present; this design does not set a price.

create view usage_by_profile_week as
select r.profile_id,
       date_trunc('week', r.run_date)::date as week_start,
       r.run_type,
       count(*) as runs,
       sum(r.duration_ms) as duration_ms,
       sum(r.tool_calls) as tool_calls,
       sum(r.pages_fetched) as pages_fetched,
       sum(r.usage_units) as usage_units,
       sum(r.cost_estimate) as cost_estimate
from runs r
where r.profile_id is not null
  and r.status in ('succeeded','failed','timed_out')
group by 1, 2, 3;

create view usage_by_segment_week as
select r.segment_id,
       date_trunc('week', r.run_date)::date as week_start,
       count(*) as sweeps,
       sum(r.duration_ms) as duration_ms,
       sum(r.tool_calls) as tool_calls,
       sum(r.pages_fetched) as pages_fetched,
       sum(r.usage_units) as usage_units,
       sum(r.cost_estimate) as cost_estimate
from runs r
where r.run_type = 'sweep'
  and r.status in ('succeeded','failed','timed_out')
group by 1, 2;
```

| Table | Index or constraint | Why |
| --- | --- | --- |
| profiles | index (user_id) | list a user's profiles |
| profiles | unique (user_id, identity_key) | no duplicate person under one account |
| profiles | partial index (is_active) where is_active; run_days used in the tick filter | fast cron scan of due profiles |
| search_segments | unique (segment_key) | one row per role type, locations, and stack family |
| profile_segments | primary key (profile_id, segment_id); index (segment_id) | which profiles share a sweep |
| runs | unique (profile_id, run_type, run_date) where run_type = match | one scheduled match per profile per local morning |
| runs | unique (segment_id, run_date) where run_type = sweep | one sweep per segment per local morning |
| runs | index (status, last_heartbeat_at) | reaper finds stuck runs |
| idempotency_keys | primary key (user_id, key) | retried POST /profiles are no-ops |
| jobs | unique (dedupe_key); index (canonical_url); index (company_id) | global dedupe, lookup by URL |
| matches | unique (profile_id, job_id) | an old pick can never be stored again |
| matches | index (profile_id, created_at desc); partial index (profile_id) where delivered_at is null | dashboard feed and the held pool |
| companies | unique (company_key) | one row per company, shared across profiles |
| contacts | unique (company_id, linkedin_url); index (company_id, last_checked_at) | no duplicate people; find rows due for refresh |

| Table | RLS policy |
| --- | --- |
| users, profiles, matches, profile_segments, idempotency_keys | select, insert, update, delete only where the row belongs to auth.uid() (profiles by user_id; the others through profile ownership) |
| runs | users select where profile_id belongs to them; sweep rows (profile_id is null) are service-role only |
| jobs, companies, contacts, search_segments | shared catalog: select for authenticated users, no direct writes; the API reads jobs and contacts through matches, and hides contacts whose status is stale or left |
| usage views | read through profile ownership for usage_by_profile_week; usage_by_segment_week is service-role or operator-only |
| agent_nonces | RLS on with no policies, service role only |
| Storage: resumes bucket | private; path {user_id}/{profile_id}/resume.pdf; policy allows access only when the first folder equals auth.uid() |

Resume text is personal data. Send the bot only the extracted text, capped in size, and delete the file and text when a profile is deleted. Sweep context contains no profile PII.

## REST endpoints

| Method | Path | Caller | Purpose |
| --- | --- | --- | --- |
| POST | /profiles | user | create a profile; 409 if identity_key exists; Idempotency-Key makes retries a no-op |
| GET | /profiles | user | list own profiles |
| GET | /profiles/{id} | user | read one profile |
| PATCH | /profiles/{id} | user | update prefs, links, run_days, results_ready_by, active flag; recomputes identity_key and segment mappings if inputs change |
| DELETE | /profiles/{id} | user | delete profile and cascade its data |
| POST | /profiles/{id}/resume | user | upload PDF to Storage and extract text server-side |
| POST | /runs | user | trigger an on-demand run; returns 202 with run_id and search_mode |
| GET | /runs/{id} | user | run status, timings, usage, error |
| GET | /profiles/{id}/runs | user | run history (match and on-demand only) |
| GET | /profiles/{id}/matches | user | filter by since, min_match, is_trending, is_new; cursor pagination; active contacts only |
| GET | /profiles/{id}/digest/latest | user | the latest day's selected matches for the dashboard |
| POST | /matches/{id}/seen | user | clear the NEW tag |
| GET | /agent/runs/{id}/context | bot | sweep: segment and companies to refresh; match: profile, candidate jobs, history |
| POST | /agent/runs/{id}/status | bot | running, heartbeat, succeeded or failed, plus usage on the final call |
| POST | /agent/runs/{id}/results | bot | sweep: jobs, companies, contacts; match: matches with job_ids; batched and idempotent |

### Profiles

```http
POST /profiles
Idempotency-Key: 6f2c-priya-create
{
  "name": "Priya (switching to PM)",
  "person_email": "priya@example.com",
  "role_types": ["full_time", "contract"],
  "locations": ["Bengaluru", "Remote"],
  "experience_level": "mid",
  "linkedin_url": "https://www.linkedin.com/in/priya-example",
  "about": "5 years in backend, moving into product. Open to fintech and SaaS.",
  "run_days": [1, 3, 5],
  "results_ready_by": "07:00"
}

201 Created
{ "id": "b2d0...", "name": "Priya (switching to PM)", "identity_key": "priya@example.com",
  "resume_uploaded": false, "is_active": true }

// identity_key is computed server-side and ignored if the client sends it:
//   lower(trim(person_email)) if set, else normalized LinkedIn, else GitHub, else portfolio URL.
// unique (user_id, identity_key). One account may still hold several different people.
// Resume-only or about-only profiles must also send person_email.
//
// If the same identity already exists for this user, and this is not an Idempotency-Key replay:
409 Conflict
{ "error": "profile_exists", "profile_id": "b2d0..." }
// Use PATCH /profiles/{id} to change an existing profile. POST does not overwrite it.
//
// If Idempotency-Key was already used by this user, the original status and body are returned (a no-op).

POST /profiles/b2d0.../resume          // multipart PDF, max size set server-side
201 Created
{ "resume_uploaded": true, "text_extracted": true, "chars": 5412 }
```

### Trigger a run

```http
POST /runs
Authorization: Bearer <supabase user jwt>
{ "profile_id": "b2d0...", "run_type": "on_demand" }

202 Accepted
{ "run_id": "7c1e...", "status": "queued", "profile_id": "b2d0...", "search_mode": "segment" }
429 { "error": "on_demand_limit_reached" }
409 { "error": "run_in_progress", "run_id": "5aa1..." }

// If a sweep for the profile's segments already succeeded for this run_date, search_mode is segment
// (match only). Otherwise search_mode is fallback_search.
```

Webhook body sent to the bot. run_id, run_type, and callback_url are always set. profile_id is set for match and on-demand (null on sweep). segment_id is set for sweep (optional on match). run_token and expires_at remain additions to the original four-field payload:

```json
{
  "run_id": "7c1e...",
  "profile_id": "b2d0...",
  "segment_id": null,
  "run_type": "match",
  "callback_url": "https://api.rolekart.example/agent/runs/7c1e...",
  "run_token": "<short-lived signed token, scoped to this run>",
  "expires_at": "2026-12-07T07:00:00+05:30"
}
```

### Agent: context

```http
// Sweep context — no profile PII
GET /agent/runs/aa10.../context
Authorization: Bearer <run_token>

200 OK
{
  "schema_version": "1.1",
  "run": {
    "id": "aa10...", "type": "sweep", "local_date": "2026-12-07",
    "results_ready_by": "2026-12-07T01:30:00+05:30"
  },
  "segment": {
    "id": "c3e1...",
    "segment_key": "internship|ahmedabad,gandhinagar,remote|fullstack",
    "role_type": "internship",
    "locations": ["Ahmedabad", "Gandhinagar", "Remote"],
    "is_remote": true,
    "stack_family": "fullstack",
    "sources": ["internshala", "linkedin", "wellfound", "yc", "hn"]
  },
  "contact_refresh_days": 30,
  "known_companies": [
    {
      "company_key": "tellis.com",
      "linkedin_url": "https://linkedin.com/company/...",
      "linkedin_checked_at": "2026-11-01T03:10:00Z",
      "x_handle": null, "x_handle_checked_at": null,
      "contacts": [
        { "id": "d9aa...", "name": "A. Founder", "last_checked_at": "2026-11-01T03:10:00Z",
          "status": "active", "refresh": true }
      ]
    }
  ]
}

// Match context — scores already-fetched jobs; does not search
GET /agent/runs/7c1e.../context

200 OK
{
  "schema_version": "1.1",
  "run": {
    "id": "7c1e...", "type": "match", "local_date": "2026-12-07",
    "results_ready_by": "2026-12-07T07:00:00+05:30",
    "search_mode": "segment"
  },
  "profile": {
    "id": "b2d0...",
    "name": "Adityasinh",
    "role_types": ["internship"],
    "locations": ["Ahmedabad", "Gandhinagar", "Remote"],
    "experience_level": "student",
    "links": {
      "portfolio_url": "https://portfolioadityasinh.vercel.app/",
      "github_url": null, "linkedin_url": null, "x_handle": null
    },
    "resume_text": "...capped at 20,000 chars...",
    "about": null,
    "skills": ["React", "Next.js", "Node", "Firebase"],
    "sources": ["internshala", "linkedin", "wellfound", "yc", "hn"]
  },
  "limits": { "max_roles": 5, "max_trending": 2, "min_match_pct": 50, "deadline_minutes": 40 },
  "candidate_job_ids": ["f10c...", "a22b..."],
  "jobs": [ "/* compact job records for those ids, with active contacts only */" ],
  "history": {
    "seen_dedupe_keys": ["a91f...", "03bc..."],
    "seen_apply_urls": ["https://internshala.com/..."]
  }
}

// Fallback: search_mode is "fallback_search", candidate_job_ids is empty.
// The bot searches for this profile only, then scores. Used when the profile
// has no segment, or a mapped sweep failed.
```

### Agent: results and status

```http
// Sweep results: jobs + companies + contacts (no matches)
POST /agent/runs/aa10.../results
Idempotency-Key: aa10...:1

{
  "schema_version": "1.1",
  "run_id": "aa10...",
  "kind": "sweep",
  "batch": { "seq": 1, "final": true },
  "jobs": [
    {
      "title": "Full Stack Development Intern",
      "company": {
        "name": "Meru Technosoft",
        "website": "https://merutechnosoft.com",
        "linkedin_url": "https://www.linkedin.com/company/meru-technosoft",
        "linkedin_checked_at": "2026-12-07T00:40:00Z",
        "x_handle": null, "x_status": "not_found", "x_handle_checked_at": "2026-12-07T00:40:00Z"
      },
      "job_type": "internship",
      "location_text": "Ahmedabad (on-site)",
      "cities": ["Ahmedabad"],
      "is_remote": false,
      "pay": { "text": "Rs 5,000/month", "min": 5000, "max": 5000, "currency": "INR", "period": "month" },
      "deadline": "2027-01-02",
      "apply_url": "https://internshala.com/internship/detail/...",
      "source": "internshala",
      "source_job_id": "1796293861",
      "posted_at": "2026-12-04T03:00:00Z",
      "link": { "status": "ok", "http_status": 200, "checked_at": "2026-12-07T00:41:00Z" },
      "contacts": [
        { "name": "A. Founder", "title": "Founder", "role_kind": "founder",
          "linkedin_url": "https://www.linkedin.com/in/...", "x_handle": null,
          "evidence_url": "https://merutechnosoft.com/about", "confidence": "high",
          "status": "active", "last_checked_at": "2026-12-07T00:42:00Z" }
      ]
    }
  ],
  "summary": { "sources_searched": ["internshala", "linkedin"], "candidates_found": 41,
               "link_checked": 12, "contacts_refreshed": 3, "contacts_reused": 10 }
}

200 OK
{ "batch_seq": 1, "accepted": 1, "rejected": [], "stored_job_ids": ["f10c..."] }

// Match results: matches reference job_ids from the sweep. No job bodies.
POST /agent/runs/7c1e.../results
Idempotency-Key: 7c1e...:1

{
  "schema_version": "1.1",
  "run_id": "7c1e...",
  "kind": "match",
  "batch": { "seq": 1, "final": true },
  "matches": [
    {
      "job_id": "f10c...",
      "match": {
        "match_pct": 90,
        "why": "React, Node REST APIs and MongoDB/SQL match; PHP is the only gap.",
        "matched_skills": ["React", "Node", "MongoDB"],
        "missing_skills": ["PHP"]
      },
      "trending": { "is_trending": false }
    }
  ],
  "profile_insights": { "skills": ["React", "Next.js", "Node", "Firebase", "Tailwind"] }
}

200 OK
{ "batch_seq": 1, "accepted": 1, "rejected": [], "dropped": [], "stored_match_ids": ["e41b..."] }

// Fallback (kind=fallback): include jobs (to upsert) plus matches that may use job_id
// after upsert, or apply_url / a client-side key to bind to the job in the same batch.
```

```http
POST /agent/runs/7c1e.../status
{ "state": "running" }                        // first call; also usable as a heartbeat
{ "state": "succeeded",
  "stats": { "found": 41, "kept": 7 },
  "usage": { "tool_calls": 28, "pages_fetched": 40, "usage_units": 120000, "cost_estimate": null } }
{ "state": "failed", "error_code": "sources_unreachable", "error_message": "Internshala and LinkedIn both blocked",
  "usage": { "tool_calls": 4, "pages_fetched": 2, "usage_units": 8000, "cost_estimate": null } }

200 OK
{ "run_id": "7c1e...", "status": "running" }
409 { "error": "run_closed" }                 // run already succeeded, failed or timed out

// usage is stored on the run. duration_ms is computed server-side from started_at and finished_at.
// cost_estimate is stored only if the bot (or a later process) supplies it; no price is assumed.
```

| Response | Meaning |
| --- | --- |
| 200 | batch accepted; the same batch seq with the same body replays the stored response |
| 409 batch_conflict | same seq with a different body hash |
| 409 run_closed | run already finished, timed out or failed |
| 422 | schema or rule violation, with field-level errors; the bot may fix and resend |
| 401 / 403 | bad token, token for another run, expired, bad timestamp or replayed nonce |
| 429 | too many requests for this run |

### Reading results

```http
GET /profiles/b2d0.../matches?since=2026-12-01&min_match=70&trending=false&is_new=true

200 OK
{
  "items": [
    {
      "id": "e41b...",
      "match_pct": 90,
      "is_new": true,
      "is_trending": false,
      "why": "React, Node REST APIs and MongoDB/SQL match; PHP is the only gap.",
      "job": {
        "title": "Full Stack Development Intern",
        "job_type": "internship",
        "location_text": "Ahmedabad (on-site)",
        "pay_text": "Rs 5,000/month",
        "deadline": "2027-01-02",
        "apply_url": "https://internshala.com/internship/detail/...",
        "link_status": "ok",
        "link_checked_at": "2026-12-07T08:16:00+05:30"
      },
      "company": {
        "name": "Meru Technosoft",
        "linkedin_url": "https://www.linkedin.com/company/meru-technosoft",
        "x_handle": null,
        "contacts": [
          { "name": "A. Founder", "title": "Founder", "linkedin_url": "https://www.linkedin.com/in/...",
            "x_handle": null, "evidence_url": "https://merutechnosoft.com/about", "confidence": "high" }
        ]
      }
    }
  ],
  "next_cursor": null
}
// contacts with status stale or left are omitted.
```

## Auth and security

| Hop | Mechanism | Notes |
| --- | --- | --- |
| User to API | Supabase Auth JWT, verified in each route handler | RLS enforces ownership; the API also checks profile ownership explicitly |
| pg_cron to Edge Function | pg_net net.http_post to the dispatch-runs function | function URL and bearer token are read from Vault by secret name, not written into SQL |
| Edge Function to bot | the routine's webhook URL + secret, signed payload | URL and signing secret are read from Vault inside the Edge Function; the exact header format follows whatever the routine webhook requires, confirmed when the routine is set up |
| Bot to API | run-scoped token as Bearer, minted per run | signed JWT with run_id, optional profile_id, optional segment_id, scopes (context:read, results:write, status:write) and a short expiry; useless for any other run |
| Replay protection | X-RK-Timestamp and X-RK-Nonce on every bot call | reject if the timestamp is outside a small window or the nonce is in agent_nonces; results are idempotent anyway |
| Body integrity (optional) | HMAC of the body keyed by the run token | adds tamper detection if the callback goes through anything untrusted |
| Rate limits | per user on POST /runs and POST /profiles; per run on agent endpoints | on-demand runs per user per day and a cap on batches and payload size per run; limits are product decisions, set in config |

1. The callback_url is built by the backend, never taken from the bot, and the API ignores any other host.
2. No long-lived secret lives in the bot: the run token is the only credential it holds, and it expires.
3. The context endpoint returns only the resource the token is scoped to: one profile (and its candidate jobs) for match runs, or one segment with no other users' profile data for sweep runs.
4. Everything the bot returns is untrusted input: validated with a strict schema, URLs checked, text escaped when rendered (and later when emailed).
5. Store the service-role key, the Edge Function bearer token, and the routine webhook URL and signing secret in Supabase Vault (or the API server env for the service-role key used by Vercel route handlers). They never appear in cron.schedule SQL or in client code.

## Reliability

| Concern | Design |
| --- | --- |
| Idempotency | one match per profile per local morning; one sweep per segment per local morning; results keyed by run_id plus batch seq (Idempotency-Key); jobs upsert on dedupe_key; matches unique on (profile_id, job_id); POST /profiles is a no-op on Idempotency-Key replay |
| Shared search | a sweep crawls once and upserts into the global jobs table; match runs only score candidate jobs from that morning's sweeps. If a profile has no segment, or a mapped sweep fails or times out, that profile's match uses search_mode fallback_search so the user still gets a list |
| Dispatch retries | if the webhook POST fails, the run stays queued with dispatch_attempts + 1 and retries with backoff up to a small cap, then becomes failed (dispatch_failed) |
| Timeouts | reaper every few minutes: dispatched with no running status after N1 minutes is re-dispatched once, then failed; running with no heartbeat or final batch after N2 minutes becomes timed_out. A sweep still not finished by about 01:30 local, or a match still not finished by results_ready_by (default 07:00 local), is retried once, then marked failed or timed_out. Queued runs waiting for a dispatcher slot are not timed out mid-window. N1 and N2 are initial values to tune after real runs |
| Partial results | batches are stored as they arrive; if a match times out with stored matches, they are still eligible to be published to the dashboard, and the run keeps its failed or timed_out status for visibility |
| Dedupe and NEW | server computes the key from company_key, title, location and type, plus canonical_url; anything already in matches for this profile is dropped as duplicate; is_new is true when the job was never published to the dashboard for this profile; the dashboard clears it with seen_at |
| Caps and held pool | server picks the top max_roles and max_trending by match_pct; extra valid roles are stored as held and used first on the next run, so they are never repeats because they were never published |
| Link re-check | the sweep verifies links while crawling; before publishing the day's list the API re-checks selected apply_urls (HEAD, then GET). closed is dropped; blocked or unverified (LinkedIn often refuses automated checks) is included with a may-be-closed note |
| Contacts never invented | a contact is stored only with evidence_url and a LinkedIn URL or X handle matching strict patterns; unknown means null and x_status not_found, shown as not found |
| Contact refresh | when a company appears in a sweep and its contacts (or company LinkedIn / X links) were last checked more than contact_refresh_days ago (default 30, configurable), the bot re-checks and updates them; fresher rows are reused as-is to save usage. A monthly pg_cron job flags overdue contacts as stale. status stale or left is hidden from users |
| Empty days | zero new roles is a valid success; the dashboard shows an empty day instead of padding with old picks |
| Observability | run stats, per-source counts, drop reasons, and usage (duration_ms, tool_calls, pages_fetched, usage_units, cost_estimate) stored on runs; weekly views by profile and by segment; alert on failed runs and on consecutive empty runs |

## Scheduling

All scheduling runs in Supabase with pg_cron. None of it runs on Vercel, because the Vercel free plan allows only one cron job. Vercel hosts only the API route handlers and the dashboard. Scheduled match runs are capped at 3 per week per profile: Monday, Wednesday and Friday, stored as run_days (smallint[], ISO weekdays, default {1,3,5}) and configurable later. Daily (every-weekday) runs can be a future paid upgrade. Overnight work is two phases in the profile or segment owner's timezone. Around 00:00-01:30 local of the segment's region, a 15-minute pg_cron tick queues one sweep per due segment (any segment that has at least one active profile whose run_days include today). Sweeps crawl sources, verify links, and enrich companies and contacts once. After those sweeps reach a terminal status, the tick queues a match run for each due profile. A separate dispatcher job, also on pg_cron, claims a slice of the queue (sweeps first), caps concurrency, and spreads POSTs across the 00:00-06:00 local window so runs can wait in the queue safely. Matches must be stored before results_ready_by (default 07:00 local), which is also the hour they become visible on the dashboard. run_date is the local date of that morning. Profiles with no segment, or whose sweep failed, get a fallback per-profile search instead of waiting on shared results. Outbound HTTP to the Grok Bot routine is done by a Supabase Edge Function (dispatch-runs): pg_cron calls rolekart.dispatch_queued_runs(), which uses pg_net (net.http_post) to invoke that function. The function reads the routine webhook URL and signing secret from Supabase Vault — never from SQL text — signs the payload, and POSTs it. The weekly email job is not in the MVP; see Future: email delivery.

| Job | Cadence | What it does |
| --- | --- | --- |
| tick | pg_cron every 15 minutes | on run days (default Mon, Wed, Fri), queues segment sweeps in the early window (about 00:00-01:30 local), then queues match runs once mapped sweeps have finished (or fallback_search if there is no segment or a sweep failed) |
| dispatch | pg_cron every 15 minutes | claims a slice of the queue (sweeps first), limited by in_flight_cap, and asks the dispatch-runs Edge Function (via pg_net) to POST a signed webhook for each claimed run, spread across 00:00-06:00 local |
| reap | pg_cron every 5 minutes | retries stuck dispatches once; a sweep not finished by about 01:30 local, or a match not finished by results_ready_by, is retried once, then marked failed or timed_out. Queued runs waiting for a slot are left alone mid-window |
| contact-refresh | pg_cron monthly | flags contacts (and company LinkedIn / X links) whose last_checked_at is older than contact_refresh_days (default 30) as stale, so they are hidden from users until the next sweep re-checks them |
| publish | on match success in the API | when the bot POSTs results, the Vercel API re-checks links, picks the final list, and marks delivered_at so matches appear on the dashboard by results_ready_by |
| cleanup | pg_cron nightly | purge old agent_nonces and expired idempotency_keys; optional retention for old jobs |

```sql
-- Overnight fan-out, two phases. Tick every 15 minutes.
-- run_date is the local morning the results are for. Unique indexes make this safe to run often.

-- 1) Queue a sweep for each segment that has at least one due, active profile.
--    Early window: about 00:00-01:30 in the segment's timezone.
insert into runs (segment_id, run_type, run_date, requested_by)
select s.id, 'sweep', (now() at time zone s.timezone)::date, 'cron'
from search_segments s
where exists (
  select 1 from profile_segments ps
  join profiles p on p.id = ps.profile_id
  join users u on u.id = p.user_id
  where ps.segment_id = s.id
    and p.is_active
    and extract(isodow from now() at time zone s.timezone) = any (p.run_days)
)
  and (now() at time zone s.timezone)::time < time '01:30'
on conflict do nothing;

-- 2) Queue match runs after the profile's mapped sweeps have succeeded.
--    If the profile has no segments, or a mapped sweep failed/timed out, search_mode = fallback_search.
insert into runs (profile_id, run_type, run_date, search_mode, requested_by)
select p.id, 'match', (now() at time zone u.timezone)::date,
       case
         when not exists (select 1 from profile_segments ps where ps.profile_id = p.id) then 'fallback_search'
         when exists (
           select 1 from profile_segments ps
           join runs sw on sw.segment_id = ps.segment_id and sw.run_type = 'sweep'
            and sw.run_date = (now() at time zone u.timezone)::date
           where ps.profile_id = p.id and sw.status in ('failed','timed_out')
         ) then 'fallback_search'
         else 'segment'
       end,
       'cron'
from profiles p
join users u on u.id = p.user_id
where p.is_active
  and extract(isodow from now() at time zone u.timezone) = any (p.run_days)
  and (now() at time zone u.timezone)::time < p.results_ready_by
  and (
    not exists (select 1 from profile_segments ps where ps.profile_id = p.id)
    or not exists (
      select 1 from profile_segments ps
      where ps.profile_id = p.id
        and not exists (
          select 1 from runs sw
          where sw.segment_id = ps.segment_id and sw.run_type = 'sweep'
            and sw.run_date = (now() at time zone u.timezone)::date
            and sw.status in ('succeeded','failed','timed_out')
        )
    )
  )
on conflict do nothing;

-- Dispatcher claim (used by rolekart.dispatch_queued_runs):
-- prioritize queued sweeps in the early window, then matches.
-- in_flight_cap is the routine's parallel limit. :batch is sized so dispatch is
-- spread across 00:00-06:00 local rather than all at once. Queued runs wait safely.
select id from runs
where status = 'queued'
order by case run_type when 'sweep' then 0 else 1 end, created_at
limit :batch
for update skip locked;
```

Jobs are registered with cron.schedule. Dispatch uses pg_net to call the Edge Function; secrets are read from Vault by name and never appear in this SQL.

```sql
-- All schedules run in UTC. Tick and dispatch SQL then filter by each
-- profile or segment's local time. Secret values live in Supabase Vault
-- and are read by name; they never appear in this SQL.
-- The Vercel free plan allows only one cron job, so none of this runs on Vercel.

select cron.schedule(
  'rolekart-tick',
  '*/15 * * * *',
  $$select rolekart.tick_queue_runs()$$
);

select cron.schedule(
  'rolekart-dispatch',
  '*/15 * * * *',
  $$select rolekart.dispatch_queued_runs()$$
);

select cron.schedule(
  'rolekart-reap',
  '*/5 * * * *',
  $$select rolekart.reap_stuck_runs()$$
);

select cron.schedule(
  'rolekart-cleanup',
  '15 3 * * *',
  $$select rolekart.cleanup_old_rows()$$
);

select cron.schedule(
  'rolekart-contact-refresh',
  '0 2 1 * *',
  $$select rolekart.flag_stale_contacts()$$
);

-- rolekart.dispatch_queued_runs() claims a slice of the queue (SQL above),
-- then invokes the dispatch-runs Edge Function with pg_net.
-- The Edge Function reads the Grok Bot routine webhook URL and signing
-- secret from Vault, signs the payload, and POSTs to the routine.
create or replace function rolekart.dispatch_queued_runs()
returns void
language plpgsql
security definer
as $$
declare
  fn_url text;
  fn_auth text;
begin
  select decrypted_secret into fn_url
    from vault.decrypted_secrets where name = 'rolekart_dispatch_fn_url';
  select decrypted_secret into fn_auth
    from vault.decrypted_secrets where name = 'rolekart_dispatch_fn_auth';
  perform net.http_post(
    url := fn_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || fn_auth
    ),
    body := jsonb_build_object('action', 'dispatch')
  );
end;
$$;

-- rolekart.flag_stale_contacts() sets status = stale (and is hidden from users)
-- when last_checked_at is older than contact_refresh_days (default 30).
-- Those contacts are re-checked on the next sweep that includes the company.
```

## Result JSON schema

Strict and versioned at 1.1 (bumped from 1.0 when results were split by kind). Unknown fields and unknown schema_version are rejected with 422. A change that adds optional fields keeps the major version; anything else bumps it, and the context response tells the bot which version to emit. kind=sweep returns jobs, companies, and contacts; kind=match returns matches that reference job_ids; kind=fallback returns both, for profiles that cannot use a shared sweep.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "rolekart-results-1.1",
  "type": "object",
  "additionalProperties": false,
  "required": ["schema_version", "run_id", "kind", "batch"],
  "properties": {
    "schema_version": { "const": "1.1" },
    "run_id": { "type": "string", "format": "uuid" },
    "kind": { "enum": ["sweep", "match", "fallback"] },
    "batch": {
      "type": "object", "additionalProperties": false, "required": ["seq", "final"],
      "properties": { "seq": { "type": "integer", "minimum": 1 }, "final": { "type": "boolean" } }
    },
    "jobs": { "type": "array", "maxItems": 50, "items": { "$ref": "#/$defs/job" } },
    "matches": { "type": "array", "maxItems": 50, "items": { "$ref": "#/$defs/match_item" } },
    "profile_insights": {
      "type": "object", "additionalProperties": false,
      "properties": { "skills": { "type": "array", "items": { "type": "string" }, "maxItems": 60 } }
    },
    "summary": {
      "type": "object", "additionalProperties": false,
      "properties": {
        "sources_searched": { "type": "array", "items": { "type": "string" } },
        "candidates_found": { "type": "integer", "minimum": 0 },
        "link_checked": { "type": "integer", "minimum": 0 },
        "contacts_refreshed": { "type": "integer", "minimum": 0 },
        "contacts_reused": { "type": "integer", "minimum": 0 }
      }
    }
  },
  "allOf": [
    { "if": { "properties": { "kind": { "const": "sweep" } } },
      "then": { "required": ["jobs"] } },
    { "if": { "properties": { "kind": { "const": "match" } } },
      "then": { "required": ["matches"] } },
    { "if": { "properties": { "kind": { "const": "fallback" } } },
      "then": { "required": ["jobs", "matches"] } }
  ],
  "$defs": {
    "match_item": {
      "type": "object", "additionalProperties": false,
      "required": ["match", "trending"],
      "properties": {
        "job_id": { "type": "string", "format": "uuid" },
        "apply_url": { "type": "string", "format": "uri" },
        "match": {
          "type": "object", "additionalProperties": false, "required": ["match_pct", "why"],
          "properties": {
            "match_pct": { "type": "integer", "minimum": 0, "maximum": 100 },
            "why": { "type": "string", "minLength": 1, "maxLength": 400 },
            "matched_skills": { "type": "array", "items": { "type": "string" } },
            "missing_skills": { "type": "array", "items": { "type": "string" } }
          }
        },
        "trending": {
          "type": "object", "additionalProperties": false, "required": ["is_trending"],
          "properties": {
            "is_trending": { "type": "boolean" },
            "trend_reason": { "type": "string", "maxLength": 300 },
            "skill_gap": {
              "type": "object", "additionalProperties": false, "required": ["skills"],
              "properties": {
                "skills": { "type": "array", "items": { "type": "string" }, "minItems": 1 },
                "suggested_project": { "type": "string", "maxLength": 200 }
              }
            }
          },
          "if": { "properties": { "is_trending": { "const": true } } },
          "then": { "required": ["trend_reason", "skill_gap"] }
        }
      },
      "anyOf": [
        { "required": ["job_id"] },
        { "required": ["apply_url"] }
      ]
    },
    "job": {
      "type": "object", "additionalProperties": false,
      "required": ["title", "company", "job_type", "apply_url", "source", "link"],
      "properties": {
        "title": { "type": "string" },
        "company": {
          "type": "object", "additionalProperties": false, "required": ["name", "x_status"],
          "properties": {
            "name": { "type": "string" },
            "website": { "type": ["string", "null"], "format": "uri" },
            "linkedin_url": { "type": ["string", "null"], "pattern": "^https://([a-z]+\\.)?linkedin\\.com/company/" },
            "linkedin_checked_at": { "type": ["string", "null"], "format": "date-time" },
            "x_handle": { "type": ["string", "null"], "pattern": "^[A-Za-z0-9_]{1,15}$" },
            "x_handle_checked_at": { "type": ["string", "null"], "format": "date-time" },
            "x_status": { "enum": ["found", "not_found"] }
          }
        },
        "job_type": { "enum": ["full_time", "internship", "contract", "freelance"] },
        "location_text": { "type": ["string", "null"] },
        "cities": { "type": "array", "items": { "type": "string" } },
        "is_remote": { "type": "boolean" },
        "pay": {
          "type": ["object", "null"],
          "properties": {
            "text": { "type": "string" }, "min": { "type": ["integer", "null"] }, "max": { "type": ["integer", "null"] },
            "currency": { "type": ["string", "null"] }, "period": { "enum": ["month", "year", "hour", "project", null] }
          }
        },
        "deadline": { "type": ["string", "null"], "format": "date" },
        "apply_url": { "type": "string", "format": "uri" },
        "source": { "enum": ["internshala", "linkedin", "wellfound", "yc", "hn", "company_site", "other"] },
        "source_job_id": { "type": ["string", "null"] },
        "posted_at": { "type": ["string", "null"], "format": "date-time" },
        "link": {
          "type": "object", "additionalProperties": false, "required": ["status", "checked_at"],
          "properties": {
            "status": { "enum": ["ok", "closed", "unverified", "blocked"] },
            "http_status": { "type": ["integer", "null"] },
            "checked_at": { "type": "string", "format": "date-time" }
          }
        },
        "contacts": { "type": "array", "maxItems": 2, "items": { "$ref": "#/$defs/contact" } }
      }
    },
    "contact": {
      "type": "object", "additionalProperties": false,
      "required": ["name", "role_kind", "evidence_url", "confidence"],
      "properties": {
        "name": { "type": "string" },
        "title": { "type": ["string", "null"] },
        "role_kind": { "enum": ["founder", "cto", "recruiter", "other"] },
        "linkedin_url": { "type": ["string", "null"], "pattern": "^https://([a-z]+\\.)?linkedin\\.com/in/" },
        "x_handle": { "type": ["string", "null"], "pattern": "^[A-Za-z0-9_]{1,15}$" },
        "evidence_url": { "type": "string", "format": "uri" },
        "confidence": { "enum": ["high", "medium", "low"] },
        "status": { "enum": ["active", "stale", "left"] },
        "last_checked_at": { "type": ["string", "null"], "format": "date-time" }
      },
      "anyOf": [
        { "required": ["linkedin_url"], "properties": { "linkedin_url": { "type": "string" } } },
        { "required": ["x_handle"], "properties": { "x_handle": { "type": "string" } } }
      ]
    }
  }
}
```

```ts
// Server-side validation (zod), generated from the same schema file (v1.1)
const ResultsV11 = z.discriminatedUnion("kind", [SweepV11, MatchV11, FallbackV11]);

// Rules JSON Schema cannot express, enforced in code
// 1. contacts[].evidence_url host must not be linkedin.com/x.com search or feed pages
// 2. a contact needs linkedin_url or x_handle, and evidence_url, or the whole contact is rejected
// 3. link.status = 'closed' jobs are stored as dropped (reason closed), never published
// 4. apply_url is canonicalized (tracking params stripped) before the dedupe key is computed
// 5. kind=match must reference job_ids that exist (usually from today's sweep); unknown ids are rejected
// 6. contacts with last_checked_at within contact_refresh_days (default 30) should not be re-fetched; the server reuses them even if the bot omits them
// 7. identity_key is computed server-side and cannot be set by the client
```

## Open questions

1. Confirm per-run duration and the routine's parallel limit, then set the dispatcher concurrency. The overnight queue means runs can wait safely, so webhook concurrency matters less than finishing sweeps by about 01:30 local and all due match runs before results_ready_by. Also confirm the exact webhook auth header format and payload size limit.
2. Where should the bot's run token be read from: inside the webhook payload (proposed here), or a fixed secret held by the routine?
3. One routine for both sweep and match runs, or separate routines? And one routine later when weekly runs are added?
4. How are stack families defined, and when is a new search segment created: automatically from a profile's prefs, or from a curated list?
5. How many on-demand runs per user per day, and is there any paid tier? This design makes no pricing assumptions.
6. Resume handling: is text extraction on upload enough, or should the bot also see the original PDF?
7. What counts as the right match threshold and caps by role type (internships versus senior roles)?
8. Retention: how long to keep jobs and matches, and what happens to history when a profile is deleted?
9. Do users need to edit or correct contacts and X handles, for example a report-wrong-contact button?

## MVP build plan

1. **Phase 0: contract and spike.** Freeze the v1.1 result schema and the sweep and match context shapes. Create the webhook routine and fire it by hand with a fixture sweep, then a fixture match; the bot reads a mock context endpoint and posts a sample result of each kind. Then trigger 10 test profiles overnight, confirm that profiles in the same segment share one sweep, and that all match runs finish before 07:00.
2. **Phase 1: core API and data.** Supabase project, tables for users, profiles (including person_email, identity_key, unique (user_id, identity_key)), search_segments, profile_segments, runs (sweep and match, usage columns), jobs, companies, contacts, matches, idempotency_keys, with RLS. Profile POST with 409 and Idempotency-Key, PATCH, POST /runs, run-token minting, agent context, status (with usage) and results endpoints with validation and dedupe. Usage views.
3. **Phase 2: end-to-end on-demand.** Dispatcher, reaper, link re-check, and a minimal dashboard showing matches with NEW tags and only active contacts. Test with Adityasinh's profile and two more, including a shared-segment case and a fallback_search case.
4. **Phase 3: scheduling and dashboard publish.** Register pg_cron jobs for tick, dispatch, reap, cleanup, and monthly contact-refresh. Add the dispatch-runs Edge Function, with the routine webhook URL and signing secret in Supabase Vault (pg_cron invokes the function through pg_net). Timezone-aware Mon/Wed/Fri two-phase overnight fan-out (sweeps about 00:00-01:30 local, matches dispatched through 00:00-06:00, results stored by 07:00). Re-check links and publish selected matches to the dashboard via the results API.
5. **Phase 4: contacts, X, and refresh.** Companies and contacts with evidence URLs, confidence, not-found handling, last_checked_at, and status. Re-check when a company appears in a sweep and contacts or social links are older than 30 days; reuse fresher rows; hide stale and left contacts in the UI. A monthly pg_cron job flags contacts last checked more than 30 days ago as stale.
6. **Phase 5: hardening.** Rate limits, alerts on failed or empty runs, resume upload with text extraction, data deletion flow, usage reporting, load check with many profiles sharing a few segments.

## Future: email delivery

Not in the MVP. When email is added, the backend still owns delivery; the bot never sends email. A Monday recap is composed from already stored matches and sent through a provider such as Resend, from a Supabase Edge Function invoked by pg_cron (not Vercel). The Resend API key is stored in Vault.

**Recipients:** Per-profile recipient_email, which can be someone other than the account owner (for example a friend). bcc_emails typically includes the owner.

**Monday recap:** Matches from the last 7 days with match_pct strictly greater than min_match_pct (column default 70, so 70 is excluded), plus trending roles.

**Provider:** A transactional email provider such as Resend. Tracked in the deliveries table.

**Optional weekly run:** A weekly run_type can refresh contacts and re-check links before the email is composed. The email itself never needs the bot.

```sql
-- Future additions to profiles (not in the MVP schema)
alter table profiles
  add column recipient_email text,              -- if set, email is on for this profile; may be a friend, not the owner
  add column bcc_emails text[] not null default '{}',  -- typically the account owner's email
  add column min_match_pct smallint not null default 70
    check (min_match_pct between 0 and 100);    -- recap includes match_pct > min_match_pct (strictly greater)
-- channels may then include 'email' in addition to 'dashboard'

-- Future: widen run_type to include 'weekly' (optional pre-email refresh of contacts and links)
alter table runs drop constraint runs_run_type_check;
alter table runs add check (run_type in ('sweep','match','weekly','on_demand'));

create table deliveries (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references profiles(id) on delete cascade,
  run_id uuid references runs(id),
  kind text not null check (kind in ('daily','weekly')),
  channel text not null check (channel in ('dashboard','email')),
  local_date date not null,
  status text not null default 'pending' check (status in ('pending','sent','failed','skipped')),
  match_ids uuid[] not null default '{}',
  provider_message_id text,
  error text,
  sent_at timestamptz,
  unique (profile_id, kind, channel, local_date)  -- one send per day, even on retry
);

-- weekly recap job: pg_cron hourly; the function only sends when local time is Monday >= 09:00.
-- It uses net.http_post to the send-weekly-email Edge Function. The Resend API key is in Vault.
-- optional: insert a weekly run to refresh contacts and re-check links first
-- the email itself never needs the bot

-- select cron.schedule(
--   'rolekart-weekly-email',
--   '0 * * * *',
--   $$select rolekart.queue_weekly_emails()$$
-- );
```

| Addition | Detail |
| --- | --- |
| profiles.recipient_email | If set, email is on for that profile. May be a friend's address, not the account owner's. |
| profiles.bcc_emails | Array; typically the account owner's email when the recipient is someone else. |
| profiles.min_match_pct | Default 70. The recap includes only matches where match_pct > min_match_pct, plus trending roles. This is separate from the bot's search floor in context limits. |
| profiles.channels | May include email in addition to dashboard. |
| runs.run_type | Widen the check to include weekly, alongside sweep, match, and on_demand. |
| deliveries | Idempotent sends: unique on (profile_id, kind, channel, local_date). RLS: access through profile ownership, same as matches. |
| rolekart-weekly-email | pg_cron hourly job plus a send-weekly-email Edge Function (via pg_net). Sends when a profile's local time is Monday, 9 AM or later. Resend API key is in Vault. |

1. **Future phase: Monday email.** Add recipient_email, bcc_emails, and min_match_pct to profiles; create the deliveries table; register a pg_cron hourly job and a send-weekly-email Edge Function (Resend API key in Vault) to send the recap when local time is Monday, 9 AM or later, over stored matches (match_pct strictly above the profile threshold, plus trending); Resend templates; delivery tracking.

## Changelog

5 Dec 2026 — Shared search (one sweep per segment, then per-profile match runs that do not search again; fallback per-profile search when needed). Usage fields on runs (duration_ms, tool_calls, pages_fetched, usage_units, cost_estimate) plus weekly views by profile and by segment, with no prices assumed. Contact refresh after 30 days (configurable), reuse fresher contacts, hide stale or left. Profile identity_key uniqueness per account (from person_email, else LinkedIn, GitHub, or portfolio URL); POST /profiles returns 409 when the identity exists, and an Idempotency-Key header makes retried creates no-ops.

5 Dec 2026 — Scheduling moved to Supabase pg_cron because the Vercel free plan limits cron. Tick, dispatch, reap, monthly contact-refresh, and cleanup all run in Supabase; a Vault-backed Edge Function (invoked with pg_net) POSTs the signed Grok Bot webhook. Vercel hosts only the API route handlers and the dashboard. The future Monday email job is also pg_cron plus an Edge Function.
