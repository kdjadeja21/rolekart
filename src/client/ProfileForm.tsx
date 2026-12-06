"use client";
import Link from "next/link";
import { useMemo, useState, type FormEvent } from "react";
import { ApiError, DAY_LABELS, ROLE_LABELS, api } from "./api.ts";

export interface Profile {
  id: string;
  name: string;
  person_email: string | null;
  role_types: string[];
  locations: string[];
  experience_level: string | null;
  about: string | null;
  portfolio_url: string | null;
  github_url: string | null;
  linkedin_url: string | null;
  x_handle: string | null;
  skills: string[];
  run_days: number[];
  results_ready_by: string;
  is_active: boolean;
  identity_key: string;
  segments: string[];
  search_mode: "segment" | "fallback_search";
}

const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

export function ProfileForm({ initial, onSaved }: { initial?: Profile; onSaved: (p: { id: string }) => void }) {
  const idempotencyKey = useMemo(() => crypto.randomUUID(), []);
  const [f, setF] = useState({
    name: initial?.name ?? "",
    person_email: initial?.person_email ?? "",
    role_types: initial?.role_types ?? ["full_time"],
    locations: (initial?.locations ?? []).join(", "),
    experience_level: initial?.experience_level ?? "",
    skills: (initial?.skills ?? []).join(", "),
    linkedin_url: initial?.linkedin_url ?? "",
    github_url: initial?.github_url ?? "",
    portfolio_url: initial?.portfolio_url ?? "",
    x_handle: initial?.x_handle ?? "",
    about: initial?.about ?? "",
    run_days: initial?.run_days ?? [1, 3, 5],
    results_ready_by: initial?.results_ready_by ?? "07:00",
    is_active: initial?.is_active ?? true,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ msg: string; existing?: string } | null>(null);
  const set = (k: keyof typeof f, v: unknown) => setF((o) => ({ ...o, [k]: v }));
  const toggle = <T,>(arr: T[], v: T) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const body = {
      ...f,
      locations: list(f.locations),
      skills: list(f.skills),
      run_days: [...f.run_days].sort(),
    };
    try {
      const out = initial
        ? await api(`/profiles/${initial.id}`, { method: "PATCH", json: body })
        : await api("/profiles", { method: "POST", json: body, headers: { "idempotency-key": idempotencyKey } });
      onSaved(out);
    } catch (err) {
      if (err instanceof ApiError && err.body.error === "profile_exists") {
        setError({ msg: "This person already has a profile on your account.", existing: err.body.profile_id as string | undefined });
      } else if (err instanceof ApiError && err.body.error === "identity_required") {
        setError({ msg: "Add the person's email, or a LinkedIn, GitHub or portfolio link." });
      } else if (err instanceof ApiError && Array.isArray(err.body.issues)) {
        const fields = (err.body.issues as { path: unknown[] }[]).map((i) => i.path.join(".")).filter(Boolean);
        setError({ msg: `Please check: ${[...new Set(fields)].join(", ") || "the form"}.` });
      } else {
        setError({ msg: err instanceof Error ? err.message : "Could not save" });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card form" onSubmit={submit}>
      <label>Name<input required value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="Adityasinh" /></label>
      <label>Email of the job seeker<input type="email" value={f.person_email} onChange={(e) => set("person_email", e.target.value)} placeholder="name@example.com" /></label>
      <fieldset>
        <legend>Looking for</legend>
        {Object.entries(ROLE_LABELS).map(([k, label]) => (
          <label key={k} className="check">
            <input type="checkbox" checked={f.role_types.includes(k)} onChange={() => set("role_types", toggle(f.role_types, k))} />
            {label}
          </label>
        ))}
      </fieldset>
      <label>Locations <span className="muted small">comma separated, e.g. Ahmedabad, Remote</span>
        <input required value={f.locations} onChange={(e) => set("locations", e.target.value)} />
      </label>
      <label>Experience
        <select value={f.experience_level} onChange={(e) => set("experience_level", e.target.value)}>
          <option value="">Not set</option>
          {["student", "fresher", "junior", "mid", "senior"].map((l) => <option key={l} value={l}>{l}</option>)}
        </select>
      </label>
      <label>Skills <span className="muted small">comma separated; decides the shared search group</span>
        <input value={f.skills} onChange={(e) => set("skills", e.target.value)} placeholder="React, Node.js, PostgreSQL" />
      </label>
      <div className="grid2">
        <label>LinkedIn<input type="url" value={f.linkedin_url} onChange={(e) => set("linkedin_url", e.target.value)} /></label>
        <label>GitHub<input type="url" value={f.github_url} onChange={(e) => set("github_url", e.target.value)} /></label>
        <label>Portfolio<input type="url" value={f.portfolio_url} onChange={(e) => set("portfolio_url", e.target.value)} /></label>
        <label>X handle<input value={f.x_handle} onChange={(e) => set("x_handle", e.target.value)} placeholder="@handle" /></label>
      </div>
      <label>About<textarea rows={3} value={f.about} onChange={(e) => set("about", e.target.value)} /></label>
      <fieldset>
        <legend>Overnight runs on</legend>
        {DAY_LABELS.map((d, i) => (
          <label key={d} className="check">
            <input type="checkbox" checked={f.run_days.includes(i + 1)} onChange={() => set("run_days", toggle(f.run_days, i + 1))} />
            {d}
          </label>
        ))}
      </fieldset>
      <div className="grid2">
        <label>Results ready by<input type="time" value={f.results_ready_by} onChange={(e) => set("results_ready_by", e.target.value)} /></label>
        <label className="check"><input type="checkbox" checked={f.is_active} onChange={(e) => set("is_active", e.target.checked)} />Active</label>
      </div>
      {error && (
        <p className="error">
          {error.msg} {error.existing && <Link href={`/dashboard/profiles/${error.existing}`}>Open it</Link>}
        </p>
      )}
      <button className="primary" disabled={busy}>{busy ? "Saving…" : initial ? "Save changes" : "Add profile"}</button>
    </form>
  );
}
