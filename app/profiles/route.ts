import { createProfile, listProfiles } from "../../src/server/user-api.ts";
import { readJson, userRoute } from "../../src/server/user-routes.ts";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return userRoute("profiles.list", req, ({ db, user }) => listProfiles(db, user));
}

export async function POST(req: Request) {
  return userRoute("profiles.create", req, async ({ db, user, timezone }) => {
    const body = await readJson(req);
    if (!body.ok) return body.res;
    return createProfile(db, user, body.value, req.headers.get("idempotency-key"), timezone);
  });
}
