"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { DAY_LABELS, ROLE_LABELS, api, formatSearchLabel } from "../../../../src/client/api.ts";
import { MatchList } from "../../../../src/client/MatchList.tsx";
import { ProfileForm, type Profile } from "../../../../src/client/ProfileForm.tsx";
import { RunPanel } from "../../../../src/client/RunPanel.tsx";

export default function ProfilePage() {
  const { id } = useParams<{ id: string }>();
  const [p, setP] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const load = useCallback(() => {
    api<Profile>(`/profiles/${id}`).then(setP).catch((e) => setError(e.status === 404 ? "Profile not found." : e.message));
  }, [id]);
  useEffect(load, [load]);
  const onFinished = useCallback(() => setReloadKey((k) => k + 1), []);

  if (error) return <p className="error">{error} <Link href="/dashboard">Back</Link></p>;
  if (!p) {
    return (
      <div aria-busy="true">
        <p className="sr-only">Loading profile…</p>
        <span className="skel skel-title" />
        <span className="skel skel-line" />
        <span className="skel skel-line" style={{ maxWidth: "36ch" }} />
        <span className="skel skel-row" style={{ marginTop: 32 }} />
      </div>
    );
  }
  const meta = [p.role_types.map((r) => ROLE_LABELS[r] ?? r).join(", "), p.experience_level, p.locations.join(" + ")].filter(Boolean).join(" / ");
  return (
    <>
      <section className="hero">
        <Link href="/dashboard" className="kicker">← All profiles</Link>
        <div className="hero-row">
          <h1>{p.name}</h1>
          <button className="btn-outline" onClick={() => setEditing(!editing)}>{editing ? "Close" : "Edit"}</button>
        </div>
        <span className="mono">{meta}{!p.is_active ? " / Paused" : ""}</span>
      </section>
      {editing ? (
        <ProfileForm key={p.id} initial={p} onSaved={() => { setEditing(false); load(); }} />
      ) : (
        <section className="spec">
          <div className="spec-cell">
            <span className="kicker">Skills</span>
            <p>{p.skills.join(", ") || "None yet"}</p>
          </div>
          <div className="spec-cell">
            <span className="kicker">Overnight runs</span>
            <p>{p.run_days.map((d) => DAY_LABELS[d - 1]).join(", ")}, ready by {p.results_ready_by}</p>
          </div>
          <div className="spec-cell">
            <span className="kicker">Search</span>
            <p>{formatSearchLabel(p.search_mode, p.segments)}</p>
          </div>
        </section>
      )}
      <RunPanel profileId={p.id} active={p.is_active} onFinished={onFinished} />
      <MatchList profileId={p.id} reloadKey={reloadKey} />
    </>
  );
}
