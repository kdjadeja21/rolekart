import Link from "next/link";

export default function Home() {
  return (
    <main className="wrap narrow">
      <h1 className="brand big">RoleKart</h1>
      <p>Tell RoleKart what you want and where. Three nights a week it finds fresh openings with live-checked apply links, a skill-match score, trending roles, and people to contact.</p>
      <p><Link className="button primary" href="/dashboard">Open the dashboard</Link></p>
    </main>
  );
}
