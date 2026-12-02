# Terms of Use and Privacy Policy: Google Play as a billing channel (PB7)

Owed by the Android PRD §6.8 H ("Terms of Use and Privacy Policy on gradussports.com: name Google Play as a billing channel beside Apple, with Google's cancellation and refund terms; say that Gradus receives the Play order and subscription state but not card details. Published before the first Play submission that sells."). Drafted 2026-11-28 against the server as built in gradus-coach-start #329 (PB2) and #330 (PB3); the Android app's billing client is being built in gradus-android.

**Where the text lives.** One copy, on gradussports.com: `src/routes/terms.tsx` and `src/routes/privacy.tsx` in **mariah-gill/design-friendly-launchpad** (decided 2026-10-11; see `policy-terms-changes-2026-10-10.md`). This app's `/terms` and `/privacy` redirect there, and `src/lib/terms.ts` holds only `CURRENT_TERMS_VERSION`, the Last Updated date the apps ask people to accept again.

**Coordinate with PR #322 "Terms version 2026-11-27 (App Store terms)".** That PR bumps the version to the Last Updated date of the App Store Terms (design-friendly-launchpad #7). The Google Play lines below belong in the **same** Terms revision if #7 has not been published yet (then one re-acceptance covers both stores); otherwise they are a further revision with their own Last Updated date and version bump. Either way: publish the site first, then the version bump, so nobody is asked to accept Terms the site does not show yet. #322 is based on the merged `feat/iap-billing-rules` branch and needs its base moved to `main` before it can merge.

## Terms of Use

| § | Change | Source |
|---|---|---|
| §8 (plans bought through a store) | Beside Apple: "On Android, Coach, Coach Pro and Team are sold as Google Play subscriptions through the Gradus app. The price shown in the app is charged by Google Play to the payment method on your Google account when you confirm the purchase, and again at the start of each billing period until you cancel." | Android PRD §6.8 A, B 9; `src/lib/play-products.ts` |
| §8 | Cancellation: "Cancel any time in Google Play (the Play Store app → your profile picture → Payments & subscriptions → Subscriptions). Cancelling stops the next charge; your plan runs to the end of the period you paid for. Deleting your Gradus account does not cancel a Google Play subscription unless you choose to stop its renewal on the deletion screen, which stops future payments and keeps the period you paid for." (Android PRD N105; the server cancels with `DEVELOPER_REQUESTED_STOP_PAYMENTS`.) | §6.8 B 10; #330 `stopPlayRenewal` |
| §8 | Refunds: "Refunds for Google Play purchases are handled by Google under Google Play's refund policy; Gradus cannot issue them. If a Google Play purchase is made for an account that already has a paid plan, or by an account that cannot hold that plan, Gradus refuses it and Google Play refunds it in full." | §6.8 B 4 (A72, N104); #329 refuse-and-refund |
| §8 | Free trials: "A free trial offered to founding coaches on Google Play converts to a paid Coach Pro subscription at the end of the trial unless cancelled in Google Play before then; the app shows the price and the conversion date before you start it." | §6.8 B 11 (`founding-pro-trial`) |
| §8 | One plan per person: "You can hold one paid plan of a kind at a time, whether bought on the web, through Apple or through Google Play. A plan bought in one place unlocks the Gradus apps and website everywhere." | §6.8 B 4, 8 |
| §8 | Grace and account hold: "If Google Play cannot collect a renewal, your plan stays on for a grace period while Google retries; fix the payment method in Google Play to keep it. After the grace period access pauses until payment succeeds or the subscription ends." | §6.8 B 7; Appendix D (14-day grace, N109) |
| §8 | Promo codes: "Google Play promotional codes are redeemed in the Google Play purchase sheet or the Play Store, not in the Gradus promo field; codes that discount web checkout do not apply to Google Play purchases." | §6.8 B 2, 11 |
| §1 | Names the Android app beside the iPhone, Apple Watch and web app (and Wear OS if the watch app ships in 1.0). | Android PRD §1 |

## Privacy Policy

| § | Change | Source |
|---|---|---|
| 2.4 | Add: "If you subscribe through Google Play, Google sends us the purchase token, order id, product and plan, the subscription's state (active, in grace, on hold, cancelled, expired, revoked), its renewal and expiry dates, whether it is a test purchase, your store country, and the account identifier the app attached to the purchase (your Gradus account id). We never receive your payment card or Google account details." | `play_subscriptions` (#329 migration `20261128120000`); §6.8 D "Reading Google" |
| 2.4 | Add, for athletes on Android: "the Google Play install identifier of a supervised user's install (Play Age Signals), so that a parent's revoked approval in Family Link can pause the account" (the Android twin of the App Store transaction id already listed). The age band itself is not stored. | Android PRD §6.13 B4; #334 `play_age_signal_installs` |
| 2.4 | Add: "Push notification tokens for Android devices (Firebase Cloud Messaging)". | #331 (`device_tokens.platform = android`) |
| 3 | Purposes: "to deliver and keep accurate the plan you bought through Google Play, including acknowledging the purchase with Google and refunding a purchase we must refuse". | §6.8 B 6, A72 |
| 4.2 | Providers: **add** Google (Google Play Billing: purchase and subscription records, acknowledgement, refunds and cancellations through the Play Developer API; Firebase Cloud Messaging for Android push; Play Age Signals for supervised installs). Google sign-in is already listed. | #329, #331, #334 |
| 4.2 | Say Google Play payments are processed by Google under Google's own terms and privacy policy, and that Gradus receives no card details. | §6.8 H |
| 7 | Retention: Google Play subscription records are kept while the subscription can still be read from Google (up to 60 days after it ends) and then as billing history with the account; deleting the Gradus account unbinds the record from the person (the purchase token stays so a later account can claim a still-running plan) exactly as for App Store records. | §6.8 B 10, D; `user_id … ON DELETE SET NULL` |
| 7 | Retention: Play install identifiers are deleted with the athlete account; revoked-install records imported from Play Console are kept to apply the parent's decision to a later binding. | #334 |

## Also owed, outside the policies

- **Play Console Data safety form:** Financial info → Purchase history stays declared, reason "Subscription status and Google Play purchase records"; no payment card data is collected by Gradus. IARC "digital purchases" → yes. (Android PRD §6.8 H, Appendix D.)
- **Play listing and review notes:** Coach, Coach Pro and Team are sold in the app through Google Play; plans bought earlier through Apple or on the website also unlock the app (multiplatform); coach invoices are records for in-person lessons and no payment moves in the app. (Android PRD §6.8 I.)
- **gradussports.com support FAQ:** the line that names only the iOS app for Settings → Plan ("In the iOS app, Settings → Plan opens this site signed in.") should say "the app" or name both platforms (Android PRD S-17).
