"use client";
import { useCallback, useEffect, useState } from "react";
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

const xUrl = (h: string | null) => (h ? `https://x.com/${h.replace(/^@/, "")}` : undefined);

const URGENT_DAYS = 7;
function isUrgent(deadline: string | null): boolean {
  if (!deadline) return false;
  const t = Date.parse(deadline);
  return !Number.isNaN(t) && t - Date.now() <= URGENT_DAYS * 86_400_000;
}

export function MatchList({ profileId, reloadKey }: { profileId: string; reloadKey: number }) {
  const [items, setItems] = useState<Match[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [onlyNew, setOnlyNew] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (more?: string) => {
    const qs = new URLSearchParams({ limit: "20" });
    if (onlyNew) qs.set("is_new", "true");
    if (more) qs.set("cursor", more);
    try {
      const r = await api<{ items: Match[]; next_cursor: string | null }>(`/profiles/${profileId}/matches?${qs}`);
      setItems((old) => (more && old ? [...old, ...r.items] : r.items));
      setCursor(r.next_cursor);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load matches");
    }
  }, [profileId, onlyNew]);

  useEffect(() => { load(); }, [load, reloadKey]);

  async function seen(id: string) {
    setItems((old) => old?.map((m) => (m.id === id ? { ...m, is_new: false } : m)) ?? null);
    await api(`/matches/${id}/seen`, { method: "POST" }).catch(() => {});
  }

  return (
    <section className="matches">
      <div className="matches-head">
        <h2>Matches</h2>
        <label className="only-new mono"><input type="checkbox" checked={onlyNew} onChange={(e) => setOnlyNew(e.target.checked)} />Only new</label>
      </div>
      {error && <p className="error">{error}</p>}
      {items === null && !error && <p className="mono" style={{ marginTop: 24 }}>Loading…</p>}
      {items?.length === 0 && <p className="m-why">No matches yet. Press Run now, or wait for the next overnight run.</p>}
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
                    {m.is_trending && <span className="mono tag-trend" title={m.trend_reason ?? ""}>Trending</span>}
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
                {m.job.may_be_closed && <span className="mono urgent">Link could not be fully checked; it may be closed.</span>}
                {safeHref(m.company.linkedin_url) && <a href={safeHref(m.company.linkedin_url)} target="_blank" rel="noopener noreferrer nofollow">Company LinkedIn</a>}
                {m.company.x_handle ? <a href={xUrl(m.company.x_handle)} target="_blank" rel="noopener noreferrer nofollow">X</a> : <span className="mono">X: not found</span>}
                {m.is_new && <button className="linkbtn" onClick={() => seen(m.id)}>Mark seen</button>}
              </div>
              {m.company.contacts.length > 0 && (
                <div className="m-contacts">
                  <span className="mono">People to contact</span>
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
      {cursor && <button className="btn-outline loadmore" onClick={() => load(cursor)}>Load more</button>}
    </section>
  );
}
