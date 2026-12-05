import { getProfile, patchProfile } from "../../../src/server/user-api.ts";
import { readJson, userRoute } from "../../../src/server/user-routes.ts";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  return userRoute("profiles.get", req, ({ db, user }) => getProfile(db, user, id));
}

export async function PATCH(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  return userRoute("profiles.patch", req, async ({ db, user }) => {
    const body = await readJson(req);
    if (!body.ok) return body.res;
    return patchProfile(db, user, id, body.value);
  });
}
