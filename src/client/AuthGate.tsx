"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { api } from "./api.ts";
import { supabase } from "./supabase.ts";

const WIDE_ROUTE = /^\/dashboard\/profiles\/(?!new(\/|$))[^/]+\/?$/;

/** Renders children only for a signed-in user; bootstraps the users row via GET /me. */
export function AuthGate({ children }: { children: ReactNode }) {
  const router = useRouter();
  const wide = WIDE_ROUTE.test(usePathname());
  const [email, setEmail] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    supabase().auth.getSession().then(async ({ data }) => {
      if (!data.session) return router.replace("/login");
      try {
        const me = await api<{ email: string }>("/me");
        if (alive) setEmail(me.email || data.session.user.email || "");
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : "Could not load your account");
      }
    });
    const { data: sub } = supabase().auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") router.replace("/login");
    });
    return () => {
      alive = false;
      sub.subscription.unsubscribe();
    };
  }, [router]);

  if (error) return <main className="wrap"><p className="error">{error}</p></main>;
  if (email === null) return <main className="wrap"><p className="muted">Loading…</p></main>;
  return (
    <>
      <header className="sticky top-0 z-20 flex items-center gap-4 border-b border-line bg-white px-5 py-2">
        <Link href="/dashboard" className="mr-auto inline-flex min-h-11 items-center text-lg font-bold tracking-tight text-ink no-underline">
          <span aria-hidden="true" className="mr-2 inline-block size-3 rounded-sm bg-accent" />
          RoleKart
        </Link>
        <span className="hidden text-sm text-slate-600 sm:inline">{email}</span>
        <button
          className="inline-flex min-h-11 items-center rounded-xl px-3 text-sm font-semibold text-accent hover:bg-indigo-50 focus-visible:outline-2 focus-visible:outline-accent"
          onClick={() => supabase().auth.signOut()}
        >
          Sign out
        </button>
      </header>
      <main className={wide ? "min-h-[calc(100vh-3.5rem)] bg-canvas" : "wrap"}>{children}</main>
    </>
  );
}
