import { handleContext } from "../../../../../src/server/routes.ts";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return handleContext(req, id);
}
