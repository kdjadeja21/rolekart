"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ProfileForm } from "../../../../src/client/ProfileForm.tsx";

export default function NewProfile() {
  const router = useRouter();
  return (
    <>
      <p><Link href="/dashboard">← Profiles</Link></p>
      <h1>Add profile</h1>
      <ProfileForm onSaved={(p) => router.push(`/dashboard/profiles/${p.id}`)} />
    </>
  );
}
