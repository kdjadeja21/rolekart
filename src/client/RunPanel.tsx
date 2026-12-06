"use client";
import { useCallback, useEffect, useRef, useState } from "react";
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
const FAILED = new Set(["failed", "timed_out"]);
const fmt = (s: string | null) =>
  s ? new Date(s).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "";

function describe(run: Run): string {
  const waiting = run.sweeps?.some((s) => ACTIVE.has(s.status));
  if (run.status === "queued" && waiting) return "Queued. The shared job search for this profile's group runs first.";
  if (run.status === "queued") return "Queued. Waiting for a free Worker slot.";
  if (run.status === "dispatched") return "Sent to the Worker. Waiting for it to start.";
  if (run.status === "running") return "The Worker is searching and scoring jobs.";
  if (run.status === "succeeded") return `Finished. ${run.published} new match${run.published === 1 ? "" : "es"} published.`;
  return `Did not finish (${run.status}${run.error_code ? `: ${run.error_code}` : ""}).`;
}

export function RunPanel({ profileId, active, onFinished }: { profileId: string; active: boolean; onFinished: () => void }) {
  const [run, setRun] = useState<Run | null>(null);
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
    api<{ items: Run[] }>(`/profiles/${profileId}/runs`).then((r) => {
      const latest = r.items.find((x) => x.run_type === "on_demand") ?? r.items[0];
      if (latest) refresh(latest.id).catch(() => {});
    }).catch(() => {});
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
  const failed = run ? FAILED.has(run.status) : false;
  return (
    <section className={failed ? "runblock is-failed" : "runblock"}>
      <div className="row">
        <div>
          <h2>Run now</h2>
          <p>Searches now instead of waiting for the overnight run. Results usually take 20 to 60 minutes.</p>
        </div>
        <button className="btn-ink" onClick={runNow} disabled={busy || running || !active}>
          {running ? "Running…" : busy ? "Starting…" : "Run now"}
        </button>
      </div>
      {run && (
        <p className={`status s-${run.status}`}>
          <strong>{run.status}</strong> · {describe(run)} <span className="mono">Started {fmt(run.created_at)}{run.finished_at ? `, finished ${fmt(run.finished_at)}` : ""}</span>
        </p>
      )}
      {msg && <p>{msg}</p>}
    </section>
  );
}
