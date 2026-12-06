"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { DAY_LABELS, ROLE_LABELS, api } from "../../../../src/client/api.ts";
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
  if (!p) return <p className="muted">Loading…</p>;
  return (
    <>
      <p><Link href="/dashboard">← Profiles</Link></p>
      <div className="row">
        <h1>{p.name} {!p.is_active && <span className="badge">Paused</span>}</h1>
        <button onClick={() => setEditing(!editing)}>{editing ? "Close" : "Edit"}</button>
      </div>
      {editing ? (
        <ProfileForm key={p.id} initial={p} onSaved={() => { setEditing(false); load(); }} />
      ) : (
        <section className="card small">
          <p>{p.role_types.map((r) => ROLE_LABELS[r] ?? r).join(", ")} · {p.locations.join(", ")}{p.experience_level ? ` · ${p.experience_level}` : ""}</p>
          <p>Skills: {p.skills.join(", ") || "none yet"}</p>
          <p className="muted">
            Overnight runs: {p.run_days.map((d) => DAY_LABELS[d - 1]).join(", ")}, ready by {p.results_ready_by}.{" "}
            {p.search_mode === "segment" ? `Shared search: ${p.segments.join("; ")}` : "Own search (add skills to join a shared search)."}
          </p>
        </section>
      )}
      <RunPanel profileId={p.id} active={p.is_active} onFinished={onFinished} />
      <MatchList profileId={p.id} reloadKey={reloadKey} />
    </>
  );
}
