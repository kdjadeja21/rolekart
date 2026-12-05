import { markSeen } from "../../../../src/server/user-api.ts";
import { userRoute } from "../../../../src/server/user-routes.ts";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return userRoute("matches.seen", req, ({ db, user }) => markSeen(db, user, id));
}
