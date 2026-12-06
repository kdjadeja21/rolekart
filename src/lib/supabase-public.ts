// Public Supabase settings for the browser client and for verifying user JWTs on the server.
// Both values are public by design (the publishable key ships in every browser bundle); they are
// not secrets. Env vars override them, e.g. for a different project.
export const SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL || "https://srfnpqxlfiytfksbxcoe.supabase.co";
export const SUPABASE_PUBLISHABLE_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "sb_publishable_mz8687qM4MFYLdFOO4ikyw_Oexckb9h";
