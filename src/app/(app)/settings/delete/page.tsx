import { NavBar } from "@/components/ui/nav-bar";
import { Card, FieldLabel } from "@/components/ui/primitives";
import { HistoryExportButtons } from "@/components/history/export-history";
import { getFreshSession, requireUser } from "@/lib/session";
import { ConfirmDelete, Reauthenticate } from "./delete-account";

export default async function DeleteAccountPage(
  props: PageProps<"/settings/delete">,
) {
  const [me, query] = await Promise.all([requireUser(), props.searchParams]);
  // Onboarding sets a username and `requireUser` insists on onboarding.
  const username = me.username ?? "";
  const fresh = await getFreshSession();
  // Which account the re-authentication was started from. Only ever compared:
  // the account that gets deleted is the one signed in, whatever this says.
  const intended = typeof query.for === "string" ? query.for : null;

  return (
    <div className="pb-8">
      <NavBar title="Delete account" back="/settings" />
      <div className="space-y-6 px-4">
        <div className="text-text-2 space-y-3 text-[15px] leading-relaxed">
          <p>
            This permanently deletes{" "}
            <span className="text-text-1 font-semibold">@{username}</span>:
            workouts, records, routines, photos, posts, comments and friends.
            It happens straight away and can&apos;t be undone.
          </p>
          <p className="text-text-3 text-[13px]">
            Routines other people copied from you stay theirs, and the names of
            your custom exercises stay in workouts they logged with them.
          </p>
        </div>

        <div>
          <FieldLabel>Keep a copy first</FieldLabel>
          <Card className="p-4">
            <HistoryExportButtons />
          </Card>
        </div>

        {fresh ? (
          <ConfirmDelete
            username={username}
            switchedFrom={
              intended && intended !== username ? intended : null
            }
          />
        ) : (
          <Reauthenticate
            username={username}
            email={me.email}
            failed={query.error != null}
          />
        )}
      </div>
    </div>
  );
}
