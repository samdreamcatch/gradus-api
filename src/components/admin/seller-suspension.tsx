import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Ban } from "lucide-react";
import {
  adminGetSellerSuspension,
  adminSetSellerSuspended,
} from "@/lib/admin-marketplace.functions";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Chip } from "@/components/ui/chip";
import { Tag } from "@/components/ui/tag";
import { Textarea } from "@/components/ui/textarea";
import { Eyebrow } from "@/components/ui/eyebrow";
import { EmptyRow, Panel, Section, shortDate } from "./marketplace-ui";

/**
 * Admin › Marketplace › Seller: suspend or restore the seller. Suspended, they can't sign in
 * ("You are blocked by admin."), are signed out, and their plans leave the marketplace.
 */
export function SellerSuspension({ coachId, sellerName }: { coachId: string; sellerName: string }) {
  const qc = useQueryClient();
  const getFn = useServerFn(adminGetSellerSuspension);
  const setFn = useServerFn(adminSetSellerSuspended);
  const [reason, setReason] = useState("");
  const [confirming, setConfirming] = useState<"suspend" | "restore" | null>(null);

  const {
    data: s,
    isLoading,
    error,
  } = useQuery({
    queryKey: ["admin-seller-suspension", coachId],
    queryFn: () => getFn({ data: { coachId } }),
  });

  const change = useMutation({
    mutationFn: (suspend: boolean) =>
      setFn({
        data: suspend
          ? { coachId, suspended: true as const, reason: reason.trim() }
          : { coachId, suspended: false as const },
      }),
    onSuccess: (state) => {
      toast.success(state.suspended ? "Seller suspended" : "Seller restored");
      setReason("");
      setConfirming(null);
      qc.invalidateQueries({ queryKey: ["admin-seller-suspension", coachId] });
      qc.invalidateQueries({ queryKey: ["admin-marketplace-seller", coachId] });
    },
    onError: (e) => {
      setConfirming(null);
      toast.error(e instanceof Error ? e.message : "Couldn't change the seller's account");
    },
  });

  return (
    <Section title="Account">
      <Panel className="space-y-4 p-4">
        {isLoading ? (
          <EmptyRow>Loading…</EmptyRow>
        ) : error || !s ? (
          <EmptyRow>
            Couldn't load the account status. {error instanceof Error ? error.message : ""}
          </EmptyRow>
        ) : !s.available ? (
          <p className="text-sm text-text-secondary">
            Suspending sellers isn&apos;t set up on this server yet (the seller_suspensions
            migration hasn&apos;t been applied).
          </p>
        ) : s.suspended ? (
          <>
            <div className="space-y-1">
              <Eyebrow size="micro" tone="tertiary">
                Status
              </Eyebrow>
              <div className="flex items-center gap-2">
                <Ban className="size-4 text-destructive" aria-hidden />
                <Tag className="text-destructive">Suspended</Tag>
              </div>
              <p className="text-sm text-text-secondary">
                Since {shortDate(s.suspendedAt)}
                {s.suspendedBy ? ` by ${s.suspendedBy}` : ""}: {s.reason}
              </p>
              <p className="text-xs text-text-tertiary">
                They can&apos;t sign in (they see &ldquo;You are blocked by admin.&rdquo;) and their
                plans are hidden from the marketplace. Buyers keep the plans they have.
              </p>
            </div>
            <Chip
              as="button"
              type="button"
              size="caption"
              tone="accent"
              disabled={change.isPending}
              onClick={() => setConfirming("restore")}
            >
              Restore seller
            </Chip>
          </>
        ) : (
          <>
            <div className="space-y-1">
              <Eyebrow size="micro" tone="tertiary">
                Status
              </Eyebrow>
              <Tag tone="accent">Active</Tag>
            </div>
            <div className="space-y-2 border-t border-divider pt-3">
              <Eyebrow size="micro" tone="tertiary">
                Suspend seller
              </Eyebrow>
              <Textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Reason (required, recorded with the suspension)"
                rows={2}
                maxLength={500}
                aria-label="Reason for the suspension"
              />
              <Chip
                as="button"
                type="button"
                size="caption"
                tone="muted"
                className="text-destructive"
                disabled={reason.trim().length < 3 || change.isPending}
                onClick={() => setConfirming("suspend")}
              >
                Suspend seller
              </Chip>
            </div>
          </>
        )}
      </Panel>

      <AlertDialog open={confirming !== null} onOpenChange={(o) => !o && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirming === "suspend" ? `Suspend ${sellerName}?` : `Restore ${sellerName}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirming === "suspend"
                ? "They're signed out and can't sign in again: they'll see “You are blocked by admin.” Their plans leave the marketplace. Buyers keep the plans they already have. You can restore them at any time."
                : "They can sign in again, and their live plans return to the marketplace."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={change.isPending}
              onClick={() => change.mutate(confirming === "suspend")}
              className={
                confirming === "suspend" ? "bg-destructive text-destructive-foreground" : undefined
              }
            >
              {confirming === "suspend" ? "Suspend" : "Restore"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
}
