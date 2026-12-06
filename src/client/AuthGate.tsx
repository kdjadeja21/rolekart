"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { api } from "./api.ts";
import { supabase } from "./supabase.ts";

/** Renders children only for a signed-in user; bootstraps the users row via GET /me. */
export function AuthGate({ children }: { children: ReactNode }) {
  const router = useRouter();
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
  if (email === null) return <main className="wrap"><p className="mono" style={{ marginTop: 32 }}>Loading…</p></main>;
  return (
    <>
      <header className="topbar">
        <div className="topbar-in">
          <Link href="/dashboard" className="wordmark">RoleKart</Link>
          <span className="mono">{email}</span>
          <button className="signout" onClick={() => supabase().auth.signOut()}>Sign out</button>
        </div>
      </header>
      <main className="wrap">{children}</main>
    </>
  );
}
