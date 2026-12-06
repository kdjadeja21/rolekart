"use client";
import { useCallback, useEffect, useState } from "react";
import { cn } from "../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";
import { Button, buttonVariants } from "../ui/button.tsx";
import { Card } from "../ui/card.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { ROLE_LABELS, api, safeHref } from "./api.ts";

interface Contact { name: string; title: string | null; role_kind: string | null; linkedin_url: string | null; x_handle: string | null; evidence_url: string; confidence: string }
interface Match {
  id: string; match_pct: number; is_new: boolean; is_trending: boolean; trend_reason: string | null; why: string;
  matched_skills: string[]; missing_skills: string[]; skill_gap: { skills?: string[]; suggested_project?: string } | null;
  delivered_at: string;
  job: { title: string; job_type: string; location_text: string | null; pay_text: string | null; deadline: string | null;
         apply_url: string; source: string; link_status: string; may_be_closed: boolean };
  company: { name: string; website: string | null; linkedin_url: string | null; x_handle: string | null; x_status: string; contacts: Contact[] };
}

const EXT = { target: "_blank", rel: "noopener noreferrer nofollow" } as const;
const DAY_MS = 86_400_000;

function daysLeft(deadline: string): number | null {
  const t = Date.parse(deadline);
  return Number.isNaN(t) ? null : Math.ceil((t - Date.now()) / DAY_MS);
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "")).toUpperCase() || "?";
}

function ScoreRing({ pct }: { pct: number }) {
  const v = Math.max(0, Math.min(100, Math.round(pct)));
  return (
    <div
      role="img"
      aria-label={`Match score ${v} percent`}
      className="grid size-16 shrink-0 place-items-center rounded-full"
      style={{ background: `conic-gradient(#4338CA ${v * 3.6}deg, #E0E7FF 0deg)` }}
    >
      <div aria-hidden="true" className="grid size-[52px] place-items-center rounded-full bg-white text-sm font-bold text-ink">
        {v}%
      </div>
    </div>
  );
}

function MatchCard({ m, onSeen }: { m: Match; onSeen: (id: string) => void }) {
  const apply = safeHref(m.job.apply_url);
  const companyLi = safeHref(m.company.linkedin_url);
  const left = m.job.deadline ? daysLeft(m.job.deadline) : null;
  const urgent = left !== null && left < 7;
  const place = [m.job.location_text, ROLE_LABELS[m.job.job_type] ?? m.job.job_type].filter(Boolean).join(" · ");
  const hasSkills = m.matched_skills.length > 0 || m.missing_skills.length > 0;

  return (
    <Card className="p-0">
      <article className="space-y-3 p-5" aria-labelledby={`m-${m.id}`}>
        <div className="flex items-start gap-4">
          <ScoreRing pct={m.match_pct} />
          <div className="min-w-0 flex-1 space-y-1">
            <h3 id={`m-${m.id}`} className="m-0 flex flex-wrap items-center gap-2 text-base font-semibold text-ink">
              {m.job.title}
              {m.is_new && <Badge tone="accent">NEW</Badge>}
            </h3>
            <p className="m-0 text-sm text-slate-600">
              {m.company.name}
              {place && ` · ${place}`}
              {m.job.pay_text && <> · <strong className="font-bold text-ink">{m.job.pay_text}</strong></>}
              {m.job.deadline && (
                <> · <span className={cn(urgent && "font-semibold text-amber-800")}>Apply by {m.job.deadline}</span></>
              )}
            </p>
          </div>
        </div>

        <p className="m-0 text-sm leading-relaxed text-slate-800">{m.why}</p>

        {hasSkills && (
          <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0" aria-label="Skills">
            {m.matched_skills.map((s) => <li key={`m-${s}`}><Badge tone="matched">{s}</Badge></li>)}
            {m.missing_skills.length > 0 && <li><Badge tone="missing">Missing: {m.missing_skills.join(", ")}</Badge></li>}
          </ul>
        )}

        {m.job.may_be_closed && <p className="m-0 text-sm text-amber-900">The apply link could not be fully checked and may be closed.</p>}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {apply && (
            <a className={buttonVariants({ variant: "primary" })} href={apply} {...EXT} onClick={() => onSeen(m.id)}>
              Apply<span aria-hidden="true"> ↗</span><span className="sr-only"> (opens in new tab)</span>
            </a>
          )}
          {companyLi && (
            <a className={buttonVariants({ variant: "outline" })} href={companyLi} {...EXT}>
              Company LinkedIn<span className="sr-only"> (opens in new tab)</span>
            </a>
          )}
          {m.is_new && <Button variant="ghost" onClick={() => onSeen(m.id)}>Mark seen</Button>}
        </div>
      </article>

      {m.company.contacts.map((c, i) => {
        const li = safeHref(c.linkedin_url);
        return (
          <div key={i} className="flex flex-wrap items-center gap-3 border-t border-line bg-slate-50 px-5 py-3 last:rounded-b-2xl">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-600">Contact</span>
            <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-full bg-indigo-100 text-xs font-bold text-accent">{initials(c.name)}</span>
            <span className="min-w-0 text-sm text-ink">
              <strong className="font-semibold">{c.name}</strong>
              {c.title && <span className="text-slate-600">, {c.title}</span>}
            </span>
            {li && (
              <a className="inline-flex min-h-11 items-center text-sm font-semibold text-accent underline-offset-2 hover:underline" href={li} {...EXT}>
                LinkedIn<span className="sr-only"> profile of {c.name} (opens in new tab)</span>
              </a>
            )}
            <span className="text-xs text-slate-600 sm:ml-auto">{c.confidence} confidence</span>
          </div>
        );
      })}
    </Card>
  );
}

function MatchSkeletons() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading matches">
      {[0, 1, 2].map((i) => (
        <Card key={i} className="flex gap-4">
          <Skeleton className="size-16 shrink-0 rounded-full" />
          <div className="flex-1 space-y-3">
            <Skeleton className="h-5 w-2/3" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-4/5" />
            <div className="flex gap-2"><Skeleton className="h-6 w-16 rounded-full" /><Skeleton className="h-6 w-20 rounded-full" /></div>
            <Skeleton className="h-11 w-28 rounded-xl" />
          </div>
        </Card>
      ))}
    </div>
  );
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <Card className="py-12 text-center">
      <p className="m-0 text-base font-semibold text-ink">{title}</p>
      <p className="mx-auto mt-1 max-w-sm text-sm text-slate-600">{body}</p>
    </Card>
  );
}

type Filter = "all" | "new";

export function MatchList({ profileId, reloadKey }: { profileId: string; reloadKey: number }) {
  const [items, setItems] = useState<Match[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (more?: string) => {
    const qs = new URLSearchParams({ limit: "20" });
    if (more) qs.set("cursor", more);
    try {
      setError(null);
      const r = await api<{ items: Match[]; next_cursor: string | null }>(`/profiles/${profileId}/matches?${qs}`);
      setItems((old) => (more && old ? [...old, ...r.items] : r.items));
      setCursor(r.next_cursor);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load matches");
    }
  }, [profileId]);

  useEffect(() => { load(); }, [load, reloadKey]);

  async function seen(id: string) {
    setItems((old) => old?.map((m) => (m.id === id ? { ...m, is_new: false } : m)) ?? null);
    await api(`/matches/${id}/seen`, { method: "POST" }).catch(() => {});
  }

  const visible = items?.filter((m) => filter === "all" || m.is_new) ?? [];
  const countLabel = items ? `${items.length}${cursor ? "+" : ""}` : "…";

  return (
    <section aria-labelledby="matches-heading" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="matches-heading" className="m-0 text-xl font-bold text-ink">Matches ({countLabel})</h2>
        <div role="group" aria-label="Filter matches" className="inline-flex rounded-xl border border-line bg-white p-1">
          {(["all", "new"] as const).map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
              className={cn(
                "min-h-11 min-w-20 rounded-lg px-4 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
                filter === f ? "bg-accent text-white" : "text-slate-700 hover:bg-slate-100",
              )}
            >
              {f === "all" ? "All" : "New only"}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <Card role="alert" className="flex flex-wrap items-center justify-between gap-3 border-red-200 bg-red-50">
          <p className="m-0 text-sm text-red-800">Could not load matches: {error}</p>
          <Button variant="outline" onClick={() => load()}>Retry</Button>
        </Card>
      )}
      {items === null && !error && <MatchSkeletons />}
      {items?.length === 0 && (
        <EmptyState title="No matches yet" body="Press Run now, or wait for the next overnight run. New matches will show up here." />
      )}
      {items && items.length > 0 && visible.length === 0 && (
        <EmptyState title="All caught up" body="You have seen every match. Switch to All to review them again." />
      )}
      {visible.map((m) => <MatchCard key={m.id} m={m} onSeen={seen} />)}
      {cursor && <Button variant="outline" block onClick={() => load(cursor)}>Load more</Button>}
    </section>
  );
}
