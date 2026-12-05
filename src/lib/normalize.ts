import { createHash } from "node:crypto";

const TRACKING_PARAM = /^(utm_.*|gclid|fbclid|msclkid|mc_cid|mc_eid|igshid|ref|refid|trk|trackingid|_hs.*|si)$/i;

/** Canonical form of a URL for dedupe: https, lowercase host without www./m., no tracking params,
 * no fragment, sorted query, no trailing slash. The original apply_url is stored separately. */
export function canonicalUrl(raw: string): string {
  const u = new URL(raw);
  u.protocol = "https:";
  u.hostname = u.hostname.toLowerCase().replace(/^(www\.|m\.)/, "");
  u.hash = "";
  const keep = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAM.test(k));
  keep.sort(([a], [b]) => a.localeCompare(b));
  u.search = keep.length ? `?${new URLSearchParams(keep).toString()}` : "";
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
  return u.toString().replace(/\/$/, "");
}

const LEGAL_SUFFIX =
  /\b(private limited|pvt\.? ltd\.?|pvt|limited|ltd\.?|llp|llc|inc\.?|incorporated|corp\.?|corporation|gmbh|co\.)$/i;

/** company_key: website domain, else normalized name (spec: companies.company_key). */
export function companyKey(name: string, website?: string | null): string {
  if (website) {
    try {
      return new URL(website).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      /* fall through to name */
    }
  }
  let n = name.toLowerCase().trim();
  for (let i = 0; i < 2; i++) n = n.replace(LEGAL_SUFFIX, "").trim().replace(/[,.]$/, "").trim();
  return n.replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, "-");
}

export function normTitle(t: string): string {
  return t.toLowerCase().replace(/[^a-z0-9+#]+/g, " ").trim();
}

export function normLocation(cities: string[] | undefined, isRemote: boolean | undefined, text?: string | null): string {
  const parts = (cities ?? []).map((c) => c.toLowerCase().trim()).filter(Boolean);
  if (isRemote) parts.push("remote");
  if (parts.length === 0 && text) parts.push(text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim());
  return [...new Set(parts)].sort().join(",");
}

/** dedupe_key = sha256(company_key|title_norm|location_norm|job_type). */
export function dedupeKey(companyKeyValue: string, title: string, location: string, jobType: string): string {
  return createHash("sha256").update(`${companyKeyValue}|${normTitle(title)}|${location}|${jobType}`).digest("hex");
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
