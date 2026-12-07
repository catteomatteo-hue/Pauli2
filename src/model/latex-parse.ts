/**
 * Pure structured Markdown & LaTeX block/inline parsers for Pauli's A4
 * Base Level (`PrimaryFlowSource`).
 *
 * Pure: no DOM, no Obsidian.
 */

import { sanitizeFlowColor } from "./flow-color";

export type FlowInlineToken =
  | { kind: "text"; text: string }
  | { kind: "bold"; children: FlowInlineToken[] }
  | { kind: "italic"; children: FlowInlineToken[] }
  | { kind: "code"; text: string }
  | { kind: "math"; latex: string }
  | { kind: "link"; text: string; target: string }
  | { kind: "underline"; children: FlowInlineToken[] }
  | { kind: "color"; color: string; children: FlowInlineToken[] }
  | { kind: "break" };

export type FlowBlockKind =
  | "title"
  | "heading"
  | "paragraph"
  | "list"
  | "quote"
  | "code"
  | "math"
  | "rule";

export interface FlowBlock {
  /** Deterministic block id anchored in sequence (`b1`, `b2`, ...). */
  id: string;
  kind: FlowBlockKind;
  /** Heading level (1..6) for `heading`, or 0 otherwise. */
  level: number;
  /** Ordered list vs unordered list when `kind === "list"`. */
  ordered?: boolean;
  /** Starting index for ordered lists (defaults to 1). */
  startNumber?: number;
  /** Individual items for `list` blocks. */
  items?: FlowInlineToken[][];
  /** Raw source slice `[startOffset, endOffset)` inside `PrimaryFlowSource.source`. */
  startOffset: number;
  endOffset: number;
  /** Raw source text for this block. */
  raw: string;
  /** Inline tokens for paragraph, heading, quote, title. */
  tokens?: FlowInlineToken[];
  /** Subtitle / author / date lines for LaTeX `\maketitle` title block. */
  meta?: string[];
  /** Display LaTeX math expression (without delimiters) when `kind === "math"`. */
  latex?: string;
  /** Code block language or text when `kind === "code"`. */
  language?: string;
  codeText?: string;
}

const MAX_INLINE_DEPTH = 6;

function findClosingBrace(src: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < src.length) {
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function unescapeLatexText(raw: string): string {
  return raw
    .replace(/\\([&%$#_{}])/g, "$1")
    .replace(/\\textbackslash\{\}/g, "\\")
    .replace(/\\textasciitilde\{\}/g, "~")
    .replace(/---/g, "\u2014")
    .replace(/--/g, "\u2013")
    .replace(/``/g, "\u201c")
    .replace(/''/g, "\u201d")
    .replace(/~/g, "\u00a0");
}

function pushText(out: FlowInlineToken[], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === "text") last.text += text;
  else out.push({ kind: "text", text });
}

/** Parse LaTeX inline markup: `\textbf`, `\textit`, `\emph`, `\texttt`, `\underline`, `\href`, `$...$`, `\(...\)`, `\\`. */
export function parseLatexInline(input: string, depth = 0): FlowInlineToken[] {
  const out: FlowInlineToken[] = [];
  if (depth > MAX_INLINE_DEPTH) {
    pushText(out, unescapeLatexText(input));
    return out;
  }
  let i = 0;
  let plainStart = 0;
  const flushPlain = (end: number): void => {
    if (end > plainStart) pushText(out, unescapeLatexText(input.slice(plainStart, end)));
  };

  while (i < input.length) {
    const ch = input[i];
    // Escaped special chars
    if (ch === "\\" && i + 1 < input.length) {
      const next = input[i + 1];
      if (next === "\\") {
        flushPlain(i);
        out.push({ kind: "break" });
        i += 2;
        if (input[i] === "[") {
          const closeBracket = input.indexOf("]", i);
          if (closeBracket >= 0) i = closeBracket + 1;
        }
        plainStart = i;
        continue;
      }
      if (next === "(") {
        const endMath = input.indexOf("\\)", i + 2);
        if (endMath >= 0) {
          flushPlain(i);
          out.push({ kind: "math", latex: input.slice(i + 2, endMath).trim() });
          i = endMath + 2;
          plainStart = i;
          continue;
        }
      }
      if ("&%$#_{}".includes(next)) {
        i += 2;
        continue;
      }
      const cmdMatch = /^\\([a-zA-Z]+)\*?/.exec(input.slice(i));
      if (cmdMatch) {
        const cmd = cmdMatch[1];
        let argStart = i + cmdMatch[0].length;
        while (argStart < input.length && input[argStart] === " ") argStart++;
        if (input[argStart] === "{") {
          const argEnd = findClosingBrace(input, argStart);
          if (argEnd > argStart) {
            const inner = input.slice(argStart + 1, argEnd);
            if (cmd === "textbf" || cmd === "bf") {
              flushPlain(i);
              out.push({ kind: "bold", children: parseLatexInline(inner, depth + 1) });
              i = argEnd + 1;
              plainStart = i;
              continue;
            }
            if (cmd === "textit" || cmd === "emph" || cmd === "it") {
              flushPlain(i);
              out.push({ kind: "italic", children: parseLatexInline(inner, depth + 1) });
              i = argEnd + 1;
              plainStart = i;
              continue;
            }
            if (cmd === "texttt") {
              flushPlain(i);
              out.push({ kind: "code", text: unescapeLatexText(inner) });
              i = argEnd + 1;
              plainStart = i;
              continue;
            }
            if (cmd === "underline") {
              flushPlain(i);
              out.push({ kind: "underline", children: parseLatexInline(inner, depth + 1) });
              i = argEnd + 1;
              plainStart = i;
              continue;
            }
            if (cmd === "href") {
              let secondStart = argEnd + 1;
              while (secondStart < input.length && input[secondStart] === " ") secondStart++;
              if (input[secondStart] === "{") {
                const secondEnd = findClosingBrace(input, secondStart);
                if (secondEnd > secondStart) {
                  flushPlain(i);
                  out.push({
                    kind: "link",
                    target: inner.trim(),
                    text: unescapeLatexText(input.slice(secondStart + 1, secondEnd)),
                  });
                  i = secondEnd + 1;
                  plainStart = i;
                  continue;
                }
              }
            }
            if (cmd === "url") {
              flushPlain(i);
              out.push({ kind: "link", target: inner.trim(), text: inner.trim() });
              i = argEnd + 1;
              plainStart = i;
              continue;
            }
            if (cmd === "textcolor" || cmd === "color") {
              const colorHex = sanitizeFlowColor(inner);
              let secondStart = argEnd + 1;
              while (secondStart < input.length && input[secondStart] === " ") secondStart++;
              if (colorHex && input[secondStart] === "{") {
                const secondEnd = findClosingBrace(input, secondStart);
                if (secondEnd > secondStart) {
                  flushPlain(i);
                  out.push({
                    kind: "color",
                    color: colorHex,
                    children: parseLatexInline(input.slice(secondStart + 1, secondEnd), depth + 1),
                  });
                  i = secondEnd + 1;
                  plainStart = i;
                  continue;
                }
              }
            }
          }
        }
        // Standalone text commands like \newline or \par
        if (cmd === "newline") {
          flushPlain(i);
          out.push({ kind: "break" });
          i += cmdMatch[0].length;
          plainStart = i;
          continue;
        }
      }
      i += 2;
      continue;
    }

    if (ch === "$" && input[i + 1] !== "$") {
      let end = i + 1;
      while (end < input.length) {
        if (input[end] === "\\" && end + 1 < input.length) {
          end += 2;
          continue;
        }
        if (input[end] === "$") break;
        end++;
      }
      if (end < input.length && input[end] === "$") {
        flushPlain(i);
        out.push({ kind: "math", latex: input.slice(i + 1, end).trim() });
        i = end + 1;
        plainStart = i;
        continue;
      }
    }

    i++;
  }
  flushPlain(input.length);
  return out;
}

/** Parse Markdown inline formatting: `**bold**`, `*italic*`, `` `code` ``, `$math$`, `[text](url)`. */
export function parseMarkdownInline(input: string, depth = 0): FlowInlineToken[] {
  const out: FlowInlineToken[] = [];
  if (depth > MAX_INLINE_DEPTH) {
    pushText(out, input);
    return out;
  }
  let i = 0;
  let plainStart = 0;
  const flushPlain = (end: number): void => {
    if (end > plainStart) pushText(out, input.slice(plainStart, end));
  };

  while (i < input.length) {
    const ch = input[i];
    if (ch === "\\" && i + 1 < input.length) {
      flushPlain(i);
      pushText(out, input[i + 1]);
      i += 2;
      plainStart = i;
      continue;
    }
    if (ch === "<") {
      const spanOpen = /^<span\b[^>]*\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/i.exec(
        input.slice(i),
      );
      if (spanOpen) {
        const styleText = spanOpen[1] ?? spanOpen[2] ?? "";
        const colorMatch = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(styleText);
        const colorHex = colorMatch ? sanitizeFlowColor(colorMatch[1]) : null;
        const afterOpen = i + spanOpen[0].length;
        const closeIdx = input.toLowerCase().indexOf("</span>", afterOpen);
        if (colorHex && closeIdx >= afterOpen) {
          flushPlain(i);
          out.push({
            kind: "color",
            color: colorHex,
            children: parseMarkdownInline(input.slice(afterOpen, closeIdx), depth + 1),
          });
          i = closeIdx + "</span>".length;
          plainStart = i;
          continue;
        }
      }
    }
    if (ch === "`") {
      const close = input.indexOf("`", i + 1);
      if (close > i) {
        flushPlain(i);
        out.push({ kind: "code", text: input.slice(i + 1, close) });
        i = close + 1;
        plainStart = i;
        continue;
      }
    }
    if (ch === "$" && input[i + 1] !== "$") {
      let end = i + 1;
      while (end < input.length) {
        if (input[end] === "\\" && end + 1 < input.length) {
          end += 2;
          continue;
        }
        if (input[end] === "$") break;
        end++;
      }
      if (end < input.length && input[end] === "$") {
        flushPlain(i);
        out.push({ kind: "math", latex: input.slice(i + 1, end).trim() });
        i = end + 1;
        plainStart = i;
        continue;
      }
    }
    if ((ch === "*" && input[i + 1] === "*") || (ch === "_" && input[i + 1] === "_")) {
      const delim = input.slice(i, i + 2);
      const close = input.indexOf(delim, i + 2);
      if (close > i + 2) {
        flushPlain(i);
        out.push({
          kind: "bold",
          children: parseMarkdownInline(input.slice(i + 2, close), depth + 1),
        });
        i = close + 2;
        plainStart = i;
        continue;
      }
    }
    if ((ch === "*" || ch === "_") && input[i + 1] !== ch && input[i + 1] !== " ") {
      const close = input.indexOf(ch, i + 1);
      if (close > i + 1 && input[close - 1] !== " ") {
        flushPlain(i);
        out.push({
          kind: "italic",
          children: parseMarkdownInline(input.slice(i + 1, close), depth + 1),
        });
        i = close + 1;
        plainStart = i;
        continue;
      }
    }
    if (ch === "[") {
      const closeLabel = input.indexOf("]", i + 1);
      if (closeLabel > i && input[closeLabel + 1] === "(") {
        const closeUrl = input.indexOf(")", closeLabel + 2);
        if (closeUrl > closeLabel + 1) {
          flushPlain(i);
          out.push({
            kind: "link",
            text: input.slice(i + 1, closeLabel),
            target: input.slice(closeLabel + 2, closeUrl).trim(),
          });
          i = closeUrl + 1;
          plainStart = i;
          continue;
        }
      }
    }
    if (ch === "\n") {
      flushPlain(i);
      out.push({ kind: "break" });
      i++;
      plainStart = i;
      continue;
    }
    i++;
  }
  flushPlain(input.length);
  return out;
}

interface LineEntry {
  text: string;
  start: number;
  end: number;
}

function splitLinesWithOffsets(source: string): LineEntry[] {
  const lines: LineEntry[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") {
      lines.push({ text: source.slice(start, i).replace(/\r$/, ""), start, end: i + 1 });
      start = i + 1;
    }
  }
  if (start <= source.length) {
    lines.push({ text: source.slice(start).replace(/\r$/, ""), start, end: source.length });
  }
  return lines;
}

/** Parse Markdown source into ordered structural {@link FlowBlock}s. */
export function parseMarkdownBlocks(source: string): FlowBlock[] {
  if (!source.trim()) return [];
  const lines = splitLinesWithOffsets(source);
  const blocks: FlowBlock[] = [];
  let seq = 0;
  const nextId = (): string => `b${++seq}`;
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx];
    const trimmed = line.text.trim();
    if (!trimmed) {
      idx++;
      continue;
    }

    // Fenced code block
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fence) {
      const marker = fence[1];
      const language = fence[2].trim();
      const startOffset = line.start;
      const codeLines: string[] = [];
      idx++;
      while (idx < lines.length && !lines[idx].text.trim().startsWith(marker)) {
        codeLines.push(lines[idx].text);
        idx++;
      }
      const endOffset = idx < lines.length ? lines[idx].end : lines[lines.length - 1].end;
      if (idx < lines.length) idx++;
      blocks.push({
        id: nextId(),
        kind: "code",
        level: 0,
        startOffset,
        endOffset,
        raw: source.slice(startOffset, endOffset),
        language,
        codeText: codeLines.join("\n"),
      });
      continue;
    }

    // Display math block $$ ... $$
    if (trimmed.startsWith("$$")) {
      const startOffset = line.start;
      if (trimmed.length > 4 && trimmed.endsWith("$$")) {
        blocks.push({
          id: nextId(),
          kind: "math",
          level: 0,
          startOffset,
          endOffset: line.end,
          raw: line.text,
          latex: trimmed.slice(2, -2).trim(),
        });
        idx++;
        continue;
      }
      const mathLines: string[] = [trimmed.slice(2)];
      idx++;
      while (idx < lines.length) {
        const cur = lines[idx].text.trim();
        if (cur.endsWith("$$")) {
          mathLines.push(cur.slice(0, -2));
          const endOffset = lines[idx].end;
          idx++;
          blocks.push({
            id: nextId(),
            kind: "math",
            level: 0,
            startOffset,
            endOffset,
            raw: source.slice(startOffset, endOffset),
            latex: mathLines.join("\n").trim(),
          });
          break;
        }
        mathLines.push(lines[idx].text);
        idx++;
      }
      if (blocks[blocks.length - 1]?.startOffset !== startOffset) {
        const endOffset = lines[lines.length - 1].end;
        blocks.push({
          id: nextId(),
          kind: "math",
          level: 0,
          startOffset,
          endOffset,
          raw: source.slice(startOffset, endOffset),
          latex: mathLines.join("\n").trim(),
        });
      }
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({
        id: nextId(),
        kind: "rule",
        level: 0,
        startOffset: line.start,
        endOffset: line.end,
        raw: line.text,
      });
      idx++;
      continue;
    }

    // Heading
    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      blocks.push({
        id: nextId(),
        kind: "heading",
        level: heading[1].length,
        startOffset: line.start,
        endOffset: line.end,
        raw: line.text,
        tokens: parseMarkdownInline(heading[2].trim()),
      });
      idx++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const startOffset = line.start;
      const parts: string[] = [];
      while (idx < lines.length && lines[idx].text.trim().startsWith(">")) {
        parts.push(lines[idx].text.trim().replace(/^>\s?/, ""));
        idx++;
      }
      const endOffset = lines[idx - 1].end;
      const body = parts.join(" ");
      blocks.push({
        id: nextId(),
        kind: "quote",
        level: 0,
        startOffset,
        endOffset,
        raw: source.slice(startOffset, endOffset),
        tokens: parseMarkdownInline(body),
      });
      continue;
    }

    // Lists (-, *, +, or 1.)
    const ulMatch = /^\s*[-*+]\s+(.+)$/.exec(line.text);
    const olMatch = /^\s*(\d+)[.)]\s+(.+)$/.exec(line.text);
    if (ulMatch || olMatch) {
      const ordered = olMatch !== null;
      const startNumber = olMatch ? Math.max(1, Number(olMatch[1]) || 1) : undefined;
      const startOffset = line.start;
      const items: FlowInlineToken[][] = [];
      while (idx < lines.length) {
        const m = ordered
          ? /^\s*\d+[.)]\s+(.+)$/.exec(lines[idx].text)
          : /^\s*[-*+]\s+(.+)$/.exec(lines[idx].text);
        if (!m) break;
        items.push(parseMarkdownInline(m[1].trim()));
        idx++;
      }
      const endOffset = lines[idx - 1].end;
      blocks.push({
        id: nextId(),
        kind: "list",
        level: 0,
        ordered,
        ...(startNumber !== undefined && startNumber !== 1 ? { startNumber } : {}),
        items,
        startOffset,
        endOffset,
        raw: source.slice(startOffset, endOffset),
      });
      continue;
    }

    // Regular paragraph until blank line or block starter
    const startOffset = line.start;
    const paraLines: string[] = [trimmed];
    idx++;
    while (idx < lines.length) {
      const nextTrimmed = lines[idx].text.trim();
      if (
        !nextTrimmed ||
        /^(#{1,6}\s|```|~~~|\$\$|>|\s*[-*+]\s|\s*\d+[.)]\s|(-{3,}|\*{3,}|_{3,})$)/.test(
          nextTrimmed,
        )
      ) {
        break;
      }
      paraLines.push(nextTrimmed);
      idx++;
    }
    const endOffset = lines[idx - 1].end;
    blocks.push({
      id: nextId(),
      kind: "paragraph",
      level: 0,
      startOffset,
      endOffset,
      raw: source.slice(startOffset, endOffset),
      tokens: parseMarkdownInline(paraLines.join(" ")),
    });
  }

  return blocks;
}

const MATH_ENVS = new Set(["equation", "equation*", "align", "align*", "gather", "gather*", "multline", "multline*"]);
const CODE_ENVS = new Set(["verbatim", "lstlisting", "minted"]);

function stripLatexLineComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && i + 1 < line.length) {
      i++;
      continue;
    }
    if (line[i] === "%") return line.slice(0, i);
  }
  return line;
}

function extractBraceArg(text: string): string | null {
  const open = text.indexOf("{");
  if (open < 0) return null;
  const close = findClosingBrace(text, open);
  return close > open ? text.slice(open + 1, close) : null;
}

/** Parse LaTeX source into ordered structured {@link FlowBlock}s. */
export function parseLatexBlocks(source: string): FlowBlock[] {
  if (!source.trim()) return [];
  const lines = splitLinesWithOffsets(source);
  const blocks: FlowBlock[] = [];
  let seq = 0;
  const nextId = (): string => `b${++seq}`;

  let docTitle = "";
  let docAuthor = "";
  let docDate = "";
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx];
    const clean = stripLatexLineComment(line.text).trim();
    if (!clean) {
      idx++;
      continue;
    }

    // Preamble metadata directives
    if (
      /^\\(?:(?:documentclass|usepackage|pagestyle|geometry|hypersetup|setlength|newcommand|renewcommand)\b|begin\{document\}|end\{document\})/.test(
        clean,
      )
    ) {
      idx++;
      continue;
    }
    if (/^\\title\b/.test(clean)) {
      docTitle = extractBraceArg(clean) ?? docTitle;
      idx++;
      continue;
    }
    if (/^\\author\b/.test(clean)) {
      docAuthor = extractBraceArg(clean) ?? docAuthor;
      idx++;
      continue;
    }
    if (/^\\date\b/.test(clean)) {
      const arg = extractBraceArg(clean);
      if (arg !== null) docDate = arg === "\\today" ? "" : arg;
      idx++;
      continue;
    }
    if (/^\\maketitle\b/.test(clean)) {
      if (docTitle || docAuthor || docDate) {
        const meta = [docAuthor, docDate].map((s) => unescapeLatexText(s.trim())).filter(Boolean);
        blocks.push({
          id: nextId(),
          kind: "title",
          level: 1,
          startOffset: line.start,
          endOffset: line.end,
          raw: line.text,
          tokens: parseLatexInline(docTitle || "Document"),
          meta,
        });
      }
      idx++;
      continue;
    }

    // Sectioning commands
    const secMatch = /^\\(chapter|section|subsection|subsubsection|paragraph)\*?\{/.exec(clean);
    if (secMatch) {
      const title = extractBraceArg(clean) ?? "";
      const cmd = secMatch[1];
      const level =
        cmd === "chapter"
          ? 1
          : cmd === "section"
            ? 2
            : cmd === "subsection"
              ? 3
              : cmd === "subsubsection"
                ? 4
                : 5;
      blocks.push({
        id: nextId(),
        kind: "heading",
        level,
        startOffset: line.start,
        endOffset: line.end,
        raw: line.text,
        tokens: parseLatexInline(title),
      });
      idx++;
      continue;
    }

    // Horizontal rule (\hrule / \noindent\rule...)
    if (/^\\(hrule|noindent\\rule)\b/.test(clean)) {
      blocks.push({
        id: nextId(),
        kind: "rule",
        level: 0,
        startOffset: line.start,
        endOffset: line.end,
        raw: line.text,
      });
      idx++;
      continue;
    }

    // Environments: \begin{env} ... \end{env}
    const envStart = /^\\begin\{([a-zA-Z*]+)\}/.exec(clean);
    if (envStart) {
      const env = envStart[1];
      const startOffset = line.start;
      const bodyLines: string[] = [];
      const afterStart = clean.slice(envStart[0].length);
      const inlineEnd = afterStart.indexOf(`\\end{${env}}`);
      if (inlineEnd >= 0) {
        bodyLines.push(afterStart.slice(0, inlineEnd));
        idx++;
      } else {
        if (afterStart.trim()) bodyLines.push(afterStart);
        idx++;
        while (idx < lines.length) {
          const curClean = stripLatexLineComment(lines[idx].text);
          const endPos = curClean.indexOf(`\\end{${env}}`);
          if (endPos >= 0) {
            if (curClean.slice(0, endPos).trim()) bodyLines.push(curClean.slice(0, endPos));
            idx++;
            break;
          }
          bodyLines.push(CODE_ENVS.has(env) ? lines[idx].text : curClean);
          idx++;
        }
      }
      const endOffset = lines[idx - 1].end;
      const raw = source.slice(startOffset, endOffset);
      const joined = bodyLines.join("\n").trim();

      if (MATH_ENVS.has(env)) {
        const expr =
          env.startsWith("align") || env.startsWith("gather")
            ? `\\begin{${env}}${joined}\\end{${env}}`
            : joined;
        blocks.push({
          id: nextId(),
          kind: "math",
          level: 0,
          startOffset,
          endOffset,
          raw,
          latex: expr,
        });
      } else if (CODE_ENVS.has(env)) {
        blocks.push({
          id: nextId(),
          kind: "code",
          level: 0,
          startOffset,
          endOffset,
          raw,
          language: env,
          codeText: joined,
        });
      } else if (env === "itemize" || env === "enumerate") {
        const rawItems = joined
          .split(/\\item\b(?:\[[^\]]*\])?/)
          .map((item) => item.trim())
          .filter(Boolean);
        blocks.push({
          id: nextId(),
          kind: "list",
          level: 0,
          ordered: env === "enumerate",
          items: rawItems.map((item) => parseLatexInline(item.replace(/\s+/g, " "))),
          startOffset,
          endOffset,
          raw,
        });
      } else if (env === "quote" || env === "quotation") {
        blocks.push({
          id: nextId(),
          kind: "quote",
          level: 0,
          startOffset,
          endOffset,
          raw,
          tokens: parseLatexInline(joined.replace(/\s+/g, " ")),
        });
      } else {
        blocks.push({
          id: nextId(),
          kind: "paragraph",
          level: 0,
          startOffset,
          endOffset,
          raw,
          tokens: parseLatexInline(joined.replace(/\s+/g, " ")),
        });
      }
      continue;
    }

    // Display math: \[ ... \] or $$ ... $$
    if (clean.startsWith("\\[") || clean.startsWith("$$")) {
      const startDelim = clean.startsWith("\\[") ? "\\[" : "$$";
      const endDelim = startDelim === "\\[" ? "\\]" : "$$";
      const startOffset = line.start;
      const firstBody = clean.slice(startDelim.length);
      const sameLineEnd = firstBody.indexOf(endDelim);
      if (sameLineEnd >= 0) {
        blocks.push({
          id: nextId(),
          kind: "math",
          level: 0,
          startOffset,
          endOffset: line.end,
          raw: line.text,
          latex: firstBody.slice(0, sameLineEnd).trim(),
        });
        idx++;
        continue;
      }
      const mathLines: string[] = [firstBody];
      idx++;
      while (idx < lines.length) {
        const cur = stripLatexLineComment(lines[idx].text).trim();
        const closeAt = cur.indexOf(endDelim);
        if (closeAt >= 0) {
          mathLines.push(cur.slice(0, closeAt));
          idx++;
          break;
        }
        mathLines.push(cur);
        idx++;
      }
      const endOffset = lines[idx - 1].end;
      blocks.push({
        id: nextId(),
        kind: "math",
        level: 0,
        startOffset,
        endOffset,
        raw: source.slice(startOffset, endOffset),
        latex: mathLines.join("\n").trim(),
      });
      continue;
    }

    // Paragraph until blank line or structural command
    const startOffset = line.start;
    const paraLines: string[] = [clean];
    idx++;
    while (idx < lines.length) {
      const nextClean = stripLatexLineComment(lines[idx].text).trim();
      if (
        !nextClean ||
        /^\\(?:(?:chapter|section|subsection|subsubsection|paragraph|begin|maketitle|title|author|date|hrule)\b|end\{document\})/.test(
          nextClean,
        ) ||
        nextClean.startsWith("\\[") ||
        nextClean.startsWith("$$")
      ) {
        break;
      }
      paraLines.push(nextClean);
      idx++;
    }
    const endOffset = lines[idx - 1].end;
    blocks.push({
      id: nextId(),
      kind: "paragraph",
      level: 0,
      startOffset,
      endOffset,
      raw: source.slice(startOffset, endOffset),
      tokens: parseLatexInline(paraLines.join(" ")),
    });
  }

  return blocks;
}
