import { triggerRun } from "../../src/server/user-api.ts";
import { readJson, userRoute } from "../../src/server/user-routes.ts";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return userRoute("runs.create", req, async ({ db, user }) => {
    const body = await readJson(req);
    if (!body.ok) return body.res;
    return triggerRun(db, user, body.value, { kick: true });
  });
}
