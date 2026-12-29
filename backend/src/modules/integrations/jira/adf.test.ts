import { describe, expect, it } from "vitest";
import { adfToPlainText, findingDescriptionToAdf, markdownToAdf } from "./adf.js";

type Node = { type: string; text?: string; attrs?: Record<string, unknown>; marks?: Array<{ type: string; attrs?: Record<string, unknown> }>; content?: Node[] };
const all = (node: Node): Node[] => [node, ...(node.content ?? []).flatMap(all)];

const description = [
  "Overview", "", "Service: test repo", "Priority: Medium", "Repository: owner/app",
  "", "CVEs", "", "CVE-2026-34479",
  "", "Fixed Versions", "", "2.25.4",
  "", "Recommendations", "", "• https://nvd.nist.gov/vuln/detail/CVE-2026-34479; https://logging.apache.org/security.html",
  "", "Technical Details", "", "Title: Log4j bridge DoS", "Severity: Medium", "Component: org.apache.logging.log4j:log4j-core", "Fingerprint: fp-123", "Repo: owner/app", "ID: CVE-2026-34479",
  "", "Description", "", "The XmlLayout fails to escape characters.", "* Those using XmlLayout directly",
].join("\n");

describe("findingDescriptionToAdf", () => {
  const doc = findingDescriptionToAdf(description) as Node;
  const nodes = all(doc);

  it("opens with a severity summary panel and uses headings for sections", () => {
    expect(doc.content?.[0]?.type).toBe("panel");
    expect(all(doc.content![0]!).map(n => n.text).join("")).toContain("Medium severity");
    expect(nodes.filter(n => n.type === "heading").map(n => all(n).map(c => c.text ?? "").join(""))).toEqual(
      ["Overview", "CVEs", "Fixed Versions", "Recommendations", "Technical Details", "Description"]);
  });

  it("lays out label/value sections as tables and links CVEs and recommendation URLs", () => {
    expect(nodes.filter(n => n.type === "table")).toHaveLength(2);
    const links = nodes.flatMap(n => n.marks ?? []).filter(m => m.type === "link").map(m => m.attrs?.href);
    expect(links).toEqual(expect.arrayContaining(["https://nvd.nist.gov/vuln/detail/CVE-2026-34479", "https://logging.apache.org/security.html"]));
    expect(nodes.filter(n => n.type === "bulletList").length).toBeGreaterThanOrEqual(3);
  });

  it("still reads back every Label: value line and section header Bankai parses", () => {
    const text = adfToPlainText(doc);
    for (const line of ["Fingerprint: fp-123", "Repo: owner/app", "Severity: Medium", "ID: CVE-2026-34479", "Service: test repo"]) {
      expect(text.split(String.fromCharCode(10))).toContain(line);
    }
    expect(text).toMatch(/^Technical Details$/m);
    expect(text).toMatch(/^Description$\n+The XmlLayout fails to escape characters\.$/m);
  });
});

describe("markdownToAdf", () => {
  const md = [
    "Bankai execution: run-1",
    "## Bankai remediation evidence",
    "**Verified.** CI, deployment and verification passed for `a16ed33`.",
    "",
    "| Stage | Result | Details |",
    "| --- | --- | --- |",
    "| CI | ✅ Passed | [Jenkins build \#2](http://localhost:8080/job/x/2/) |",
    "",
    "<details><summary>Run details</summary>",
    "",
    "- **Commit:** `a16ed331a6dc`",
    "",
    "</details>",
    "",
    "_Bankai does not merge pull requests\._",
  ].join("\n");
  const doc = markdownToAdf(md) as Node;
  const nodes = all(doc);

  it("keeps the evidence marker as plain text so the comment can be found again", () => {
    expect(JSON.stringify(doc)).toContain("Bankai execution: run-1");
  });

  it("renders headings, bold, code, links, tables and collapsible details", () => {
    expect(nodes.some(n => n.type === "heading")).toBe(true);
    expect(nodes.some(n => n.marks?.some(m => m.type === "strong"))).toBe(true);
    expect(nodes.some(n => n.marks?.some(m => m.type === "code") && n.text === "a16ed33")).toBe(true);
    expect(nodes.find(n => n.marks?.some(m => m.type === "link"))?.text).toBe("Jenkins build #2");
    expect(nodes.filter(n => n.type === "tableRow")).toHaveLength(2);
    expect(nodes.find(n => n.type === "expand")?.attrs?.title).toBe("Run details");
    const texts = nodes.map(n => n.text ?? "").join(" ");
    for (const raw of ["**", "\\#", "| ---", "<details>", "</details>"]) expect(texts).not.toContain(raw);
  });
});
