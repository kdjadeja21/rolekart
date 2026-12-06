export const ROLE_LABELS: Record<string, string> = {
  full_time: "Full-time",
  internship: "Internship",
  contract: "Contract",
  freelance: "Freelance",
};
export const DAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export const STACK_LABELS: Record<string, string> = {
  fullstack: "Full-stack",
  frontend: "Frontend",
  backend: "Backend",
  data: "Data",
  mobile: "Mobile",
  other: "Other",
};

function titleWords(s: string): string {
  return s.split(/[\s_]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/** Turns a segment_key like internship|ahmedabad,remote|fullstack into a short label. */
export function formatSegmentKey(key: string): string {
  const parts = key.split("|");
  if (parts.length !== 3) return key.split("|").map(titleWords).join(" · ");
  const role = parts[0] ?? "";
  const locs = parts[1] ?? "";
  const stack = parts[2] ?? "";
  const roleLabel = ROLE_LABELS[role] ?? titleWords(role);
  const locLabel = locs.split(",").map((l) => titleWords(l.trim())).filter(Boolean).join(", ");
  const stackLabel = STACK_LABELS[stack] ?? titleWords(stack);
  return [roleLabel, locLabel, stackLabel].filter(Boolean).join(" · ");
}

export function formatSearchLabel(mode: string, segments: string[]): string {
  if (mode !== "segment" || segments.length === 0) {
    return "Own search (add skills to join a shared search)";
  }
  return `Shared: ${segments.map(formatSegmentKey).join("; ")}`;
}

export function matchesEmptyCopy(onlyNew: boolean): string {
  return onlyNew
    ? "You're all caught up. No new matches right now."
    : "No matches yet. Press Run now, or wait for the next overnight run.";
}

/** Read-only schedule line for the profile page. */
export function formatOvernightSchedule(runDays: number[], resultsReadyBy: string): string {
  const days = runDays.map((d) => DAY_LABELS[d - 1]).filter(Boolean).join(", ");
  return `Runs ${days} overnight; results by ${resultsReadyBy}`;
}
