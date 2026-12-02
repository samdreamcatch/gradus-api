# Gradus iOS — QA checklist (T1 onward)

The manual pass for every TestFlight build, run by Claude Code and spot-checked by Mariah (PRD §9.3, §10.6 P9). Build under test: a Release archive from `main` against **production with `API_V1_ENABLED` on**. Record results as `✅ / ❌ + note` per line, in a copy of this file named for the build number.

## 0. Accounts and setup

| Item | Value |
|---|---|
| Demo parent | `mariah.slone+1@gmail.com` (password in the shared vault) |
| Demo coach | `alyson.stemas@gmail.com` (cofounder's test coach) |
| Demo athlete (minor) | claim with the parent's athlete code from **Settings → My athletes**; username of your choice |
| Adult athlete | sign up fresh with a `+tag` email, link to the demo coach by code |
| Devices | Mariah's iPhone 17 Pro (primary), an iPad if available; the simulator only for the accessibility harness |
| Before starting | Delete the app, install the build, allow notifications when asked, keep Wi-Fi on |
| Age assurance (S3) | An iPhone on iOS 26.4 or later with Developer Mode on: Settings → Developer → Sandbox Apple Account → sign in → Manage → **Age Assurance** picks the scenario (under 13, 13–15, 16–17, 18+ self-declared or confirmed); **Revoke App Consent** sends `RESCIND_CONSENT` for `training.gradus.app`. Needs the App Store Server Notifications V2 sandbox URL set (submission kit §1). The simulator has no Declared Age Range; there, use `-GradusAgeRange under13\|teen\|teen16\|adult\|declined` |

Test-user rule: the demo accounts are flagged as test users on the server, so their errors do not reach the admin errors dashboard; use a fresh account when checking §8.

## 1. Sign-in, sign-up, onboarding (PRD §7.1)

- [ ] Sign in with email + password; wrong password shows "Error: …" inline and is announced.
- [ ] Sign in with username (athlete) + password.
- [ ] **Sign in with Apple** from the sign-in screen on a fresh Apple ID (hide-my-email on): lands on "Finish setting up" (the role chooser), not a web hand-off and not a Terms sheet; Continue stays disabled with its hint until a role is picked and the terms toggle is on; Continue as a coach → coach onboarding with the relayed email; sign out, sign in again → same account, straight to the tabs.
- [ ] **Sign up with Apple** from a sign-up form (Create an account → Parent → setup → the Apple button under Create account): dimmed with the hint until the terms toggle is on; a fresh Apple ID lands straight in parent onboarding with the athletes entered before the account. The same button with an Apple ID that already has a Gradus account signs in and says so; it does not open onboarding.
- [ ] An account with no profile (started on the web, or Apple as above) signing in with email + password: role chooser; "Sign out" there returns to sign-in; the chooser is never shown to a coach, parent or athlete.
- [ ] **No Terms sheet mid sign-up** (regression, 2026-10-02): parent and adult-athlete email sign-ups reach their onboarding with no "Our terms have changed" sheet in the way; after onboarding, Settings → Legal shows the terms accepted. The sheet still appears for an existing coach, parent or athlete after the terms version is bumped.
- [ ] Google button is hidden (no client ID yet) — confirm it does not appear.
- [ ] "Remember me" keeps the identifier after sign-out. (The Face ID lock check was dropped with the lock, PRD decision #63.)
- [ ] Coach sign-up: promo code applied (Settings → Plan shows it); terms checkbox required; onboarding: name → sports → levels/hours → invite code; sample athlete and starter plan appear for figure skating; club join skippable.
- [ ] Parent sign-up: athletes (name + birthdate) → goals → schedule per coach; kill the app mid-flow and reopen → resumes at the same step.
- [ ] Minor athlete sign-up with the parent's code: identity confirmed, username availability check debounces, password set, lands in the athlete app.
- [ ] Adult athlete sign-up → coach link by code → goals → schedule.
- [ ] **Athlete entry, birthdate first (S2, PRD §6.13 A4):** Create an account → Athlete → "I'm signing up myself" asks for the date of birth before anything else. Under 13: "Ask your parent to set you up" with "Send my parent an invite" (share sheet) and "I already have my parent's code"; back out and come in again in the same launch → still the parent-only screen; nothing is created server-side. 13–17: name plus the parent's email with the waiting-mode note; after sign-up the coach step says a coach connects once the parent confirms and Skip works; Settings → Profile shows "Waiting for your parent". 18+: name only, no email field.
- [ ] **Parent verify step in onboarding (S2, switch on):** after the parent's name and athletes, "Verify you're an adult" appears before the athletes are created; "Email me the verification link" → "Check your email…" with "Resend in 60s"; finishing the KWS check in the email (card or SSN; or opening the `/verified` link on the phone) moves the wizard to goals on its own and the athletes exist. Switch off or an already-verified parent: no step. The explanation says "a payment card or the last four digits of your Social Security number"; nothing says "card check" (decision #38).
- [ ] **Guardian claim with an unverified parent (S2):** `/g/<token>` as a signed-in, unverified parent shows the verify step above the claim button (button disabled); verified → the claim runs by itself. A `parent_unverified` refusal from the claim opens the same step instead of an error.
- [ ] **Direct notice in the flow (S5, decision #40):** the parent sign-up athletes step shows "What Gradus keeps for <first name>…" under the athlete fields ("your athletes" with two or more), ending "By continuing, you give your consent…"; "our privacy policy" opens gradus.training/privacy. The same block sits on the guardian claim above the verify step and is absent for an adult invite. Settings → My athletes → Add an athlete shows it without the consent sentence. VoiceOver reads the block as one element.
- [ ] **Declared Age Range, 13–15 or 16–17 scenario (S3, PRD §6.13 B1):** Create an account shows Apple's age-range sheet once, then only Athlete and the note "The Apple Account on this device is set up for someone under 18…"; gradus.training/signup/coach and /signup/parent links land on "Coach and parent accounts are for adults" with "Sign up as an athlete"; the athlete entry refuses an 18+ date of birth with "The Apple Account on this device says you're under 18…" and accepts a minor one (waiting mode). Sign in with Apple as a new user: the role chooser offers Athlete only; a `/g/<token>` or `/team/<token>` link shows the same block with Sign out.
- [ ] **Under-13 scenario (S3):** Athlete → "I'm signing up myself" opens straight on "Ask your parent to set you up"; a /signup/athlete/adult link does the same; "I already have my parent's code" still works.
- [ ] **18+ and decline (S3):** 18+ (self-declared or confirmed): everything as before, and a minor's typed birthdate still gets the minor flow (never loosened). Decline the sheet (or a device on iOS 18–25): the birthdate path exactly as in the S2 rows, nothing blocked. A second Create an account in the same launch does not ask again.
- [ ] Forgot password: request from the sign-in sheet (email prefilled if typed), email arrives, link completes on the web (native reset stays off until the allow-list entry exists).
- [ ] Terms gate: bump the terms version (Mariah, via admin) → blocking sheet appears on next foreground, scrolls at the largest text size, accept clears it.
- [ ] Connection celebration after a coach–athlete link; Reduce Motion → no confetti.

## 2. Universal links and invites

- [ ] `https://gradus.training/i/<coach code>` from Messages opens the app on the invite screen (signed out → sign-up carries the code; signed in as parent → connect flow).
- [ ] `/g/<token>` guardian claim and `/team/<token>` team invite open their native flows; expired tokens show the friendly state.
- [ ] `/p/<token>` shared plan opens read-only; import into the coach's library.
- [ ] `gradus://reset-password` link (once native reset is on) opens the reset cover in every phase.
- [ ] Manual code entry: the 8-character alphabet keyboard rules (no O/0/I/1 confusion), paste works.

## 3. Coach: roster, schedule, plans, voice (PRD §7.2–7.4)

- [ ] Roster week strip pages by week; today is outlined; a day's agenda lists occurrences with the athlete's flow state colour.
- [ ] Create a lesson slot (weekly / biweekly / twice monthly / monthly); edit recurring; reschedule one occurrence; cancel one; delete the series. Each change is visible on the web within a minute.
- [ ] Athlete detail sheet: title bar + Close; parent, goals, minutes, active plans, AI summary "as of" + refresh, competition results, billing.
- [ ] Add athlete with guardian email; name-conflict dialog; remove athlete (confirmed).
- [ ] **Invite recipient rule (S2, PRD §6.13 A5):** New athlete has an optional date of birth; "Who should we email?" appears only once a birthdate of 18+ is entered, otherwise the email field is the parent's and the note explains why. The roster "waiting for parent" state is not in this pass (the roster API has no guardian-claimed field yet; follow-up web wave).
- [ ] Invite code: share sheet, copy, rotate (confirmed) → old link stops working.
- [ ] Practice targets set/clear; roster limits and default expectations in Roster settings.
- [ ] Pre-lesson briefing loads, caches, refreshes.
- [ ] Lesson wrap-up prompt after a slot ends (push while backgrounded, card on foreground): Edit plan / Re-deploy / Dismiss, once per athlete per day.
- [ ] Schedule import: photograph a printed schedule → review screen announces the athlete count → commit adds slots.
- [ ] Plans list filters (Active / Drafts / Benched / Templates × athlete × sport); swipe to delete a draft (confirmed); Bench asks for confirmation; Activate goes straight through when the athlete already has two or more active plans from you (no cap, no bench or replace prompt; PRD #52).
- [ ] Plan editor: add moves from the library, reorder, inline edits, save to library, remove; template → clone.
- [ ] Voice FAB: hold to record ≤ 90 s, cancel by slide, transcript → new plan with AI-touched fields highlighted; edit mode on an open plan.
- [ ] Starter program adopt; share plan → `/p/<token>`.

## 3a. Group lessons (PRD §6.16, decision #68, GL1–GL5)

Needs migration `20261115120000_lesson_groups.sql` applied. Use a coach with at least three athletes, one of them with an active plan, and a parent account linked to one of them.

- [ ] **Create (GL2):** Create new lesson with two to eight athletes makes one card on the Schedule titled with first names (three, then "+N") and a "Group" tag; a ninth athlete is refused; the week strip counts the group once.
- [ ] **Change (GL2):** moving the group's time, changing its price, adding or removing an athlete applies to every member; removing down to one athlete leaves a private lesson.
- [ ] **One date (GL2):** on one date, mark one athlete out with "Still bill" on (the default for a group): the others' lesson is unchanged and nobody's price changes. With everyone out the date stays on the agenda as Canceled.
- [ ] **Billing (GL3):** the Bill sheet tags the group's lines "Group" and the canceller's line "Canceled · billed"; each athlete gets their own invoice at their own price; the invoice text says "Group lesson" / "Canceled, billed". A private lesson's cancel offers "Cancel, still bill" (off by default).
- [ ] **Wrap-up (GL4):** when a group of three ends there is **one** push ("Group lesson with … just ended.") and one alert, "Group lesson just ended."; Wrap up opens the group sheet with an Everyone row (Re-deploy, New plan) and a row per athlete; "Lesson didn't happen" clears all of them; the sheet closes itself when every athlete is ticked. Not now leaves one banner for the group.
- [ ] **Wrap-up offline (GL4):** with the sheet open in airplane mode, Everyone → Re-deploy shows one "Saved" message, the ticks stay, and nothing reappears as pending after reconnecting.
- [ ] **Today widget (GL5):** a group lesson is one line: first names then "+N", its time, and "Group lesson" where the practice week would be; tapping it opens the Roster. A private lesson before or after still shows its student's week.
- [ ] **Watch (GL5):** the group is one stop on the day's dial and one row in Up next ("3 left today" counts it once); its button is **Athletes**, which lists the members; each opens that athlete's lesson with Briefing and plan. The watch face reads "Greta +2".
- [ ] **Watch wrap-up:** after a group lesson ends it is one stop behind the dial ("Greta +2", ended time), not one per athlete. **Wrap up** lists who is still waiting; a row opens that athlete's own wrap-up; **No changes** keeps the plan for everyone who has one; **Didn't happen** asks first, then clears everyone left. With one athlete left the stop reads as that athlete's own lesson.
- [ ] **Import (GL5):** import a schedule where three athletes share Tuesday 4:00 PM: the review shows a **Same time** card naming them. Without tapping it, the import makes three private lessons. With **Link as a group** it makes one group card on the Schedule. Changing one athlete's time on the review removes them from the card and unlinks it. Importing the same schedule again with the link on, after one athlete was skipped the first time, completes the group. Athletes sharing an every-other-week or monthly time get no card.
- [ ] **Parent (GL5):** the parent's athlete page tags the lesson "Group lesson" and shows no other names anywhere (schedule, reminder, invoice, notification). In the lessons editor the group lesson is listed above the editable ones and can't be changed; saving the editor leaves it in place; a new or moved lesson that overlaps it is refused in the editor before anything is sent, naming both lessons (try it in Airplane Mode: nothing is queued); a lesson at exactly the group's time is left out on save.
- [ ] **VoiceOver (GL5):** the Same time card reads the names, the time and whether it is linked, and its button says who it links; the group's widget line and watch stop read "Group lesson" and every name; the parent's line reads "…, group lesson".

## 4. Messaging (PRD §7.5) — all roles

- [ ] Rooms list unread badges match the tab badge and the app icon badge.
- [ ] Send text, receive on the web in realtime; read marks update.
- [ ] Record and send a voice note (M4A); it plays on the web; its **transcript** appears under the bubble within a minute (or "Transcript coming").
- [ ] A voice note recorded on the web (WebM) shows its transcript on iOS even though it cannot play.
- [ ] Plan-tagged message from "Message coach about this plan"; tapping the tag opens the plan.
- [ ] Report a message (reason, note; "Also block" is off by default); block from the room header; blocked list in Settings; unblock.
- [ ] Airplane mode: send a message → "Waiting for a connection", reconnect → sends; delete an unsent message (confirmed).
- [ ] **Minors send text only (S2, decision #32):** signed in as a minor athlete, the composer has no microphone; VoiceOver's hint on the message field says voice notes are off for athletes under 18. A coach or parent in the same room still sees the mic.
- [ ] **Report to Gradus (S4, Guideline 1.2):** the Safe Sport panel (athlete Resources, and Settings → Safe Sport) has "Gradus Support" between the disclosures and the hotlines: Report this message, support@gradussports.com (opens Mail), "We respond within one business day", and that Gradus isn't an emergency service. Same card on the web panel. Long-press a message → Report this message → the report email reaches the team; a minor-safety reason is marked [URGENT].
- [ ] **Parent pause (S2, PRD §6.13 C):** parent pauses a coach from My athletes → that athlete's room shows the paused notice instead of the composer for the parent, the coach and the athlete; a send attempted from the web answers with the server's own words; Resume restores the composer on the next open.

## 5. Sessions (parent and athlete) (PRD §7.6)

- [ ] Start a session: timer runs, screen stays awake on the timer screen, the persistent bar follows to other tabs.
- [ ] **Live Activity** appears on the Lock Screen and Dynamic Island; pause/resume update it; End removes it.
- [ ] Background the app for 10 minutes, kill it, reopen → the timer resumes from the timestamp.
- [ ] Discard × asks for confirmation; End → feedback sheet: the submit button says why it is disabled until a state is picked; Cancel asks before discarding.
- [ ] Submit feedback offline → queued; reconnect → the coach's plan shows the flow state.

## 5a. Athlete-authored plans (PRD §6.14, §10.10 AP4, decision #35)

Run on a build that carries web AP1/AP2 (migration applied, API published) and iOS AP3. Use an adult athlete, then a 13–17 athlete, then a parent and a coach linked to each.

- [ ] **Create:** Plans tab → "+" opens an empty editor with the title being edited; the Activate button is disabled and says why ("Give the plan a name…", then "Add at least one move…"). Name it, add moves from the library → Activate → back on the list, captioned **Mine**, with no coach line.
- [ ] **Library:** the Library segment lists only the curriculum for the athlete's sport(s), grouped by category, searchable, read-only; an athlete with no sport on their goals sees the empty state that points to Goals. No way to create, edit or archive a library move.
- [ ] **Editor:** edit title, notes, a move's target/cue/why, reorder, remove a move (no "why?" prompt), bench (no prompt, no cap: activate three plans, none is benched), delete a draft or benched plan; an active plan asks to be benched first. There is no assignment row, no template option and no "save to library".
- [ ] **Drafts and filters:** a draft shows under Status → Drafts and opens in the editor; "Mine" filters to the athlete's own plans; the coach filter never lists the athlete as a coach.
- [ ] **Practice:** an own active plan opens the runner (timer, feedback sheet) with an Edit button; the timer toast never says "Coach …"; there is no "Message coach".
- [ ] **Voice (adult athlete):** the mic on the Plans tab and in the editor builds a draft / edits the plan; the overlay says Gradus doesn't store the recording; the plan shows "What you dictated" with the same promise; a spoken athlete name is ignored. Offline: the recording isn't kept on the device; a message says to dictate again once back online. **Server:** nothing in the logs but counts (`[voice] applied (athlete)`), no audio in storage.
- [ ] **No voice under 18 (decision #48):** signed in as a minor athlete (and as an athlete with no birthdate on file), the Plans tab and the editor show no microphone, only "+" and typing; on the watch, Home shows Drafts but no "Record a plan". **Server:** a forced `POST /athlete/voice/build-plan` or `POST /voice/transcribe` from that login answers 403 `text_only`, and the transcription service gets no request.
- [ ] **Share and adopt:** an active own plan → Share → a link whose public page reads "Plan by *first name*" (no last name anywhere). Open it signed in as another athlete → "Add to my plans" → the copy lands **active**, titled "… (from *first name*)". As a coach → "Save to my library" (a benched template, as before). A coach rostered to the author **cannot** mint a link for the athlete's plan.
- [ ] **Coach and parent views:** a rostered coach sees the plan on the athlete's detail captioned "By *first name*", read-only, only while active or benched (never a draft); a parent sees it as "By *first name*" and can log practice on it. Nothing here appears on the web (PWA unchanged).
- [ ] **Offline:** edit title, notes and moves offline → "Saved — it syncs when you're back online"; reconnect → the edits land once each. Activating offline queues the status change; creating a plan and adding moves from the library need the network and say so.
- [ ] **Paused athlete** (sandbox `RESCIND_CONSENT`): they can still read their plans; creating, editing, activating, sharing and voice are refused with the paused message; their old share links stop resolving.
- [ ] **Accessibility:** VoiceOver reads each control with a label and state; the blocker text is read; at the largest text size nothing is cut off (move names wrap, the action bar and the voice overlay stack, the overlay scrolls); Increase Contrast and dark appearance keep every control legible; targets are at least 44 pt; Reduce Motion shows no animation.

## 5b. Read this plan aloud (PRD §6.15, W1 iPhone; decision #47)

Any role, any plan with moves. On the device, download one Premium American English voice first (Settings → Accessibility → Spoken Content → Voices → English), then repeat the voice rows without it.

- [ ] **Interrupted sample:** start a sample, then trigger Siri or a call → the button goes back to Play; a sample also stops when Gradus goes to the background.
- [ ] **Read:** plan detail → "Read this plan aloud" → the player bar pins to the bottom; the title, then each move with its target, cue and why, in order; the move being read is highlighted and scrolled to; Previous, Pause/Resume, Next, Repeat and the three speeds work; Done closes it and VoiceOver returns to the start button.
- [ ] **Automatic voice:** with no voice chosen, Settings → Device → Read-aloud voice shows "Automatic (*name* · *quality*)"; the most natural American English voice installed is the one that reads, a woman's when a natural (Enhanced or Premium) woman's voice is installed, even if a man's voice is Premium. With only Standard voices, the Automatic row says to download a Premium voice.
- [ ] **Choose a voice:** pick another voice → the checkmark moves, the Device row shows its name and quality, and the next read uses it. Each row's play button speaks a short sample in that voice; tapping it again (or leaving the screen) stops it. Automatic goes back to the default.
- [ ] **Voice removed:** delete the chosen voice in iOS Settings, return to Gradus → the Device row and the picker fall back to Automatic, and reads use the Automatic voice (not the system default).
- [ ] **Accessibility:** VoiceOver reads each voice as its name, quality and language, with "Selected" on the chosen one, and each sample button as "Play a sample of *name*, *quality*" (two qualities of one name, such as Samantha Standard and Enhanced, are told apart); at the largest text size the rows wrap and nothing is cut off.

## 6. Parent and athlete settings (PRD §7.7–7.8)

- [ ] My athletes: edit name/birthdate, invite code + claim link (minors), add/remove athlete (confirmed).
- [ ] Coaches per athlete: link by code with preview, unlink (confirmed), update sports, primary coach per sport, coach visibility toggles.
- [ ] Goals editor (parent) and the athlete's own level/season-goal editor; motivation card ≤ 500 chars.
- [ ] Practice schedule per coach; reset a minor athlete's password (confirmed).
- [ ] Team plan status; guardians: invite, resend, revoke (confirmed), remove; a guardian sees the same rooms, plans and sessions.
- [ ] **Verification in parent Settings (S2, decision #34):** switch on and unverified → a "Verification" group with the required copy; switch off but KWS configured → the opt-in copy ("Soon, every parent…"); verified (including legacy parents) → no group. "Email me the verification link" → waiting state → the group disappears when the webhook lands, without leaving the screen. KWS not configured → the step says it isn't switched on yet and offers no button.
- [ ] **Login code waits for verification (S2):** with the switch on, an unverified parent's minor shows "…login code appears here once you've verified" instead of a code; after verification the code appears.
- [ ] **Pause/Resume messaging per coach (S2):** the coach's ⋯ menu on My athletes → athlete has "Pause messaging"; the row shows a "Messaging paused" tag; "Resume messaging" clears it. Offline → "You're offline" and nothing changes.

## 7. Resources, Live Board, billing, settings (PRD §7.9–7.12)

- [ ] Library PDFs open in the viewer, cache for offline, share; coach upload and delete.
- [ ] Ask Gradus (parent persona and youth persona); save an answer; remove (confirmed); minors cannot reach Ask Gradus.
- [ ] Safe Sport panel: call/text/website actions say they leave the app.
- [ ] Live Board: open a live competition by code; follow a skater; attendance is recorded (recap prompt next day); **Live Activity** for a followed skater starts from a push without the app open, updates on scores, ends with the event.
- [ ] Home Screen widget shows the followed skater's lane; tapping opens the board.
- [ ] Competition results linking, post-event card ("No one competed" confirmed), generate a plan from results.
- [ ] Billing: plan status banners; "Manage your plan" opens Safari (web plans; purchases are §7b); athlete rates, draft invoice from lessons, create, mark paid, share, delete unpaid (confirmed).
- [ ] Settings: profile, appearance (light/dark/system), account & security (change password, change email, **delete account** — the impact preview lists everything, typed confirmation, and for a Sign in with Apple account the Apple credential is revoked: Settings → Apple ID → Sign in with Apple no longer lists Gradus), device (push toggle reflects the permission state), legal (opens Safari, licenses screen), feedback, sign out, connections hub, pending changes.

## 7a. Invoice currency (PRD decision #69)

Needs migration `20261121120000_invoice_currency.sql` applied. The server and the web screens are built. The app's part (the Settings row, the symbol in the amount fields, amounts in the chosen currency) is **gradus-ios: in progress**: until that build is on TestFlight, set the currency with `PUT /api/v1/me/invoice-currency` and run the server and web lines; the last three lines are the pass for the app once it lands. Use a coach with an athlete who has a rate and at least one invoice created while the coach was in US dollars.

- [ ] **Default:** a coach who has never chosen is in US dollars: `GET /me` carries `invoiceCurrency: "USD"`, and every amount and every shared invoice reads exactly as it did before (no code on the Total line).
- [ ] **Set (server):** `PUT /me/invoice-currency` with `{ "currency": "GBP" }` answers 200 `{ "invoiceCurrency": "GBP" }` and `GET /me` then reports it. Any code outside USD, CAD, AUD, NZD, GBP answers 400 `validation_failed`; a parent or athlete session answers 403 `wrong_role`. Before the migration is applied the write answers 503 `unavailable` and `/me` has no `invoiceCurrency`.
- [ ] **Web, a coach in pounds:** reload the web after the `PUT` (an open tab keeps its copy of the coach's currency for five minutes). The athlete page's Invoicing section shows the rate as "£70 per session"; the Create invoice sheet, opened from there or from Roster → Billing (which lists athletes and recent invoice totals, no rate), shows the draft total in pounds; the rate field is labelled "Amount". A new invoice reads "£" in the list, the detail and the shared text, and the shared text's last amount line reads "Total: £140.00 GBP".
- [ ] **Earlier invoices keep their currency:** the invoice created in dollars still reads "$" in the list, the detail and its shared text ("Total: $140.00", no code) after the switch to pounds, and marking it paid or unpaid does not change that. `GET /coach/invoices/{id}` carries `currency: "USD"` for it and `"GBP"` for the new one.
- [ ] **Create right after a switch (web):** with the web's Create invoice sheet already open in dollars, switch to pounds with the `PUT`, then Create & share without reloading: the "Invoice created" text and what is shared read "£" and "Total: … GBP", the same as the invoice's detail afterwards (`POST /coach/invoices` answers with the new invoice's `currency`).
- [ ] **A shared symbol:** with Canadian, Australian or New Zealand dollars every amount reads "$" and the shared text's Total line ends with the code ("Total: $140.00 CAD").
- [ ] **Nothing is converted:** switching currency changes the symbol only; the stored rate, lesson prices and every invoice total keep their numbers.
- [ ] **App, Settings (gradus-ios: in progress):** Settings → Coaching shows "Invoice currency" under Connections with the value "US dollar · $"; it opens a list of the five currencies with the caption "Amounts aren't converted."; choosing one saves. The row is hidden only while the app has never been given a currency (a server without the migration); one `GET /me` without `invoiceCurrency` after that (its read failed) hides nothing and leaves every amount in the currency already chosen. Offline or on a failed save the earlier choice comes back.
- [ ] **App, amounts (gradus-ios: in progress):** after choosing pounds, without relaunching: the rate, a lesson's price, To bill, the Bill sheet's lines and total, and a new invoice all read "£"; the three amount fields show the symbol inside the field; the price field's helper reads "Leave it empty to bill each athlete their normal rate."; the shared invoice text matches the web's character for character for an invoice of ordinary private lessons (on a group lesson's line and a billed cancellation's the app adds its #68 note after the amount, which the web's text does not have).
- [ ] **App, VoiceOver (gradus-ios: in progress):** the Settings row reads its name and the chosen currency, each choice says whether it is selected, and the symbol inside an amount field is not read as a separate element.

## 7b. In-App Purchase (PRD decision #70, §6.8)

Needs the IAP migration applied, `APPLE_IAP_ENABLED=true`, and the six products in App Store Connect. Use a **Sandbox Apple Account** on a device (a month lasts minutes) for renewals, failed payments and refunds. On TestFlight every subscription renews **daily**, up to six times, whatever its length.

- [ ] **Switch off:** with `APPLE_IAP_ENABLED` off, someone with no Apple plan sees PRD §6.8 E: no price, no buy button, and no link to buy or choose a plan on the web; "Manage your plan at gradus.training" shows only to someone with a live web plan, on the US storefront. Someone **with** an Apple plan keeps access, Restore and Manage, sees no web link, and a purchase made just before the switch went off still lands.
- [ ] **Coach buys:** Settings → Plan → Coach Pro monthly. Apple's sheet shows the price the paywall showed; after it, the plan reads Coach Pro and the roster cap is 50 without relaunching. The web (Settings) says it is billed through Apple and has no Stripe portal button.
- [ ] **New coach:** sign up after the Founding cutoff; the paywall appears once after onboarding and Continue leaves without buying.
- [ ] **Founding coach:** the free Coach plan is claimed for free; the paywall offers Coach Pro only. An offer code redeemed in Apple's sheet starts the trial and the plan reads "Trial until …". Unlike the web trial, it renews into paid Coach Pro unless the coach cancels: check the paywall and Apple's sheet say so.
- [ ] **Upgrade, downgrade:** Coach → Coach Pro is immediate; Coach Pro → Coach, and monthly ↔ yearly, change at the next renewal and say so.
- [ ] **Cancel and expire:** cancel in the manage sheet; access stays until the end date; after it, the plan is off, the roster cap is 5 again, and the paywall returns (a founding coach is back on the free Coach plan).
- [ ] **Failed payment:** (sandbox: turn off "Allow Purchases & Renewals") grace shows the past-due banner and keeps access; after grace access ends; paying again restores it.
- [ ] **Refund:** Request a refund (beside Manage); in sandbox it is approved and access ends. A refund of an earlier period changes nothing.
- [ ] **Ask to Buy / pending:** a one-time "Waiting for approval" message, nothing unlocks, and the paywall works normally afterwards; approval unlocks it with the app closed (sandbox approval needs a recent iOS).
- [ ] **Restore** on a second device, same Gradus account: access is already there; Restore says so. From a *different* Gradus account on the same Apple Account: refused, with "belongs to another Gradus account", and nothing moves.
- [ ] **No network at purchase:** buy, kill the network before the server answers, relaunch online: the plan appears once and is charged once.
- [ ] **Web sells nothing new (2026-11-27):** with the switch on, a coach with no plan on gradus.training/coach/paywall sees "Plans are sold in the Gradus iPhone app." and "Subscribe in the iPhone app" buttons to the App Store, no promo field and no Stripe checkout; the parent Team page the same. A coach already paying on the web still switches tiers and opens the billing portal. With the switch off, the web sells as before.
- [ ] **Lifetime 100%-off code:** sign up in the app with an active 100%-off forever code: it is applied (no "isn't available in the app"), and the coach lands unlocked on the Coach tier with no purchase. A partial or months-free code answers "That code isn't available in the app."
- [ ] **Club removal email:** a club admin removes (a) a coach billed through Apple: email says the Apple plan carries on, no free days, no button; (b) a coach with no plan, switch on: 90 free days, then the iPhone app, App Store button, no WELCOME_BACK; (c) same with the switch off: the old email (free days, WELCOME_BACK, web paywall).
- [ ] **No double billing:** a coach paying on the web sees no buy button, and why; a coach paying through Apple is refused by the web paywall and told why. Same for Team.
- [ ] **Two Gradus accounts, one Apple Account:** signed in as the second coach, the paywall says the Apple Account already pays for another Gradus account and offers no Buy.
- [ ] **Founding coach on Apple Coach Pro:** "Switch to free Coach" opens Apple's sheet, does not say Pro ends now, and the free plan returns at the period end.
- [ ] **Club:** an Apple-billed coach joins a club: covered at once, a renewal afterwards does not undo it, asked to cancel, reminder stays until auto-renew is off and then disappears.
- [ ] **Delete account** with an Apple plan: says billing continues through Apple, opens the manage sheet, and still deletes if chosen.
- [ ] **Parent buys Team:** the co-parent invite works right away; an athlete, adult or minor, never sees a price or paywall anywhere, including from a deep link.
- [ ] **Paywall contents:** plan, what is included, price per period (largest), renewal sentence, Terms, Privacy, Restore; all read by VoiceOver in that order; largest Dynamic Type; light and dark; no web price and no web purchase link.

## 8. Cross-cutting

- [ ] **Push:** new message, new/activated plan, invite accepted, lesson reminder, wrap-up prompt, recap prompt each arrive with the right copy and deep-link to the right screen; tapping while the app is killed opens the target.
- [ ] **`RESCIND_CONSENT` (S3, PRD §6.13 B4), sandbox:** sign in on a TestFlight build as a minor athlete on the sandbox device (that sign-in binds the download), then Sandbox Apple Account → Revoke App Consent → `training.gradus.app`. Within minutes: the parent and every linked coach get "…'s Gradus account is paused" pushes (parent → My athletes, coach → Roster); the athlete's Settings → Profile shows "Your account is paused"; the parent's athlete page shows "Account paused"; sends in that athlete's rooms are refused with the server's message; Lovable → Cloud → Logs has no `[app-store] … refused` line. Revoking again sends no second push (the athlete is already paused).
- [ ] **Restore after `RESCIND_CONSENT` (PRD §12 #29), sandbox:** after the row above, open web Admin → Membership → **Paused athletes**. The athlete is listed with the pause date, the parent and "restores to active". **Restore account** stays disabled until the support-request note has 3+ characters; restore. The row disappears; the athlete's Settings no longer shows "Your account is paused" and their rooms accept sends again. Sign out and back in on the same device (the app re-reports the download): the athlete is **not** paused again. A sibling on the same download, if any, stays listed until restored. Revoke App Consent again from the sandbox account: the restored athlete is paused again.
- [ ] **Significant change (S3, PRD §6.13 B2–B3):** 1.0 ships no significant change, so on a device this only appears after an App Store age-rating change. Under-13/13–17 sandbox scenario with a pending change: "Ask a parent to approve this update" covers the app; "Ask my parent" sends Apple's request; approving on the parent's device opens the app; declining shows the declined line and "Ask again". 18+ "significant change applicable": Apple's acknowledgment sheet once. Simulator check: `-GradusSignificantChange "<text>"`.
- [ ] **No Apple Account prompt (S3 regression):** on a device or simulator signed out of the App Store, launching the app as any role never shows "Sign in to Apple Account".
- [ ] Badge count clears when the rooms are read.
- [ ] Presence: coach shows as recently seen on the web after the app foregrounds.
- [ ] Feature flags from `/meta/config` (paywall, Coach Pro, Founding cutoff, minimum version); the force-update screen appears when the minimum version is raised and its button opens Safari.
- [ ] Error boundaries: pull the network mid-load on each tab → "Try again" recovers.
- [ ] **Error reporting:** trigger a caught error on a non-test account (e.g. open a plan link with a bad token) → it appears in the admin errors dashboard tagged `platform=ios` with version and build; after a forced crash (debug menu), the MetricKit diagnostic arrives on the next launch.
- [ ] Haptics on primary actions and outcomes; none on scroll.
- [ ] Landscape on every tab and in the Live cover. iPad (1.0 is iPhone only, decision #50): the app opens in an iPhone-sized window and works; Live as a tab and split-screen come back with iPad.

## 9. Offline scenarios (airplane mode)

- [ ] Launch with no network: cached roster, plans, rooms, library render with the offline banner; the Live Board shows the last snapshot with its age.
- [ ] Make changes offline (lesson slot, plan edit, message, feedback) → Pending changes screen lists them → reconnect → they sync in order, conflicts surface as toasts.
- [ ] Kill the app while offline with pending changes → reopen → still pending → sync on reconnect.
- [ ] Sign out while offline is refused with a clear message (pending changes would be lost).

## 10. Accessibility spot checks

Run `docs/device-accessibility-script.md` (gradus-ios repo) once per build: VoiceOver, Switch Control, Voice Control, Full Keyboard Access, largest text size, Increase Contrast, Reduce Motion, iPad.

## 11. Sign-off

| Build | Date | Sections passed | Blockers | Signed |
|---|---|---|---|---|
| | | | | |
