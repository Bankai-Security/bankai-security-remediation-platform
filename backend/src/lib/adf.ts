// Atlassian Document Format (ADF) rendering for Jira issues and comments.
//
// Bankai keeps a plain-text finding description as the canonical format (it is parsed back by label for
// reconciliation), and renders it to rich ADF only when writing to Jira. adfToPlainText is the inverse used when
// reading issues back, so every "Label: value" line and section header survives the round trip.

type Mark = { type: "strong" | "em" | "code" | "link"; attrs?: { href: string } };
type Inline = { type: "text"; text: string; marks?: Mark[] } | { type: "hardBreak" };
type Block = { type: string; attrs?: Record<string, unknown>; content?: Array<Block | Inline> };

const SECTION_HEADERS = ["Overview", "CVEs", "Affected Packages", "Current Versions", "Fixed Versions", "Recommendations", "Technical Details", "Description", "Source"];
const TABLE_SECTIONS = new Set(["Overview", "Technical Details", "Source"]);
const CODE_LIST_SECTIONS = new Set(["Affected Packages", "Current Versions", "Fixed Versions"]);
const URL_PATTERN = /https?:\/\/[^\s;,<>"')]+/g;

const text = (value: string, marks?: Mark[]): Inline => (marks?.length ? { type: "text", text: value, marks } : { type: "text", text: value });
const paragraph = (content: Inline[]): Block => ({ type: "paragraph", content: content.length ? content : [text(" ")] });
const heading = (value: string, level = 3): Block => ({ type: "heading", attrs: { level }, content: [text(value)] });
const bulletList = (items: Inline[][]): Block => ({ type: "bulletList", content: items.map((item) => ({ type: "listItem", content: [paragraph(item)] })) });
const table = (rows: Array<[string, Inline[]]>): Block => ({
  type: "table",
  attrs: { isNumberColumnEnabled: false, layout: "default" },
  content: rows.map(([label, value]) => ({
    type: "tableRow",
    content: [{ type: "tableHeader", content: [paragraph([text(label)])] }, { type: "tableCell", content: [paragraph(value)] }],
  })),
});

/** Plain text with any URLs turned into links. */
function linkified(value: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const match of value.matchAll(URL_PATTERN)) {
    if (match.index! > last) out.push(text(value.slice(last, match.index)));
    out.push(text(match[0], [{ type: "link", attrs: { href: match[0] } }]));
    last = match.index! + match[0].length;
  }
  if (last < value.length) out.push(text(value.slice(last)));
  return out.length ? out : [text(value)];
}

function splitSections(description: string): Array<{ header: string | null; lines: string[] }> {
  const sections: Array<{ header: string | null; lines: string[] }> = [{ header: null, lines: [] }];
  for (const raw of description.split("\n")) {
    const line = raw.trimEnd();
    if (SECTION_HEADERS.includes(line.trim())) sections.push({ header: line.trim(), lines: [] });
    else if (line.trim()) sections[sections.length - 1]!.lines.push(line.trim());
  }
  return sections.filter((section) => section.header || section.lines.length);
}

function labelValue(line: string): [string, string] | null {
  const match = /^([A-Z][A-Za-z ]{0,30}):\s(.*)$/.exec(line);
  return match ? [match[1]!, match[2]!] : null;
}

const PANEL_BY_SEVERITY: Record<string, string> = { Critical: "error", High: "warning", Medium: "info", Low: "note" };

function summaryPanel(sections: Array<{ header: string | null; lines: string[] }>): Block | null {
  const find = (header: string) => sections.find((section) => section.header === header)?.lines ?? [];
  const field = (header: string, label: string) => find(header).map(labelValue).find((pair) => pair?.[0] === label)?.[1] ?? null;
  const severity = field("Technical Details", "Severity");
  if (!severity) return null;
  const service = field("Overview", "Service");
  const component = field("Technical Details", "Component") ?? find("Affected Packages")[0] ?? null;
  const fixed = find("Fixed Versions")[0] ?? null;
  const facts: Inline[] = [text(`${severity} severity`, [{ type: "strong" }])];
  if (service) facts.push(text(` in ${service}`));
  if (component && fixed) facts.push(text(". Upgrade "), text(component, [{ type: "code" }]), text(" to "), text(fixed, [{ type: "code" }]), text("."));
  else facts.push(text("."));
  facts.push(text(" Bankai opens a fix pull request and verifies it in CI before review."));
  return { type: "panel", attrs: { panelType: PANEL_BY_SEVERITY[severity] ?? "info" }, content: [paragraph(facts)] };
}

function renderSection(header: string, lines: string[]): Block[] {
  if (TABLE_SECTIONS.has(header)) {
    const rows = lines.map(labelValue).filter((pair): pair is [string, string] => pair !== null);
    const rest = lines.filter((line) => !labelValue(line));
    return [heading(header), ...(rows.length ? [table(rows.map(([label, value]) => [label, linkified(value)]))] : []), ...rest.map((line) => paragraph(linkified(line)))];
  }
  if (header === "CVEs") {
    return [heading(header), bulletList(lines.map((line) => /^CVE-\d{4}-\d+$/i.test(line)
      ? [text(line, [{ type: "link", attrs: { href: `https://nvd.nist.gov/vuln/detail/${line.toUpperCase()}` } }])]
      : linkified(line)))];
  }
  if (CODE_LIST_SECTIONS.has(header)) return [heading(header), bulletList(lines.map((line) => [text(line, [{ type: "code" }])]))];
  if (header === "Recommendations") {
    const items = lines.flatMap((line) => line.replace(/^•\s*/, "").split(/;\s+(?=https?:\/\/)/)).map((item) => item.trim()).filter(Boolean);
    return [heading(header), bulletList(items.map(linkified))];
  }
  // Description and anything else: paragraphs, with "* " / "- " lines grouped into bullet lists.
  const blocks: Block[] = [heading(header)];
  let bullets: Inline[][] = [];
  const flush = () => { if (bullets.length) { blocks.push(bulletList(bullets)); bullets = []; } };
  for (const line of lines) {
    const bullet = /^[*\-•]\s+(.*)$/.exec(line);
    if (bullet) bullets.push(linkified(bullet[1]!));
    else { flush(); blocks.push(paragraph(linkified(line))); }
  }
  flush();
  return blocks;
}

/** Render a buildFindingDescription() text as a structured, readable Jira document. */
export function findingDescriptionToAdf(description: string) {
  const sections = splitSections(description);
  const panel = summaryPanel(sections);
  const content: Block[] = panel ? [panel] : [];
  for (const section of sections) {
    if (section.header) content.push(...renderSection(section.header, section.lines));
    else content.push(...section.lines.map((line) => paragraph(linkified(line))));
  }
  return { type: "doc", version: 1, content };
}

// ---- Markdown (the subset Bankai's evidence uses) -> ADF ----

function unescapeMarkdown(value: string): string {
  return value.replace(/\\([\\`*_{}\[\]()#+.!|<>-])/g, "$1");
}

/** Inline markdown: **bold**, _italic_, `code`, [label](url). */
function inline(value: string): Inline[] {
  const out: Inline[] = [];
  const pattern = /\*\*(.+?)\*\*|(?<![\w\\])_(.+?)_(?!\w)|`([^`]+)`|\[((?:\\.|[^\]])+)\]\(((?:\\.|[^)])+)\)/g;
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index! > last) out.push(text(unescapeMarkdown(value.slice(last, match.index))));
    if (match[1] !== undefined) out.push(...inline(match[1]).map((node) => node.type === "text" && !node.marks?.some((m) => m.type === "code") ? { ...node, marks: [...(node.marks ?? []), { type: "strong" as const }] } : node));
    else if (match[2] !== undefined) out.push(...inline(match[2]).map((node) => node.type === "text" && !node.marks?.some((m) => m.type === "code") ? { ...node, marks: [...(node.marks ?? []), { type: "em" as const }] } : node));
    else if (match[3] !== undefined) out.push(text(match[3], [{ type: "code" }]));
    else out.push(text(unescapeMarkdown(match[4]!), [{ type: "link", attrs: { href: unescapeMarkdown(match[5]!) } }]));
    last = match.index! + match[0].length;
  }
  if (last < value.length) out.push(text(unescapeMarkdown(value.slice(last))));
  return out.filter((node) => node.type !== "text" || node.text.length > 0);
}

const tableCells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim());

function markdownBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const details = /^<details><summary>(.*)<\/summary>$/.exec(line);
    if (details) {
      const end = lines.findIndex((candidate, index) => index > i && candidate.trim() === "</details>");
      const inner = lines.slice(i + 1, end === -1 ? lines.length : end);
      blocks.push({ type: "expand", attrs: { title: unescapeMarkdown(details[1]!) }, content: markdownBlocks(inner) });
      i = end === -1 ? lines.length : end;
      continue;
    }
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch) { blocks.push({ type: "heading", attrs: { level: Math.min(6, headingMatch[1]!.length + 1) }, content: inline(headingMatch[2]!) }); continue; }
    if (line.startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        const cells = tableCells(lines[i]!);
        if (!cells.every((cell) => /^:?-{3,}:?$/.test(cell))) rows.push(cells);
        i++;
      }
      i--;
      blocks.push({
        type: "table", attrs: { isNumberColumnEnabled: false, layout: "default" },
        content: rows.map((cells, rowIndex) => ({
          type: "tableRow",
          content: cells.map((cell) => ({ type: rowIndex === 0 ? "tableHeader" : "tableCell", content: [paragraph(inline(cell))] })),
        })),
      });
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const items: Inline[][] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i]!.trim())) { items.push(inline(lines[i]!.trim().replace(/^[-*]\s+/, ""))); i++; }
      i--;
      blocks.push(bulletList(items));
      continue;
    }
    blocks.push(paragraph(inline(line)));
  }
  return blocks;
}

/** Render Bankai's evidence markdown (headings, tables, lists, details, inline marks) as a Jira document. */
export function markdownToAdf(markdown: string) {
  return { type: "doc", version: 1, content: markdownBlocks(markdown.split("\n")) };
}

// ---- ADF -> plain text (reading issues back) ----

/** Best-effort ADF -> plain text that recovers the "Label: value" lines and section headers Bankai writes. */
export function adfToPlainText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (n.type === "text") return n.text ?? "";
  if (n.type === "hardBreak") return "\n";
  const children = Array.isArray(n.content) ? n.content : [];
  const inner = () => children.map(adfToPlainText).join("");
  switch (n.type) {
    case "paragraph": return `${inner()}\n`;
    case "heading": return `${inner()}\n`;
    case "listItem": return inner();
    case "tableRow": return `${children.map((cell) => adfToPlainText(cell).trim()).join(": ")}\n`;
    case "tableHeader": case "tableCell": return inner();
    default: return inner();
  }
}
