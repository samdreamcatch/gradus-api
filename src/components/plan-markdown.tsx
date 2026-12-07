import ReactMarkdown, { type Components } from "react-markdown";
import { cn } from "@/lib/utils";

/**
 * A plan's description or notes as the coach formatted them (the app's editor writes
 * Markdown: `## heading`, `- bullets`, `1. numbers`, `**bold**`, `_italic_`). Plain text
 * from before formatting shows as it always did. No raw HTML: react-markdown escapes it.
 */
const components: Components = {
  p: ({ children }) => <p className="mb-2 last:mb-0">{children}</p>,
  h1: ({ children }) => (
    <p className="mb-1.5 mt-3 font-display text-h3 text-text-primary first:mt-0">{children}</p>
  ),
  h2: ({ children }) => (
    <p className="mb-1.5 mt-3 font-semibold text-text-primary first:mt-0">{children}</p>
  ),
  h3: ({ children }) => (
    <p className="mb-1 mt-2 font-semibold text-text-primary first:mt-0">{children}</p>
  ),
  ul: ({ children }) => <ul className="mb-2 ml-5 list-disc space-y-0.5 last:mb-0">{children}</ul>,
  ol: ({ children }) => (
    <ol className="mb-2 ml-5 list-decimal space-y-0.5 last:mb-0">{children}</ol>
  ),
  li: ({ children }) => <li className="pl-0.5">{children}</li>,
  strong: ({ children }) => <strong className="font-semibold text-text-primary">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  code: ({ children }) => (
    <code className="rounded bg-elevated px-1 font-mono text-[0.9em]">{children}</code>
  ),
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="font-medium text-accent-ink underline underline-offset-2"
    >
      {children}
    </a>
  ),
  // The editor's images (photos in the public plan-text-images bucket, or a pasted link).
  // react-markdown already drops unsafe links (javascript:…); only http(s) is shown.
  img: ({ src, alt }) =>
    typeof src === "string" && /^https?:\/\//i.test(src) ? (
      <img
        src={src}
        alt={alt ?? ""}
        loading="lazy"
        referrerPolicy="no-referrer"
        className="my-2 block max-h-96 w-auto max-w-full rounded-xl"
      />
    ) : (
      <>{alt}</>
    ),
  hr: () => null,
};

export function PlanMarkdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={cn("break-words", className)}>
      <ReactMarkdown components={components}>{text}</ReactMarkdown>
    </div>
  );
}
