import { listMatches } from "../../../../src/server/user-api.ts";
import { userRoute } from "../../../../src/server/user-routes.ts";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return userRoute("profiles.matches", req, ({ db, user }) => listMatches(db, user, id, new URL(req.url).searchParams));
}
