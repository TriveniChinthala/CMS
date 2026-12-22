import { Fragment, type ReactNode } from "react";

// ---------------------------------------------------------------------------
// A deliberately tiny Markdown renderer for AI chat answers.
//
// WHY NOT react-markdown: this frontend has no markdown dependency at all
// (checked frontend/package.json — no react-markdown, marked, remark, rehype,
// or DOMPurify), and adding one to render model output means adding an HTML
// sanitiser too, since model output is untrusted text. That is a real
// dependency and supply-chain decision for one panel.
//
// Instead this renders the small subset a chat answer actually uses —
// paragraphs, bullet and numbered lists, headings, inline `code`, **bold**,
// *italic* and fenced code blocks — by building React elements directly. No
// HTML string is ever produced and dangerouslySetInnerHTML is never used, so
// there is no injection surface: anything the renderer does not understand is
// shown as literal text.
//
// If richer markdown is needed later, swap this for react-markdown +
// rehype-sanitize; the component boundary is here so that is a one-file change.
// ---------------------------------------------------------------------------

const INLINE = /(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`\n]+`)/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(INLINE).filter((p) => p !== "");
  return parts.map((part, i) => {
    const key = `${keyPrefix}-${i}`;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={key}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return <code key={key} className="rounded bg-muted px-1 py-0.5 text-[0.85em] font-mono">{part.slice(1, -1)}</code>;
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return <em key={key}>{part.slice(1, -1)}</em>;
    }
    return <Fragment key={key}>{part}</Fragment>;
  });
}

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let code: string[] | null = null;
  let key = 0;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push(
      <p key={`p${key++}`} className="whitespace-pre-wrap leading-relaxed">
        {renderInline(paragraph.join(" "), `p${key}`)}
      </p>,
    );
    paragraph = [];
  };
  const flushList = () => {
    if (!list || list.items.length === 0) { list = null; return; }
    const items = list.items.map((item, i) => (
      <li key={i} className="leading-relaxed">{renderInline(item, `li${key}-${i}`)}</li>
    ));
    blocks.push(list.ordered
      ? <ol key={`l${key++}`} className="list-decimal pl-5 space-y-0.5">{items}</ol>
      : <ul key={`l${key++}`} className="list-disc pl-5 space-y-0.5">{items}</ul>);
    list = null;
  };
  const flushAll = () => { flushParagraph(); flushList(); };

  for (const raw of lines) {
    if (code !== null) {
      if (raw.trim().startsWith("```")) {
        blocks.push(
          <pre key={`c${key++}`} className="rounded bg-muted p-2 overflow-x-auto text-[11px] font-mono">
            <code>{code.join("\n")}</code>
          </pre>,
        );
        code = null;
      } else {
        code.push(raw);
      }
      continue;
    }
    if (raw.trim().startsWith("```")) { flushAll(); code = []; continue; }

    const line = raw.trimEnd();
    if (line.trim() === "") { flushAll(); continue; }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushAll();
      blocks.push(
        <p key={`h${key++}`} className="font-semibold mt-1">{renderInline(heading[2]!, `h${key}`)}</p>,
      );
      continue;
    }

    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    if (bullet) {
      flushParagraph();
      if (!list || list.ordered) { flushList(); list = { ordered: false, items: [] }; }
      list.items.push(bullet[1]!);
      continue;
    }

    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ordered) {
      flushParagraph();
      if (!list || !list.ordered) { flushList(); list = { ordered: true, items: [] }; }
      list.items.push(ordered[1]!);
      continue;
    }

    flushList();
    paragraph.push(line);
  }
  if (code !== null && code.length > 0) {
    blocks.push(
      <pre key={`c${key++}`} className="rounded bg-muted p-2 overflow-x-auto text-[11px] font-mono">
        <code>{code.join("\n")}</code>
      </pre>,
    );
  }
  flushAll();

  return <div className="space-y-2 text-sm">{blocks}</div>;
}

export default Markdown;
