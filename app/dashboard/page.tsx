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
      <section className="hero">
        <div className="hero-row" style={{ marginTop: 0 }}>
          <h1>Profiles</h1>
          <Link className="button primary" href="/dashboard/profiles/new">Add profile</Link>
        </div>
      </section>
      {error && <p className="error">{error}</p>}
      {items === null && !error && (
        <div className="plist" aria-busy="true">
          <p className="sr-only">Loading profiles…</p>
          <span className="skel skel-row" />
          <span className="skel skel-row" />
        </div>
      )}
      {items?.length === 0 && <p className="plist-empty">No profiles yet. Add the person you are searching for.</p>}
      {items && items.length > 0 && (
      <div className="plist">
        {items.map((p) => (
          <Link key={p.id} href={`/dashboard/profiles/${p.id}`} className="plist-row">
            <h2 className="plist-name">{p.name}</h2>
            <p className="mono">{[p.role_types.map((r) => ROLE_LABELS[r] ?? r).join(", "), p.locations.join(" + ")].join(" / ")}{!p.is_active ? " / Paused" : ""}</p>
            <p>{p.skills.slice(0, 6).join(", ") || "No skills yet"}</p>
            <p className="mono">{p.search_mode === "segment" ? "Shared search" : "Own search"} →</p>
          </Link>
        ))}
      </div>
      )}
    </>
  );
}
