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
   * iPhone app (plans are sold only there, 2026-11-27). `apple`: billed
   * through Apple, so no free window and nothing to buy.
   */
  variant?: "web" | "app" | "apple";
  appStoreUrl?: string;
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
  appStoreUrl = "https://apps.apple.com/us/app/gradus-training/id6816124994",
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
  const preview = variant === "apple" ? c.previewAppleBilled : c.preview;
  const body = variant === "apple" ? c.bodyAppleBilled : variant === "app" ? c.bodyInApp : c.body;
  const cta =
    variant === "apple"
      ? null
      : variant === "app"
        ? { href: appStoreUrl, label: c.ctaLabelInApp }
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
