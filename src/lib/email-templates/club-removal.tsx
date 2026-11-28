import * as React from "react";
import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Link,
  Preview,
  Text,
} from "@react-email/components";
import parse from "html-react-parser";
import {
  button,
  buttonWrap,
  container,
  divider,
  eyebrow,
  footer,
  h1,
  link,
  main,
  sign,
  text,
} from "./_styles";
import { Header, PageInner, PageShell } from "./_layout";
import { resolveCopy, renderTemplateString } from "./copy-schema";
import type { TemplateEntry } from "./registry";

export interface ClubRemovalEmailProps {
  firstName?: string | null;
  orgName: string;
  /** Human date the free window ends, e.g. "November 19". */
  freeUntil: string;
  /**
   * `web`: free window, then the web paywall. `app`: free window, then the
   * app(s) that sell (plans are sold only there, 2026-11-27). `apple`: billed
   * through Apple, so no free window and nothing to buy. `google_play`: the
   * same for a plan billed through Google Play.
   */
  variant?: "web" | "app" | "apple" | "google_play";
  /** Which apps sell, for the `app` variant's wording and button. */
  storesSelling?: { apple: boolean; play: boolean };
  appStoreUrl?: string;
  playStoreUrl?: string;
  billingUrl?: string;
  siteUrl?: string;
  copyOverrides?: Record<string, string>;
}

export function clubRemovalSubject(
  data: { orgName?: string | null } = {},
  copyOverrides?: Record<string, string>,
): string {
  const c = resolveCopy("club-removal", copyOverrides);
  return renderTemplateString(c.subject, { orgName: data.orgName ?? "your club" });
}

export const ClubRemovalEmail = ({
  firstName,
  orgName,
  freeUntil,
  variant = "web",
  storesSelling = { apple: true, play: false },
  appStoreUrl = "https://apps.apple.com/us/app/gradus-training/id6816124994",
  playStoreUrl = "https://play.google.com/store/apps/details?id=training.gradus.app",
  billingUrl = "https://gradus.training/coach/paywall",
  siteUrl = "https://gradus.training",
  copyOverrides,
}: ClubRemovalEmailProps) => {
  const c = resolveCopy("club-removal", copyOverrides);
  const vars = {
    firstName: firstName ?? "there",
    orgName,
    freeUntil,
    billingUrl,
    siteUrl,
  };
  const storeBilled = variant === "apple" || variant === "google_play";
  const preview =
    variant === "apple"
      ? c.previewAppleBilled
      : variant === "google_play"
        ? c.previewPlayBilled
        : c.preview;
  // While both apps sell, the Android line follows the iPhone line; the button opens the App Store.
  const appBody =
    storesSelling.play && !storesSelling.apple
      ? c.bodyInAndroidApp
      : storesSelling.play
        ? `${c.bodyInApp} ${c.bodyInAppAndroidToo}`
        : c.bodyInApp;
  const body =
    variant === "apple"
      ? c.bodyAppleBilled
      : variant === "google_play"
        ? c.bodyPlayBilled
        : variant === "app"
          ? appBody
          : c.body;
  const cta = storeBilled
    ? null
    : variant === "app"
      ? storesSelling.play && !storesSelling.apple
        ? { href: playStoreUrl, label: c.ctaLabelInAndroidApp }
        : { href: appStoreUrl, label: c.ctaLabelInApp }
      : { href: billingUrl, label: c.ctaLabel };

  return (
    <Html lang="en" dir="ltr">
      <Head />
      <Preview>{renderTemplateString(preview, vars)}</Preview>
      <Body style={main}>
        <PageShell>
          <Container style={container}>
            <Header />
            <PageInner>
              <Text style={eyebrow}>{renderTemplateString(c.eyebrow, vars)}</Text>
              <Heading style={h1}>{renderTemplateString(c.heading, vars)}</Heading>
              <Text style={text}>{parse(renderTemplateString(c.intro, vars))}</Text>
              <Text style={text}>{parse(renderTemplateString(body, vars))}</Text>
              {cta && (
                <div style={buttonWrap}>
                  <Button style={button} href={cta.href}>
                    {renderTemplateString(cta.label, vars)}
                  </Button>
                </div>
              )}
              <Text style={sign}>{renderTemplateString(c.signOff, vars)}</Text>
              <Hr style={divider} />
              <Text style={footer}>
                {parse(renderTemplateString(c.footer, vars))}{" "}
                <Link href={siteUrl} style={link}>
                  gradus.training
                </Link>
              </Text>
            </PageInner>
          </Container>
        </PageShell>
      </Body>
    </Html>
  );
};

export const template = {
  component: ClubRemovalEmail,
  subject: (data: Record<string, any>) => clubRemovalSubject(data),
  displayName: "Removed from club",
  previewData: {
    firstName: "Tami",
    orgName: "Test Club",
    freeUntil: "November 19",
  },
} satisfies TemplateEntry;

export default ClubRemovalEmail;
