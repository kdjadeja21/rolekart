"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ProfileForm } from "../../../../src/client/ProfileForm.tsx";

export default function NewProfile() {
  const router = useRouter();
  return (
    <>
      <section className="hero">
        <Link href="/dashboard" className="kicker">← All profiles</Link>
        <div className="hero-row"><h1>Add profile</h1></div>
      </section>
      <ProfileForm onSaved={(p) => router.push(`/dashboard/profiles/${p.id}`)} />
    </>
  );
}
