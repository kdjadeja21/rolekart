import { handleResults } from "../../../../../src/server/routes.ts";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return handleResults(req, id);
}
