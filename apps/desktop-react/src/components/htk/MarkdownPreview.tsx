import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

function renderInline(text: string): ReactNode[] {
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;
  const nodes: ReactNode[] = [];
  let last = 0;
  let index = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(text.slice(last, start));
    const token = match[0];
    if (token.startsWith('**')) {
      nodes.push(
        <strong key={index++} className="font-semibold text-[var(--htk-text-primary)]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('`')) {
      nodes.push(
        <code
          key={index++}
          className="rounded bg-[var(--htk-raised)] px-1 py-0.5 font-mono text-[0.92em] text-[var(--htk-signal)]"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('*')) {
      nodes.push(
        <em key={index++} className="italic">
          {token.slice(1, -1)}
        </em>,
      );
    } else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (link) {
        nodes.push(
          <span
            key={index++}
            className="text-[var(--htk-info)] underline underline-offset-2"
            title={link[2]}
          >
            {link[1]}
          </span>,
        );
      } else nodes.push(token);
    }
    last = start + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function MarkdownPreview({ text, wrap = true }: { text: string; wrap?: boolean }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (line.trimStart().startsWith('```')) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        code.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre
          key={key++}
          className={cn(
            'htk-data m-0 overflow-x-auto rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2.5 text-[12px] leading-5 text-[var(--htk-text-primary)]',
            wrap && 'whitespace-pre-wrap break-words',
          )}
        >
          {code.join('\n')}
        </pre>,
      );
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      blocks.push(
        <div
          key={key++}
          className={cn(
            'font-display font-semibold text-[var(--htk-text-primary)]',
            level === 1 && 'text-[20px]',
            level === 2 && 'text-[17px]',
            level === 3 && 'text-[15px]',
            level >= 4 && 'text-[13px]',
          )}
        >
          {renderInline(heading[2])}
        </div>,
      );
      i += 1;
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr key={key++} className="border-[var(--htk-hairline)]" />);
      i += 1;
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={key++} className="list-disc space-y-1 pl-5 text-[13px] leading-6 text-[var(--htk-text-secondary)]">
          {items.map((item, index) => (
            <li key={index}>{renderInline(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={key++} className="list-decimal space-y-1 pl-5 text-[13px] leading-6 text-[var(--htk-text-secondary)]">
          {items.map((item, index) => (
            <li key={index}>{renderInline(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote
          key={key++}
          className="border-l-2 border-[var(--htk-border-strong)] pl-3 text-[13px] italic leading-6 text-[var(--htk-text-secondary)]"
        >
          {renderInline(quote.join(' '))}
        </blockquote>,
      );
      continue;
    }
    const paragraph: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6})\s+|^\s*[-*+]\s+|^\s*\d+[.)]\s+|^\s*>\s?|^\s*```/.test(lines[i])
    ) {
      paragraph.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={key++} className="text-[13px] leading-6 text-[var(--htk-text-secondary)]">
        {renderInline(paragraph.join(' '))}
      </p>,
    );
  }
  return (
    <div className="h-full overflow-auto p-3">
      <div className="space-y-3">
        {blocks.length > 0 ? blocks : (
          <p className="text-[12px] text-[var(--htk-text-tertiary)]">Empty Markdown body</p>
        )}
      </div>
    </div>
  );
}
