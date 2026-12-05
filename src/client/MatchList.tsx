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
    <section>
      <div className="row">
        <h2>Matches</h2>
        <label className="check small"><input type="checkbox" checked={onlyNew} onChange={(e) => setOnlyNew(e.target.checked)} />Only new</label>
      </div>
      {error && <p className="error">{error}</p>}
      {items === null && !error && <p className="muted">Loading…</p>}
      {items?.length === 0 && <p className="muted card">No matches yet. Press Run now, or wait for the next overnight run.</p>}
      {items?.map((m) => {
        const apply = safeHref(m.job.apply_url);
        return (
          <article key={m.id} className={`card match ${m.is_new ? "is-new" : ""}`}>
            <div className="row">
              <div>
                <h3>
                  {m.job.title} {m.is_new && <span className="badge new">NEW</span>}
                  {m.is_trending && <span className="badge trend" title={m.trend_reason ?? ""}>Trending</span>}
                </h3>
                <p className="muted">
                  {m.company.name} · {ROLE_LABELS[m.job.job_type] ?? m.job.job_type}
                  {m.job.location_text ? ` · ${m.job.location_text}` : ""}{m.job.pay_text ? ` · ${m.job.pay_text}` : ""}
                  {m.job.deadline ? ` · apply by ${m.job.deadline}` : ""}
                </p>
              </div>
              <div className="pct">{m.match_pct}%</div>
            </div>
            <p>{m.why}</p>
            {(m.matched_skills.length > 0 || m.missing_skills.length > 0) && (
              <p className="small">
                {m.matched_skills.map((s) => <span key={`m-${s}`} className="chip ok">{s}</span>)}
                {m.missing_skills.map((s) => <span key={`x-${s}`} className="chip gap">{s}</span>)}
              </p>
            )}
            {m.skill_gap?.skills?.length ? (
              <p className="small muted">Gap to close: {m.skill_gap.skills.join(", ")}{m.skill_gap.suggested_project ? `. Try: ${m.skill_gap.suggested_project}` : ""}</p>
            ) : null}
            <div className="row links">
              {apply && <a className="primary-link" href={apply} target="_blank" rel="noopener noreferrer nofollow" onClick={() => seen(m.id)}>Apply ↗</a>}
              {m.job.may_be_closed && <span className="small warn">Link could not be fully checked; it may be closed.</span>}
              {safeHref(m.company.linkedin_url) && <a href={safeHref(m.company.linkedin_url)} target="_blank" rel="noopener noreferrer nofollow">Company LinkedIn</a>}
              {m.company.x_handle ? <a href={xUrl(m.company.x_handle)} target="_blank" rel="noopener noreferrer nofollow">X</a> : <span className="small muted">X: not found</span>}
              {m.is_new && <button className="link" onClick={() => seen(m.id)}>Mark seen</button>}
            </div>
            {m.company.contacts.length > 0 && (
              <div className="contacts">
                <p className="small muted">People to contact</p>
                <ul>
                  {m.company.contacts.map((c, i) => (
                    <li key={i}>
                      <strong>{c.name}</strong>{c.title ? `, ${c.title}` : ""}{" "}
                      {safeHref(c.linkedin_url) && <a href={safeHref(c.linkedin_url)} target="_blank" rel="noopener noreferrer nofollow">LinkedIn</a>}{" "}
                      {c.x_handle && <a href={xUrl(c.x_handle)} target="_blank" rel="noopener noreferrer nofollow">X</a>}{" "}
                      {safeHref(c.evidence_url) && <a className="small muted" href={safeHref(c.evidence_url)} target="_blank" rel="noopener noreferrer nofollow">source</a>}{" "}
                      <span className="small muted">({c.confidence} confidence)</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </article>
        );
      })}
      {cursor && <button onClick={() => load(cursor)}>Load more</button>}
    </section>
  );
}
