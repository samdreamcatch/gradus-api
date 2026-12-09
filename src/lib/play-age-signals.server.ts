/**
 * Play Age Signals: revoked approvals → athlete paused (Android PRD §6.13
 * B4, Appendix A S-11; the Google Play twin of `registerAppTransaction` and
 * `RESCIND_CONSENT` in app-store-notifications.server.ts).
 *
 * Google Play assigns a supervised user's install an `installId` and lists
 * revoked approvals in Play Console, with no push channel. So the Android
 * app reports the installId of each athlete session (`POST /me/play-install`,
 * weekly), the server binds account ↔ install (`play_age_signal_installs`),
 * and an admin imports the Console's revoked-install CSV (Admin → Membership
 * → Paused athletes → Play revocations). Every athlete bound to a revoked
 * install is paused exactly as Apple's rescind pauses (`account_state =
 * 'paused'`, consent revoked with reason `play_revoked`, pushes to the
 * family and the coaches); an install revoked before anyone bound to it is
 * remembered (`play_revoked_installs`) and pauses whoever binds later. The
 * restore flow is the existing one, generalized to exempt Play installs.
 */
import Papa from "papaparse";
import { z } from "zod";
import type { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Json } from "@/integrations/supabase/types";
import {
  PLAY_INSTALL_ENVIRONMENT,
  pauseForWithdrawal,
  restoreExemptionAt,
  type AppStoreDeps,
  type RescindResult,
} from "./app-store-notifications.server";
import { dbError } from "./db-error";

type Admin = typeof supabaseAdmin;
// The generated types gain these tables once Lovable applies the migration.
/* eslint-disable @typescript-eslint/no-explicit-any */
const installs = (admin: Admin): any => (admin as any).from("play_age_signal_installs");
const revoked = (admin: Admin): any => (admin as any).from("play_revoked_installs");
/* eslint-enable @typescript-eslint/no-explicit-any */

/** `webhook_receipts.source` for imported Play Console revocation rows. */
export const PLAY_REVOCATION_SOURCE = "google_play";

const ms = (t: string | null | undefined) => (t ? Date.parse(t) : NaN);
const isMissingTable = (error: { code?: string } | null | undefined) =>
  error?.code === "42P01" || error?.code === "PGRST205";

/* ----------------------------------------------------------- binding */

export const registerPlayInstallInput = z.object({
  /** The Play Age Signals `installId` of this install, as the library returned it. */
  installId: z.string().trim().min(1).max(200),
});

export interface RegisterPlayInstallResult {
  ok: true;
  /** True for an athlete; coaches, parents and unknown users are never bound. */
  bound: boolean;
}

/**
 * Bind the signed-in athlete to the Play install on this device, so a later
 * revoked approval for that install can find them. Coaches and parents are
 * never bound: consent is only ever withdrawn for a child. Idempotent; a
 * repeat refreshes `last_seen_at`. Play does not sign the id, so it is taken
 * at face value: a forged one can only pause the forger.
 */
export async function registerPlayInstall(
  admin: Admin,
  userId: string,
  input: z.infer<typeof registerPlayInstallInput>,
  deps: AppStoreDeps = {},
): Promise<RegisterPlayInstallResult> {
  const athlete = await admin.from("athletes").select("id").eq("user_id", userId).maybeSingle();
  if (athlete.error) dbError(athlete.error);
  const athleteId = (athlete.data as { id: string } | null)?.id;
  if (!athleteId) return { ok: true, bound: false };

  const now = deps.now ?? new Date();
  const res = await installs(admin).upsert(
    {
      user_id: userId,
      install_id: input.installId,
      athlete_id: athleteId,
      last_seen_at: now.toISOString(),
    },
    { onConflict: "user_id,install_id" },
  );
  if (res.error) {
    // Before the migration there is nothing to bind to; the app reports again next week.
    if (isMissingTable(res.error)) return { ok: true, bound: false };
    dbError(res.error);
  }

  // An install already revoked before this athlete was bound to it.
  const revokedRes = await revoked(admin)
    .select("install_id, revoked_at")
    .eq("install_id", input.installId)
    .maybeSingle();
  if (revokedRes.error) dbError(revokedRes.error);
  const revokedAt = (revokedRes.data as { revoked_at?: string | null } | null)?.revoked_at;
  if (revokedRes.data) {
    // An admin restore exempts this athlete from a revocation recorded before
    // the restore; a newer revocation applies again.
    const exempt = await restoreExemptionAt(
      admin,
      athleteId,
      PLAY_INSTALL_ENVIRONMENT,
      input.installId,
    );
    const stillWithdrawn = !exempt || ms(revokedAt) > ms(exempt);
    if (stillWithdrawn) {
      await pauseForWithdrawal(admin, [athleteId], deps, {
        notify: "newlyPaused",
        via: "google_play",
      });
    }
  }
  return { ok: true, bound: true };
}

/* ------------------------------------------------------------ import */

export interface PlayRevocationRow {
  installId: string;
  revokedAt: string;
}

export interface PlayRevocationImportResult {
  /** Rows the CSV carried that named an install and a time. */
  rows: number;
  /** Rows not seen before (new `(installId, revokedAt)` pairs). */
  applied: number;
  /** Rows already imported earlier. */
  skipped: number;
  /** Lines that named no install or no readable time. */
  malformed: number;
  /** Athletes paused by this import (bound to a newly revoked install). */
  paused: number;
  /** Consent rows revoked. */
  revoked: number;
}

const INSTALL_COLUMN = /install/i;
const TIME_COLUMN = /revo|time|date/i;

/**
 * Read Play Console's revoked-approvals export. The exact column names are
 * Google's to change, so the install id is the first column whose name says
 * "install" and the time the first whose name says "revoked", "time" or
 * "date"; a header-less file is read as `installId,revokedAt`. Dates are
 * taken as ISO 8601 or anything `Date.parse` reads (Console exports UTC).
 */
export function parsePlayRevocationsCsv(text: string): {
  rows: PlayRevocationRow[];
  malformed: number;
} {
  const parsed = Papa.parse<string[]>(text.replace(/^\uFEFF/, ""), { skipEmptyLines: true });
  const lines = (parsed.data ?? []).map((cells) => cells.map((c) => (c ?? "").trim()));
  if (lines.length === 0) return { rows: [], malformed: 0 };
  let installIdx = 0;
  let timeIdx = 1;
  let body = lines;
  const header = lines[0];
  const headed =
    header.some((c) => INSTALL_COLUMN.test(c)) && header.some((c) => TIME_COLUMN.test(c));
  if (headed) {
    installIdx = header.findIndex((c) => INSTALL_COLUMN.test(c));
    timeIdx = header.findIndex((c, i) => i !== installIdx && TIME_COLUMN.test(c));
    body = lines.slice(1);
  }
  const rows: PlayRevocationRow[] = [];
  let malformed = 0;
  for (const cells of body) {
    const installId = cells[installIdx] ?? "";
    const when = cells[timeIdx] ?? "";
    const t = Date.parse(when) || (/^\d{10,13}$/.test(when) ? Number(when.padEnd(13, "0")) : NaN);
    if (!installId || Number.isNaN(t)) {
      malformed += 1;
      continue;
    }
    rows.push({ installId, revokedAt: new Date(t).toISOString() });
  }
  return { rows, malformed };
}

/**
 * Apply Play Console's revoked approvals. Each `(installId, revokedAt)` is
 * idempotent through `webhook_receipts` (source `google_play`): a re-upload
 * changes nothing. For every athlete bound to a newly revoked install the
 * pause, the consent revocation and the pushes are the ones `RESCIND_CONSENT`
 * uses, unless an admin restore exempted them after that revocation. An
 * install nobody is bound to is remembered and pauses whoever binds later.
 */
export async function importPlayRevocations(
  admin: Admin,
  csvText: string,
  deps: AppStoreDeps & { adminUserId?: string } = {},
): Promise<PlayRevocationImportResult> {
  const now = deps.now ?? new Date();
  const { rows, malformed } = parsePlayRevocationsCsv(csvText);
  const result: PlayRevocationImportResult = {
    rows: rows.length,
    applied: 0,
    skipped: 0,
    malformed,
    paused: 0,
    revoked: 0,
  };
  for (const row of rows) {
    const receipt = await admin
      .from("webhook_receipts")
      .upsert(
        {
          source: PLAY_REVOCATION_SOURCE,
          external_id: `${row.installId}|${row.revokedAt}`,
          event: "revoked_install",
          received_at: now.toISOString(),
          payload: { adminUserId: deps.adminUserId ?? null, installId: row.installId } as NonNullable<Json>,
        },
        { onConflict: "source,external_id", ignoreDuplicates: true },
      )
      .select("external_id");
    if (receipt.error) dbError(receipt.error);
    if (((receipt.data ?? []) as unknown[]).length === 0) {
      result.skipped += 1;
      continue;
    }
    result.applied += 1;

    // Remember the newest revocation of this install.
    const current = await revoked(admin)
      .select("revoked_at")
      .eq("install_id", row.installId)
      .maybeSingle();
    if (current.error) dbError(current.error);
    const knownAt = (current.data as { revoked_at?: string } | null)?.revoked_at;
    if (!knownAt || ms(row.revokedAt) > ms(knownAt)) {
      const up = await revoked(admin).upsert(
        { install_id: row.installId, revoked_at: row.revokedAt, imported_at: now.toISOString() },
        { onConflict: "install_id" },
      );
      if (up.error) dbError(up.error);
    }

    const bound = await installs(admin).select("athlete_id").eq("install_id", row.installId);
    if (bound.error) dbError(bound.error);
    const athleteIds = Array.from(
      new Set(((bound.data ?? []) as { athlete_id: string }[]).map((r) => r.athlete_id)),
    );
    const toPause: string[] = [];
    for (const athleteId of athleteIds) {
      const exempt = await restoreExemptionAt(
        admin,
        athleteId,
        PLAY_INSTALL_ENVIRONMENT,
        row.installId,
      );
      if (!exempt || ms(row.revokedAt) > ms(exempt)) toPause.push(athleteId);
    }
    if (toPause.length === 0) continue;
    const outcome: RescindResult = await pauseForWithdrawal(admin, toPause, deps, {
      notify: "all",
      via: "google_play",
    });
    result.paused += outcome.paused;
    result.revoked += outcome.revoked;
  }
  return result;
}
