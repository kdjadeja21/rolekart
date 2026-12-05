"use client";
import { supabase } from "./supabase.ts";

export class ApiError extends Error {
  constructor(public status: number, public body: Record<string, unknown>) {
    super(String(body?.error ?? `HTTP ${status}`));
  }
}

/** Calls the RoleKart user API with the current Supabase access token. */
export async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { data } = await supabase().auth.getSession();
  const token = data.session?.access_token;
  if (!token) {
    window.location.assign("/login");
    throw new ApiError(401, { error: "unauthorized" });
  }
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  headers.set("x-rk-timezone", Intl.DateTimeFormat().resolvedOptions().timeZone);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  const res = await fetch(path, { ...init, headers, body, cache: "no-store" });
  const out = await res.json().catch(() => ({}));
  if (res.status === 401) {
    await supabase().auth.signOut();
    window.location.assign("/login");
  }
  if (!res.ok) throw new ApiError(res.status, out);
  return out as T;
}

/** Only http(s) links from bot-supplied data are rendered as links. */
export function safeHref(u: unknown): string | undefined {
  if (typeof u !== "string") return undefined;
  try {
    const url = new URL(u);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export const ROLE_LABELS: Record<string, string> = {
  full_time: "Full-time",
  internship: "Internship",
  contract: "Contract",
  freelance: "Freelance",
};
export const DAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
