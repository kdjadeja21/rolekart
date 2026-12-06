import { getMe } from "../../src/server/user-api.ts";
import { userRoute } from "../../src/server/user-routes.ts";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return userRoute("me", req, ({ db, user, timezone }) => getMe(db, user, timezone));
}
