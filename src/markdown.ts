import { existsSync } from "node:fs";
import { posix } from "node:path";

import { DEFAULT_MAX_DOCUMENT_BYTES } from "./limits.js";
import type { DocMetadata, Heading, StructuralIssue } from "./types.js";
import { resolveRepoPath, safeReadFileBounded } from "./security.js";

export function docLabel(path: string): string {
  const withoutSlash = path.replace(/\/+$/, "");
  return posix.basename(withoutSlash).replace(/\.md$/i, "");
}

export function relativeLink(sourcePath: string, targetPath: string): string {
  const rel = posix.relative(posix.dirname(sourcePath), targetPath);
  return rel === "" ? posix.basename(targetPath) : rel;
}

export function canonicalDocPath(sourcePath: string, href: string): string {
  return posix.normalize(posix.join(posix.dirname(sourcePath), href));
}

export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

interface CodeFenceState {
  inFence: boolean;
  marker: string;
}

function updateFence(line: string, state: CodeFenceState): boolean {
  const fence = line.match(/^\s*(```+|~~~+)/);
  if (!fence) return state.inFence;
  const marker = fence[1]![0]!;
  if (!state.inFence) {
    state.inFence = true;
    state.marker = marker;
  } else if (marker === state.marker) {
    state.inFence = false;
  }
  return true;
}

export function parseHeadings(raw: string): Heading[] {
  const headings: Heading[] = [];
  const state: CodeFenceState = { inFence: false, marker: "" };
  const seen = new Map<string, number>();
  const lines = raw.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInFence = state.inFence;
    updateFence(line, state);
    if (wasInFence || state.inFence) continue;
    const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!m) continue;
    const text = m[2]!.trim();
    let slug = slugifyHeading(text);
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    if (count > 0) slug = `${slug}-${count}`;
    headings.push({ level: m[1]!.length, text, slug, line: i + 1 });
  }
  return headings;
}

export function extractTitle(raw: string, fallbackPath: string): string {
  const heading = parseHeadings(raw).find((h) => h.level === 1);
  return heading?.text ?? docLabel(fallbackPath);
}

// ── Metadata ──────────────────────────────────────────────────────────

const METADATA_LINE_RE =
  /^>\s*\*\*(Purpose|Audience|Source of Truth|Last Updated|Depends On|Referenced By|Sources):\*\*\s*(.*)$/;

function parseLinkList(raw: string, sourcePath: string): string[] {
  if (!raw || raw === "None" || raw === "Unknown") return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = s.match(/^\[.*?\]\(([^)]+)\)/);
      if (!m) return "";
      const href = m[1]!.trim();
      if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(href)) return "";
      return canonicalDocPath(sourcePath, href);
    })
    .filter(Boolean);
}

function parseSourceList(raw: string): string[] {
  if (!raw || raw === "None" || raw === "Unknown") return [];
  return raw
    .split(",")
    .map((s) => s.trim().replace(/^`|`$/g, ""))
    .filter(Boolean)
    .map((s) => {
      const link = s.match(/^\[.*?\]\(([^)]+)\)$/);
      return link ? link[1]!.trim() : s;
    })
    .filter(Boolean);
}

export function parseMetadata(raw: string, sourcePath: string): DocMetadata {
  const result: DocMetadata = {
    purpose: "",
    audience: "Both",
    sourceOfTruth: "Codebase (implementation is authoritative)",
    lastUpdated: "",
    dependsOn: [],
    referencedBy: [],
    sources: [],
  };

  const lines = raw.split("\n");
  let inBlock = false;
  for (const line of lines) {
    if (line.startsWith("> **") && !inBlock) inBlock = true;
    if (!inBlock) continue;
    if (!line.startsWith(">")) break;

    const m = line.match(METADATA_LINE_RE);
    if (!m) continue;
    const key = m[1]!;
    const value = m[2]!.trim();
    switch (key) {
      case "Purpose":
        result.purpose = value;
        break;
      case "Audience":
        result.audience = value.includes("Both")
          ? "Both"
          : value.includes("AI")
            ? "AI"
            : "Human";
        break;
      case "Source of Truth":
        result.sourceOfTruth = value;
        break;
      case "Last Updated":
        result.lastUpdated = value;
        break;
      case "Depends On":
        result.dependsOn = parseLinkList(value, sourcePath);
        break;
      case "Referenced By":
        result.referencedBy = parseLinkList(value, sourcePath);
        break;
      case "Sources":
        result.sources = parseSourceList(value);
        break;
    }
  }
  return result;
}

export function renderMetadata(meta: DocMetadata, sourcePath: string): string {
  const refLink = (target: string) =>
    `[${docLabel(target)}](${relativeLink(sourcePath, target)})`;
  const deps = meta.dependsOn.length > 0 ? meta.dependsOn.map(refLink).join(", ") : "None";
  const refs =
    meta.referencedBy.length > 0 ? meta.referencedBy.map(refLink).join(", ") : "Unknown";

  const lines = [
    `> **Purpose:** ${meta.purpose}`,
    ">",
    `> **Audience:** ${meta.audience}`,
    ">",
    `> **Source of Truth:** ${meta.sourceOfTruth}`,
    ">",
    `> **Last Updated:** ${meta.lastUpdated}`,
    ">",
    `> **Depends On:** ${deps}`,
    ">",
    `> **Referenced By:** ${refs}`,
  ];
  if (meta.sources.length > 0) {
    lines.push(">", `> **Sources:** ${meta.sources.join(", ")}`);
  }
  return lines.join("\n");
}

/** Strip the metadata block and return the document body. */
export function extractBody(raw: string): string {
  const lines = raw.split("\n");
  let start = 0;
  let inMeta = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("> **")) inMeta = true;
    if (inMeta && !line.startsWith(">")) {
      start = i;
      break;
    }
  }
  return lines.slice(start).join("\n").trim();
}

// ── Links ─────────────────────────────────────────────────────────────

export interface MarkdownLink {
  label: string;
  href: string;
  line: number;
  external: boolean;
  anchor: string | null;
  target: string | null;
}

export function parseMarkdownLinks(raw: string, sourcePath: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  const lines = raw.split("\n");
  const state: CodeFenceState = { inFence: false, marker: "" };
  const re = /!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInFence = state.inFence;
    updateFence(line, state);
    if (wasInFence || state.inFence) continue;

    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(line)) !== null) {
      const href = m[2]!.trim();
      if (!href) continue;
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(href)) {
        links.push({ label: m[1] ?? "", href, line: i + 1, external: true, anchor: null, target: null });
        continue;
      }
      if (href.startsWith("#")) {
        links.push({
          label: m[1] ?? "",
          href,
          line: i + 1,
          external: false,
          anchor: href.slice(1),
          target: sourcePath,
        });
        continue;
      }
      const hashIndex = href.indexOf("#");
      const rawTarget = hashIndex >= 0 ? href.slice(0, hashIndex) : href;
      const anchor = hashIndex >= 0 ? href.slice(hashIndex + 1) : null;
      let decoded = rawTarget;
      try {
        decoded = decodeURIComponent(rawTarget);
      } catch {
        /* keep raw */
      }
      const target = canonicalDocPath(sourcePath, decoded);
      links.push({
        label: m[1] ?? "",
        href,
        line: i + 1,
        external: false,
        anchor,
        target,
      });
    }
  }
  return links;
}

export function validateLinks(
  raw: string,
  sourcePath: string,
  root: string,
  maxDocumentBytes = DEFAULT_MAX_DOCUMENT_BYTES,
): { valid: boolean; broken: string[]; issues: StructuralIssue[] } {
  const issues: StructuralIssue[] = [];
  for (const link of parseMarkdownLinks(raw, sourcePath)) {
    if (link.external || !link.target) continue;
    if (!link.target.startsWith("..") && !link.target.startsWith("/")) {
      let full: string;
      try {
        full = resolveRepoPath(root, link.target);
      } catch {
        issues.push({
          kind: "broken-link",
          target: link.href,
          message: `Link target escapes repository: ${link.href}`,
        });
        continue;
      }
      if (!existsSync(full)) {
        issues.push({
          kind: "broken-link",
          target: link.href,
          message: `Broken link: ${link.href}`,
        });
        continue;
      }
      if (link.anchor && /\.(md|mdx)$/i.test(link.target)) {
        const targetRead = safeReadFileBounded(
          root,
          link.target,
          maxDocumentBytes,
        );
        if (targetRead.ok) {
          const headings = parseHeadings(targetRead.content);
          const anchor = link.anchor.toLowerCase();
          const found = headings.some(
            (h) => h.slug.toLowerCase() === anchor || slugifyHeading(h.text) === anchor,
          );
          if (!found) {
            issues.push({
              kind: "broken-link",
              target: link.href,
              message: `Missing heading anchor: ${link.href}`,
            });
          }
        }
      }
    } else {
      issues.push({
        kind: "broken-link",
        target: link.href,
        message: `Broken link (outside repository): ${link.href}`,
      });
    }
  }
  return {
    valid: issues.length === 0,
    broken: issues.map((i) => i.target),
    issues,
  };
}

// ── Sections ──────────────────────────────────────────────────────────

export interface SectionBlock {
  heading: Heading;
  /** Exact raw text from the heading through its direct content. */
  content: string;
  endLine: number;
}

export function extractSectionBlocks(raw: string): SectionBlock[] {
  const headings = parseHeadings(raw);
  const lines = raw.split("\n");
  const blocks: SectionBlock[] = [];
  for (let i = 0; i < headings.length; i++) {
    const heading = headings[i]!;
    let end = lines.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= heading.level) {
        end = headings[j]!.line - 1;
        break;
      }
    }
    const content = lines.slice(heading.line - 1, end).join("\n").trimEnd();
    blocks.push({ heading, content, endLine: end });
  }
  return blocks;
}

/** Exact section content including nested subsections under the matched heading. */
export function findSection(raw: string, query: string): SectionBlock | null {
  const blocks = extractSectionBlocks(raw);
  const q = query.trim().toLowerCase();
  const qSlug = slugifyHeading(query);
  return (
    blocks.find((b) => b.heading.text.toLowerCase() === q) ??
    blocks.find((b) => b.heading.slug.toLowerCase() === q.toLowerCase()) ??
    blocks.find((b) => slugifyHeading(b.heading.text) === qSlug) ??
    blocks.find((b) => b.heading.text.toLowerCase().includes(q) && q.length > 0) ??
    null
  );
}
