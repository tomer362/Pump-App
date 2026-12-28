import { getCurrentUser } from "@/lib/session";
import { applySync } from "@/lib/workout-sync-apply";
import { syncRequestSchema } from "@/lib/workout-op-schema";
import type { SyncResponse } from "@/lib/workout-ops";

/**
 * Where the workout screen's queued changes land.
 *
 * A route rather than a server action. A queue written before a deploy is
 * replayed after it, and an action's id doesn't survive one; actions also go
 * through the router's single queue, where one request hanging on gym wifi
 * holds up everything behind it, and can't be given a timeout.
 *
 * It answers in one JSON shape whatever happens, because the phone treats
 * anything else — a captive portal's cheerful 200 included — as no signal.
 */
export async function POST(request: Request) {
  const reply = (body: SyncResponse, status = 200) =>
    Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

  // Not a formality: a cross-site form can't send this type without a
  // preflight, which is what an action's own origin check would have covered.
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return Response.json({ error: "Expected JSON" }, { status: 415 });
  }

  const me = await getCurrentUser();
  if (!me) return reply({ v: 1, status: "signed_out" }, 401);

  const body = syncRequestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return Response.json({ error: "Malformed sync request" }, { status: 400 });
  }
  return reply(await applySync(me.id, body.data));
}
