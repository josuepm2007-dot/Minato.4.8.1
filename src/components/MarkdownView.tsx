import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';

export function extractCodeBlocks(
  text: string
): Array<{ lang: string; code: string }> {
  const blocks: Array<{ lang: string; code: string }> = [];
  const regex = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text || '')) !== null) {
    blocks.push({ lang: match[1] || 'text', code: match[2].trimEnd() });
  }
  return blocks;
}

function renderInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={key++} className="font-semibold text-slate-50">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={key++}
          className="rounded bg-slate-800/80 px-1.5 py-0.5 font-mono text-[12px] text-sky-300"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={key++} className="italic text-slate-300">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-lg border border-slate-800 bg-[#070a11]">
      <div className="flex items-center justify-between border-b border-slate-800/80 bg-[#0d121d] px-3.5 py-1.5 text-[11.5px] text-slate-400">
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-[11.5px] text-slate-300 transition-colors hover:bg-slate-800 hover:text-white"
        >
          {copied ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
          <span>{copied ? 'Copiado' : 'Copiar'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3.5 font-mono text-[12.5px] leading-relaxed text-slate-200">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MarkdownView({ content }: { content: string }) {
  const segments: Array<
    { type: 'text'; value: string } | { type: 'code'; lang: string; code: string }
  > = [];
  const fenceRegex = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRegex.exec(content || '')) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        type: 'text',
        value: content.slice(lastIndex, match.index),
      });
    }
    segments.push({
      type: 'code',
      lang: match[1] || 'text',
      code: match[2].replace(/\n$/, ''),
    });
    lastIndex = fenceRegex.lastIndex;
  }

  if (lastIndex < (content || '').length) {
    segments.push({
      type: 'text',
      value: content.slice(lastIndex),
    });
  }

  return (
    <div className="space-y-2.5 text-[14px] leading-relaxed text-slate-200">
      {segments.map((seg, idx) => {
        if (seg.type === 'code') {
          return <CodeBlock key={`code-${idx}`} lang={seg.lang} code={seg.code} />;
        }
        const lines = seg.value.split('\n');
        return (
          <div key={`text-${idx}`} className="space-y-1.5">
            {lines.map((line, lIdx) => {
              const trimmed = line.trim();
              if (!trimmed) return <div key={lIdx} className="h-1" />;
              if (trimmed.startsWith('### ')) {
                return (
                  <h4 key={lIdx} className="pt-1.5 text-[14px] font-semibold text-sky-300">
                    {renderInline(trimmed.slice(4))}
                  </h4>
                );
              }
              if (trimmed.startsWith('## ')) {
                return (
                  <h3 key={lIdx} className="pt-2 text-[15px] font-semibold text-slate-100">
                    {renderInline(trimmed.slice(3))}
                  </h3>
                );
              }
              if (trimmed.startsWith('# ')) {
                return (
                  <h2 key={lIdx} className="pt-2 text-[16px] font-bold text-slate-50">
                    {renderInline(trimmed.slice(2))}
                  </h2>
                );
              }
              if (/^[-*]\s+/.test(trimmed)) {
                return (
                  <div key={lIdx} className="flex gap-2.5 pl-2">
                    <span className="text-slate-500">•</span>
                    <span>{renderInline(trimmed.replace(/^[-*]\s+/, ''))}</span>
                  </div>
                );
              }
              if (/^\d+\.\s+/.test(trimmed)) {
                const numMatch = trimmed.match(/^(\d+\.)\s+(.*)$/);
                return (
                  <div key={lIdx} className="flex gap-2.5 pl-2">
                    <span className="tabular-nums font-semibold text-indigo-400">
                      {numMatch?.[1]}
                    </span>
                    <span>{renderInline(numMatch?.[2] || '')}</span>
                  </div>
                );
              }
              return <p key={lIdx}>{renderInline(line)}</p>;
            })}
          </div>
        );
      })}
    </div>
  );
}
