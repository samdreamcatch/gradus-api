/**
 * Whether the web sells new plans (2026-11-27, Mariah: while the iPhone app
 * sells, every new consumer plan is bought through Apple). The pages read
 * this to show the App Store instead of plan buttons; `webCheckoutRefusal`
 * enforces it on the server either way.
 */
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { appStorePurchasesEnabled } from "@/lib/app-store-products";

export const getWebCheckoutState = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async (): Promise<{ closed: boolean }> => ({ closed: appStorePurchasesEnabled() }));
