/**
 * HTML to Markdown for the social-article paste kit. The input is stored text
 * that anyone who can edit an article controls, and the server is shared, so
 * the conversion is one forward pass with bounded nesting: its time grows with
 * the input length, whatever the input looks like.
 */

/** Deeper openers are ignored; their text is kept. */
const MAX_DEPTH = 16;

interface Tag {
  name: string;
  closing: boolean;
  attrs: string;
  /** Index just past the closing `>`. */
  end: number;
}

interface Frame {
  name: string;
  out: string[];
  href?: string;
  items: number;
}

const WRAPPERS = new Set(["h2", "h3", "blockquote", "ol", "ul", "li", "a", "strong", "b", "em", "i", "pre", "code"]);

const unescapeHtml = (t: string) =>
  t.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

function trimNewlines(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === "\n") start++;
  while (end > start && s[end - 1] === "\n") end--;
  return s.slice(start, end);
}

const isNameChar = (c: string) => /[a-zA-Z0-9]/.test(c);

/**
 * Reads the tag starting at `html[at] === "<"`. Returns null when it is plain
 * text, and "unterminated" when no tag can end after this point.
 */
function readTag(html: string, at: number): Tag | "unterminated" | null {
  let i = at + 1;
  const closing = html[i] === "/";
  if (closing) i++;
  if (html[i] === "!") {
    const gt = html.indexOf(">", i);
    return gt === -1 ? "unterminated" : { name: "", closing: false, attrs: "", end: gt + 1 };
  }
  if (!/[a-zA-Z]/.test(html[i] ?? "")) return null;
  const nameStart = i;
  while (i < html.length && isNameChar(html[i])) i++;
  const name = html.slice(nameStart, i).toLowerCase();
  const attrsStart = i;
  let afterEquals = false;
  while (i < html.length) {
    const c = html[i];
    if (c === ">") return { name, closing, attrs: html.slice(attrsStart, i), end: i + 1 };
    if (afterEquals && (c === '"' || c === "'")) {
      const close = html.indexOf(c, i + 1);
      if (close === -1) return "unterminated";
      i = close + 1;
      afterEquals = false;
      continue;
    }
    if (c === "=") afterEquals = true;
    else if (c.trim() !== "") afterEquals = false;
    i++;
  }
  return "unterminated";
}

function wrap(frame: Frame, parent: Frame, code: string[]): string {
  const inner = frame.out.join("");
  const stash = (md: string) => `\u0000CODE${code.push(md) - 1}\u0000`;
  switch (frame.name) {
    case "pre":
      return `\n\n${stash("```\n" + trimNewlines(unescapeHtml(inner)) + "\n```")}\n\n`;
    case "code":
      return stash("`" + unescapeHtml(inner) + "`");
    case "h2":
      return `\n\n## ${inner}\n\n`;
    case "h3":
      return `\n\n### ${inner}\n\n`;
    case "blockquote":
      return "\n\n" + inner.trim().split("\n").map((l) => `> ${l}`).join("\n") + "\n\n";
    case "ol":
    case "ul":
      return `\n\n${inner}\n`;
    case "li":
      if (parent.name === "ol") return `${++parent.items}. ${inner.trim()}\n`;
      return parent.name === "ul" ? `- ${inner.trim()}\n` : inner;
    case "a":
      return `[${inner}](${frame.href})`;
    case "strong":
    case "b":
      return `**${inner}**`;
    default:
      return `*${inner}*`;
  }
}

/** Converts the article's constrained HTML (h2,h3,p,strong,em,ul,ol,li,blockquote,a,br,pre,code + image placeholders) to markdown. */
export function bodyHtmlToMarkdown(input: string): string {
  const html = (input ?? "").replace(/\u0000/g, "");
  const code: string[] = [];
  const stack: Frame[] = [{ name: "", out: [], items: 0 }];
  const top = () => stack[stack.length - 1];
  const emit = (s: string) => {
    if (s) top().out.push(s);
  };
  /** An image placeholder: an empty paragraph carrying a marker number. */
  let marker: { n: string; frame: Frame; at: number } | null = null;

  const text = (s: string) => {
    if (s.trim()) marker = null;
    emit(s);
  };

  /** Drops frames above `depth` that never closed, keeping their text. */
  const unwindTo = (depth: number) => {
    while (stack.length > depth) {
      const frame = stack.pop()!;
      for (const part of frame.out) top().out.push(part);
    }
  };

  let last = 0;
  let at = html.indexOf("<");
  while (at !== -1) {
    const tag = readTag(html, at);
    if (tag === "unterminated") break;
    if (tag === null) {
      at = html.indexOf("<", at + 1);
      continue;
    }
    text(html.slice(last, at));
    last = tag.end;
    at = html.indexOf("<", tag.end);

    const { name, closing, attrs } = tag;
    const raw = top().name === "pre" || top().name === "code";
    if (raw && !(closing && name === top().name)) {
      if (name === "br" && top().name === "pre") emit("\n");
      continue;
    }

    if (name === "p") {
      const inQuote = stack.some((f) => f.name === "blockquote");
      if (closing && marker && marker.frame === top()) {
        top().out.length = marker.at;
        emit(`\n\n[Image ${marker.n}]\n\n`);
      } else if (closing && !inQuote) emit("\n\n");
      const n: string | undefined = closing ? undefined : /data-image-marker="(\d+)"/i.exec(attrs)?.[1];
      marker = n ? { n, frame: top(), at: top().out.length } : null;
      continue;
    }

    marker = null;
    if (name === "br") {
      emit("\n");
      continue;
    }
    if (!WRAPPERS.has(name)) continue;

    if (closing) {
      let idx = stack.length - 1;
      while (idx > 0 && stack[idx].name !== name) idx--;
      if (idx === 0) continue;
      unwindTo(idx + 1);
      const frame = stack.pop()!;
      emit(wrap(frame, top(), code));
      continue;
    }

    if (stack.length > MAX_DEPTH) continue;
    if ((name === "strong" || name === "b" || name === "em" || name === "i") && attrs !== "") continue;
    const href: string | undefined = name === "a" ? /href="([^"]*)"/i.exec(attrs)?.[1] : undefined;
    if (name === "a" && href === undefined) continue;
    stack.push({ name, out: [], href, items: 0 });
  }
  text(html.slice(last));
  unwindTo(1);

  return unescapeHtml(stack[0].out.join(""))
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => code[Number(i)] ?? "");
}
