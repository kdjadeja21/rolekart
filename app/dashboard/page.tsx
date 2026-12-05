"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ROLE_LABELS, api } from "../../src/client/api.ts";
import type { Profile } from "../../src/client/ProfileForm.tsx";

export default function Dashboard() {
  const [items, setItems] = useState<Profile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ items: Profile[] }>("/profiles").then((r) => setItems(r.items)).catch((e) => setError(e.message));
  }, []);
  return (
    <>
      <div className="row">
        <h1>Profiles</h1>
        <Link className="button primary" href="/dashboard/profiles/new">Add profile</Link>
      </div>
      {error && <p className="error">{error}</p>}
      {items === null && !error && <p className="muted">Loading…</p>}
      {items?.length === 0 && <p className="card muted">No profiles yet. Add the person you are searching for.</p>}
      <div className="cards">
        {items?.map((p) => (
          <Link key={p.id} href={`/dashboard/profiles/${p.id}`} className="card profile">
            <h3>{p.name} {!p.is_active && <span className="badge">Paused</span>}</h3>
            <p className="muted small">{p.role_types.map((r) => ROLE_LABELS[r] ?? r).join(", ")} · {p.locations.join(", ")}</p>
            <p className="small">{p.skills.slice(0, 6).join(", ") || "No skills yet"}</p>
            <p className="small muted">{p.search_mode === "segment" ? "Shared search" : "Own search (no group)"}</p>
          </Link>
        ))}
      </div>
    </>
  );
}
