"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { GoogleMark } from "@/components/google-mark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/primitives";
import { deleteMyAccount } from "@/lib/actions/account";
import { authClient } from "@/lib/auth-client";
import { forgetDevice } from "@/lib/forget-device";

/** Step one, unless they signed in moments ago: prove it's them. */
export function Reauthenticate({
  username,
  email,
  failed,
}: {
  username: string;
  email: string;
  failed: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(
    failed ? "Google sign-in didn't finish. Try again." : null,
  );

  async function onGoogle() {
    setLoading(true);
    setError(null);
    try {
      const res = await authClient.signIn.social({
        provider: "google",
        loginHint: email,
        callbackURL: `/settings/delete?for=${encodeURIComponent(username)}`,
        errorCallbackURL: "/settings/delete",
      });
      if (!res.error) return; // Leaving for Google: stay in the loading state.
    } catch {
      /* Offline — the same message covers it. */
    }
    setError("Couldn't reach Google. Check your connection and try again.");
    setLoading(false);
  }

  return (
    <div className="space-y-3">
      <p className="text-text-2 text-[15px]">
        First, sign in again as {email}{" "}
        so we know it&apos;s you.
      </p>
      {error && (
        <p role="alert" className="text-danger text-[13px]">
          {error}
        </p>
      )}
      <Button block size="lg" loading={loading} onClick={onGoogle} className="gap-3">
        <GoogleMark className="size-[18px]" />
        Continue with Google
      </Button>
    </div>
  );
}

export function ConfirmDelete({
  username,
  switchedFrom,
}: {
  username: string;
  /** Set when re-authenticating landed on a different account. */
  switchedFrom: string | null;
}) {
  const router = useRouter();
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const matches =
    typed.trim().replace(/^@/, "").toLowerCase() === username.toLowerCase();

  async function submit() {
    if (!matches || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      const res = await deleteMyAccount({ confirmation: typed });
      // "Not signed in" is what a retry hears when the first attempt worked
      // and only its answer was lost, so it ends the same way.
      if (res.ok || res.error === "Not signed in") {
        await forgetDevice();
        // A full load, not a route change: the Router Cache still holds pages
        // of the account that is gone.
        window.location.replace("/sign-in");
        return;
      }
      setError(res.error);
      // If the sign-in has gone stale this swaps back to step one.
      router.refresh();
    } catch {
      setError("Couldn't reach Pump. Check your connection and try again.");
    }
    setDeleting(false);
  }

  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {switchedFrom && (
        <p role="alert" className="text-danger text-[15px]">
          You&apos;re now signed in as @{username}, not @{switchedFrom}. To
          delete @{switchedFrom}, sign out and sign in with that account.
        </p>
      )}
      <div>
        {/* Not `FieldLabel`: it uppercases, and this has to be read exactly. */}
        <label
          htmlFor="delete-confirm"
          className="text-text-2 mb-2 block text-[15px]"
        >
          Type <span className="text-text-1 font-semibold">{username}</span> to
          confirm
        </label>
        <Input
          id="delete-confirm"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          maxLength={64}
        />
      </div>
      {error && (
        <p role="alert" className="text-danger text-[13px]">
          {error}
        </p>
      )}
      <Button
        type="submit"
        block
        size="lg"
        variant="danger"
        disabled={!matches}
        loading={deleting}
      >
        Delete my account
      </Button>
    </form>
  );
}
