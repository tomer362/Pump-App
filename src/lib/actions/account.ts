"use server";

import { headers } from "next/headers";
import { after } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { deleteAccount } from "@/lib/account-deletion";
import { drainBlobDeletions } from "@/lib/blob-cleanup";
import { getCurrentUser, getFreshSession } from "@/lib/session";
import { rateLimit } from "./rate-limit";
import type { ActionResult } from "./user";

const REAUTH = "For your security, sign in again to delete your account.";

const deleteSchema = z.object({ confirmation: z.string().trim().max(64) });

/**
 * Delete the caller's own account, permanently.
 *
 * Takes no id: whose account it is comes from the session and nothing else.
 * Three things have to hold — signed in, signed in *recently* (read from the
 * database, never the cookie cache), and the username typed out. The last is
 * not a secret; it is what stops a re-authentication that landed on a different
 * Google account from deleting that one instead.
 */
export async function deleteMyAccount(input: {
  confirmation: string;
}): Promise<ActionResult> {
  const me = await getCurrentUser();
  if (!me) return { ok: false, error: "Not signed in" };

  const parsed = deleteSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Type your username to confirm" };
  }

  const limited = await rateLimit(me.id, "delete_account", {
    limit: 5,
    windowSeconds: 3600,
  });
  if (!limited.ok) return limited;

  const session = await getFreshSession();
  if (!session || session.userId !== me.id) return { ok: false, error: REAUTH };

  const typed = parsed.data.confirmation.replace(/^@/, "").toLowerCase();
  if (!me.username || typed !== me.username.toLowerCase()) {
    return { ok: false, error: "That doesn't match your username" };
  }

  let result: Awaited<ReturnType<typeof deleteAccount>>;
  try {
    result = await deleteAccount(me.id, session.id);
  } catch (err) {
    console.error("[pump] account deletion rolled back:", err);
    return {
      ok: false,
      error: "Couldn't delete your account. Nothing was changed — try again.",
    };
  }
  if (!result.ok) return { ok: false, error: REAUTH };

  // Committed. Nothing below may report a failure: the account is gone, and an
  // error here would send someone back to retry a deletion that worked.
  console.info("[pump] account deleted");

  try {
    await auth.api.signOut({ headers: await headers() });
  } catch (err) {
    // The session row is gone either way, so the cookie opens nothing.
    console.error("[pump] couldn't clear cookies after deletion:", err);
  }

  const { googleToken } = result;
  after(async () => {
    await Promise.allSettled([
      drainBlobDeletions(),
      googleToken ? revokeGoogleGrant(googleToken) : null,
    ]);
  });

  return { ok: true };
}

/** So Pump also disappears from the person's list of connected Google apps. */
async function revokeGoogleGrant(token: string) {
  await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
    signal: AbortSignal.timeout(3000),
  });
}
