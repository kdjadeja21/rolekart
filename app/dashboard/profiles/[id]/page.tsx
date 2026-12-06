"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { DAY_LABELS, ROLE_LABELS, api } from "../../../../src/client/api.ts";
import { MatchList } from "../../../../src/client/MatchList.tsx";
import { ProfileForm, type Profile } from "../../../../src/client/ProfileForm.tsx";
import { RunPanel } from "../../../../src/client/RunPanel.tsx";
import { Badge } from "../../../../src/ui/badge.tsx";
import { Button, buttonVariants } from "../../../../src/ui/button.tsx";
import { Card } from "../../../../src/ui/card.tsx";
import { Skeleton } from "../../../../src/ui/skeleton.tsx";

function Shell({ rail, children }: { rail: ReactNode; children: ReactNode }) {
  return (
    <div className="mx-auto grid max-w-6xl gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[340px_minmax(0,1fr)] lg:items-start">
      <aside className="space-y-4 lg:sticky lg:top-20">{rail}</aside>
      <div>{children}</div>
    </div>
  );
}

function BackLink() {
  return (
    <Link href="/dashboard" className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-accent underline-offset-2 hover:underline">
      <span aria-hidden="true">←</span> Profiles
    </Link>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-semibold uppercase tracking-wider text-slate-600">{label}</dt>
      <dd className="m-0 mt-1 text-sm text-ink">{children}</dd>
    </div>
  );
}

function LookingFor({ p }: { p: Profile }) {
  return (
    <Card>
      <h2 className="m-0 mb-4 text-xs font-semibold uppercase tracking-wider text-slate-600">Looking for</h2>
      <dl className="m-0 space-y-4">
        <Field label="Type">{p.role_types.map((r) => ROLE_LABELS[r] ?? r).join(", ") || "Any"}</Field>
        {p.experience_level && <Field label="Level">{p.experience_level}</Field>}
        <Field label="Locations">{p.locations.join(", ") || "Anywhere"}</Field>
        <Field label="Skills">
          {p.skills.length ? (
            <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
              {p.skills.map((s) => <li key={s}><Badge tone="accent">{s}</Badge></li>)}
            </ul>
          ) : (
            <span className="text-slate-600">None yet</span>
          )}
        </Field>
        <Field label="Overnight schedule">
          {p.run_days.map((d) => DAY_LABELS[d - 1]).join(", ")}, ready by {p.results_ready_by}
        </Field>
        <Field label="Shared search">
          {p.search_mode === "segment" ? (
            <span className="font-mono text-xs break-words">{p.segments.join("; ")}</span>
          ) : (
            <span className="text-slate-600">Own search. Add skills to join a shared search.</span>
          )}
        </Field>
      </dl>
    </Card>
  );
}

function LoadingShell() {
  return (
    <Shell
      rail={
        <>
          <Skeleton className="h-6 w-24" />
          <Skeleton className="h-8 w-48" />
          <Card className="space-y-4" aria-busy="true" aria-label="Loading profile">
            {[0, 1, 2, 3].map((i) => <div key={i} className="space-y-2"><Skeleton className="h-3 w-20" /><Skeleton className="h-4 w-full" /></div>)}
          </Card>
          <Card className="space-y-3"><Skeleton className="h-5 w-40" /><Skeleton className="h-11 w-full rounded-xl" /></Card>
        </>
      }
    >
      <Skeleton className="mb-4 h-7 w-40" />
      <div className="space-y-4">
        {[0, 1, 2].map((i) => <Card key={i}><Skeleton className="h-24 w-full" /></Card>)}
      </div>
    </Shell>
  );
}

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

  if (error) {
    return (
      <div className="mx-auto max-w-xl px-4 py-12">
        <Card role="alert" className="space-y-3 text-center">
          <p className="m-0 text-base font-semibold text-red-800">{error}</p>
          <Link href="/dashboard" className={buttonVariants({ variant: "outline" })}>Back to profiles</Link>
        </Card>
      </div>
    );
  }
  if (!p) return <LoadingShell />;

  return (
    <Shell
      rail={
        <>
          <BackLink />
          <div className="flex items-center justify-between gap-3">
            <h1 className="m-0 min-w-0 text-2xl font-bold tracking-tight text-ink">
              {p.name}
              {!p.is_active && <Badge className="ml-2 align-middle">Paused</Badge>}
            </h1>
            <Button variant="outline" aria-pressed={editing} onClick={() => setEditing(!editing)}>
              {editing ? "Close" : "Edit"}
            </Button>
          </div>
          <LookingFor p={p} />
          <RunPanel profileId={p.id} active={p.is_active} onFinished={onFinished} />
        </>
      }
    >
      {editing && (
        <Card className="mb-6">
          <ProfileForm key={p.id} initial={p} onSaved={() => { setEditing(false); load(); }} />
        </Card>
      )}
      <MatchList profileId={p.id} reloadKey={reloadKey} />
    </Shell>
  );
}
