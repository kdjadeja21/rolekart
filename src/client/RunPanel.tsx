"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Card } from "../ui/card.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { ApiError, api } from "./api.ts";

interface Run {
  id: string;
  run_type: string;
  status: string;
  search_mode: string | null;
  created_at: string;
  finished_at: string | null;
  published: number;
  error_code: string | null;
  sweeps?: { segment_key: string; status: string }[];
}
const ACTIVE = new Set(["queued", "dispatched", "running"]);
const fmt = (s: string) => new Date(s).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });

type Tone = "idle" | "progress" | "success" | "failed";

function summarize(run: Run | null): { tone: Tone; headline: string; detail: string | null } {
  if (!run) return { tone: "idle", headline: "No runs yet", detail: null };
  if (ACTIVE.has(run.status)) {
    const waitingOnGroup = run.status === "queued" && run.sweeps?.some((s) => ACTIVE.has(s.status));
    const detail =
      run.status === "running" ? "The worker is searching and scoring jobs."
      : run.status === "dispatched" ? "Sent to the worker. Waiting for it to start."
      : waitingOnGroup ? "The shared search for this profile's group runs first."
      : "Waiting for a free worker slot.";
    return { tone: "progress", headline: "Run in progress", detail };
  }
  if (run.status === "succeeded") {
    return { tone: "success", headline: `succeeded · ${run.published} new match${run.published === 1 ? "" : "es"}`, detail: null };
  }
  return { tone: "failed", headline: `${run.status.replace(/_/g, " ")}${run.error_code ? ` · ${run.error_code}` : ""}`, detail: "This run did not finish. No matches were lost; try again." };
}

const DOT: Record<Tone, string> = {
  idle: "bg-slate-400",
  progress: "bg-amber-500 animate-pulse",
  success: "bg-green-600",
  failed: "bg-red-600",
};

export function RunPanel({ profileId, active, onFinished }: { profileId: string; active: boolean; onFinished: () => void }) {
  const [run, setRun] = useState<Run | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const wasActive = useRef(false);

  const refresh = useCallback(async (id: string) => {
    const r = await api<Run>(`/runs/${id}`);
    setRun(r);
    if (wasActive.current && !ACTIVE.has(r.status)) onFinished();
    wasActive.current = ACTIVE.has(r.status);
  }, [onFinished]);

  useEffect(() => {
    api<{ items: Run[] }>(`/profiles/${profileId}/runs`)
      .then(async (r) => {
        const latest = r.items.find((x) => x.run_type === "on_demand") ?? r.items[0];
        if (latest) await refresh(latest.id).catch(() => {});
      })
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, [profileId, refresh]);

  useEffect(() => {
    if (!run || !ACTIVE.has(run.status)) return;
    const t = setInterval(() => refresh(run.id).catch(() => {}), 10_000);
    return () => clearInterval(t);
  }, [run, refresh]);

  async function runNow() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ run_id: string }>("/runs", { method: "POST", json: { profile_id: profileId, run_type: "on_demand" } });
      wasActive.current = true;
      await refresh(r.run_id);
    } catch (e) {
      if (e instanceof ApiError && e.body.error === "run_in_progress" && e.body.run_id) {
        await refresh(e.body.run_id as string);
        setMsg("A run for this profile is already in progress.");
      } else if (e instanceof ApiError && e.body.error === "on_demand_limit_reached") {
        setMsg(`Daily limit reached (${e.body.limit} on-demand runs per day). Try again tomorrow.`);
      } else if (e instanceof ApiError && e.body.error === "profile_inactive") {
        setMsg("This profile is paused. Mark it active to run it.");
      } else {
        setMsg(e instanceof Error ? e.message : "Could not start a run");
      }
    } finally {
      setBusy(false);
    }
  }

  const running = run ? ACTIVE.has(run.status) : false;
  const { tone, headline, detail } = summarize(run);

  if (!loaded) {
    return (
      <Card className="space-y-3" aria-busy="true" aria-label="Loading run status">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-4 w-56" />
        <Skeleton className="h-11 w-full rounded-xl" />
      </Card>
    );
  }

  return (
    <Card className="space-y-3">
      <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-slate-600">Run</h2>
      <div role="status" aria-live="polite" className="space-y-1">
        <p className="m-0 flex items-center gap-2 text-sm font-semibold text-ink">
          <span aria-hidden="true" className={cn("inline-block size-2.5 shrink-0 rounded-full", DOT[tone])} />
          {headline}
        </p>
        {detail && <p className={cn("m-0 text-sm", tone === "failed" ? "text-red-800" : "text-slate-600")}>{detail}</p>}
        {run && (
          <p className="m-0 text-xs text-slate-600">
            Started {fmt(run.created_at)}
            {run.finished_at ? ` · Finished ${fmt(run.finished_at)}` : ""}
          </p>
        )}
      </div>
      <Button block onClick={runNow} disabled={busy || running || !active}>
        {running ? "Running…" : busy ? "Starting…" : "Run now"}
      </Button>
      {msg && <p role="alert" className="m-0 text-sm text-amber-900">{msg}</p>}
      <p className="m-0 text-xs text-slate-600">Searches now instead of waiting for the overnight run. Runs take about 20 to 60 minutes.</p>
    </Card>
  );
}
