import Link from "next/link";

export default function Home() {
  return (
    <main className="wrap">
      <section className="hero masthead">
        <span className="wordmark">RoleKart</span>
        <div className="hero-row"><h1>Your personal job scout</h1></div>
        <p className="lede">Tell RoleKart what you want and where. Three nights a week it finds fresh openings with live-checked apply links, a skill-match score, trending roles, and people to contact.</p>
      <div className="hero-actions"><Link className="button primary" href="/dashboard">Open the dashboard</Link></div>
      </section>
    </main>
  );
}
