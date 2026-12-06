"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ROLE_LABELS, api, matchesEmptyCopy, safeHref } from "./api.ts";

interface Contact { name: string; title: string | null; role_kind: string | null; linkedin_url: string | null; x_handle: string | null; evidence_url: string; confidence: string }
interface Match {
  id: string; match_pct: number; is_new: boolean; is_trending: boolean; trend_reason: string | null; why: string;
  matched_skills: string[]; missing_skills: string[]; skill_gap: { skills?: string[]; suggested_project?: string } | null;
  delivered_at: string;
  job: { title: string; job_type: string; location_text: string | null; pay_text: string | null; deadline: string | null;
         apply_url: string; source: string; link_status: string; may_be_closed: boolean };
  company: { name: string; website: string | null; linkedin_url: string | null; x_handle: string | null; x_status: string; contacts: Contact[] };
}

const xUrl = (h: string | null) => (h ? `https://x.com/${h.replace(/^@/, "")}` : undefined);

const PAGE_SIZE = 20;
const URGENT_DAYS = 7;
function isUrgent(deadline: string | null): boolean {
  if (!deadline) return false;
  const t = Date.parse(deadline);
  return !Number.isNaN(t) && t - Date.now() <= URGENT_DAYS * 86_400_000;
}

function isAbort(e: unknown): boolean {
  return (e instanceof DOMException || e instanceof Error) && e.name === "AbortError";
}

export function MatchList({ profileId, reloadKey }: { profileId: string; reloadKey: number }) {
  const [items, setItems] = useState<Match[] | null>(null);
  const [page, setPage] = useState(0);
  const [pageCursors, setPageCursors] = useState<(string | null)[]>([null]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [onlyNew, setOnlyNew] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (cursor: string | null) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const qs = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (onlyNew) qs.set("is_new", "true");
    if (cursor) qs.set("cursor", cursor);
    setLoading(true);
    try {
      const r = await api<{ items: Match[]; next_cursor: string | null }>(`/profiles/${profileId}/matches?${qs}`, { signal: ac.signal });
      if (ac.signal.aborted) return;
      setItems(r.items);
      setNextCursor(r.next_cursor);
      setError(null);
    } catch (e) {
      if (isAbort(e) || ac.signal.aborted) return;
      setError(e instanceof Error ? e.message : "Could not load matches");
    } finally {
      if (!ac.signal.aborted) setLoading(false);
    }
  }, [profileId, onlyNew]);

  useEffect(() => {
    setPage(0);
    setPageCursors([null]);
    load(null);
    return () => abortRef.current?.abort();
  }, [load, reloadKey]);

  function goTo(target: number, cursor: string | null) {
    setPage(target);
    load(cursor);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  function older() {
    if (!nextCursor) return;
    setPageCursors((c) => [...c.slice(0, page + 1), nextCursor]);
    goTo(page + 1, nextCursor);
  }
  function newer() {
    if (page > 0) goTo(page - 1, pageCursors[page - 1] ?? null);
  }

  async function seen(id: string) {
    setItems((old) => old?.map((m) => (m.id === id ? { ...m, is_new: false } : m)) ?? null);
    await api(`/matches/${id}/seen`, { method: "POST" }).catch(() => {});
  }

  return (
    <section className="matches" aria-busy={loading}>
      <div className="matches-head">
        <h2>Matches</h2>
        <label className="only-new kicker"><input type="checkbox" checked={onlyNew} onChange={(e) => setOnlyNew(e.target.checked)} />Only new</label>
      </div>
      {error && <p className="error">{error}</p>}
      {items === null && !error && (
        <div>
          <p className="sr-only">Loading matches…</p>
          <span className="skel skel-match" />
          <span className="skel skel-match" />
        </div>
      )}
      {items?.length === 0 && <p className="m-why">{matchesEmptyCopy(onlyNew)}</p>}
      {items?.map((m) => {
        const apply = safeHref(m.job.apply_url);
        const pct = Math.max(0, Math.min(100, m.match_pct));
        const urgent = isUrgent(m.job.deadline);
        const meta = [m.company.name, ROLE_LABELS[m.job.job_type] ?? m.job.job_type, m.job.location_text].filter(Boolean).join(" / ");
        return (
          <article key={m.id} className="m">
            <div className="m-score">
              <div className="m-num">{m.match_pct}<span>%</span></div>
              <div className="m-bar" role="img" aria-label={`${m.match_pct}% match`}><i style={{ width: `${pct}%` }} /></div>
            </div>
            <div>
              <div className="m-top">
                <div>
                  <h3>
                    {m.job.title}
                    {m.is_new && <span className="tag-new">NEW</span>}
                    {m.is_trending && <span className="kicker tag-trend" title={m.trend_reason ?? ""}>Trending</span>}
                  </h3>
                  <p className="mono m-meta">
                    {meta}
                    {m.job.deadline && <> / <span className={urgent ? "urgent" : undefined}>apply by {m.job.deadline}</span></>}
                  </p>
                </div>
                {m.job.pay_text && <div className="m-pay">{m.job.pay_text}</div>}
              </div>
              <p className="m-why">{m.why}</p>
              {(m.matched_skills.length > 0 || m.missing_skills.length > 0) && (
                <p className="m-skills">
                  {m.matched_skills.map((s) => <span key={`m-${s}`}>{s}</span>)}
                  {m.missing_skills.map((s) => <span key={`x-${s}`} className="gap">{s}</span>)}
                </p>
              )}
              {m.skill_gap?.skills?.length ? (
                <p className="m-gap">Gap to close: {m.skill_gap.skills.join(", ")}{m.skill_gap.suggested_project ? `. Try: ${m.skill_gap.suggested_project}` : ""}</p>
              ) : null}
              <div className="m-links">
                {apply && <a className="apply" href={apply} target="_blank" rel="noopener noreferrer nofollow" onClick={() => seen(m.id)}>Apply ↗</a>}
                {m.job.may_be_closed && <span className="urgent">Link could not be fully checked; it may be closed.</span>}
                {safeHref(m.company.linkedin_url) && <a href={safeHref(m.company.linkedin_url)} target="_blank" rel="noopener noreferrer nofollow">Company LinkedIn</a>}
                {m.company.x_handle ? <a href={xUrl(m.company.x_handle)} target="_blank" rel="noopener noreferrer nofollow">X</a> : null}
                {m.is_new && <button className="linkbtn" onClick={() => seen(m.id)}>Mark seen</button>}
              </div>
              {m.company.contacts.length > 0 && (
                <div className="m-contacts">
                  <span className="kicker">People to contact</span>
                  <ul>
                    {m.company.contacts.map((c, i) => (
                      <li key={i}>
                        <strong>{c.name}</strong>{c.title ? `, ${c.title}` : ""}{" "}
                        {safeHref(c.linkedin_url) && <a href={safeHref(c.linkedin_url)} target="_blank" rel="noopener noreferrer nofollow">LinkedIn</a>}{" "}
                        {c.x_handle && <a href={xUrl(c.x_handle)} target="_blank" rel="noopener noreferrer nofollow">X</a>}{" "}
                        {safeHref(c.evidence_url) && <a className="mono" href={safeHref(c.evidence_url)} target="_blank" rel="noopener noreferrer nofollow">source</a>}{" "}
                        <span className="mono">({c.confidence} confidence)</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </article>
        );
      })}
      {(page > 0 || nextCursor) && (
        <nav className="pager" aria-label="Matches pages">
          <button className="btn-outline" onClick={newer} disabled={page === 0 || loading}>← Newer</button>
          <span className="mono">Page {page + 1}</span>
          <button className="btn-outline" onClick={older} disabled={!nextCursor || loading}>Older →</button>
        </nav>
      )}
    </section>
  );
}
