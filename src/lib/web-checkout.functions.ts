/**
 * Whether the web sells new plans (2026-11-27, Mariah: while an app sells,
 * every new consumer plan is bought through a store). The pages read this to
 * show the store badges instead of plan buttons; `webCheckoutRefusal`
 * enforces it on the server either way. `apple` and `play` say which apps
 * sell right now, so the page names the right one(s).
 */
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { appStorePurchasesEnabled } from "@/lib/app-store-products";
import { playPurchasesEnabled } from "@/lib/play-products";

export type WebCheckoutState = { closed: boolean; apple: boolean; play: boolean };

export const getWebCheckoutState = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async (): Promise<WebCheckoutState> => {
    const apple = appStorePurchasesEnabled();
    const play = playPurchasesEnabled();
    return { closed: apple || play, apple, play };
  });
