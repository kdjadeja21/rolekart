import { listProfileRuns } from "../../../../src/server/user-api.ts";
import { userRoute } from "../../../../src/server/user-routes.ts";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return userRoute("profiles.runs", req, ({ db, user }) => listProfileRuns(db, user, id));
}
