/**
 * Issue #365: keeps the Mermaid state diagrams in docs/ in sync with their
 * transition tables and the backend's actual escrow states, and guards the
 * docs cleanup (root summary files removed, README links the docs).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { ESCROW_STATES } from "../src/db/schema.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface Edge {
  from: string;
  to: string;
  event: string;
}

function parseMermaidStateEdges(markdown: string): Edge[] {
  const blocks = [...markdown.matchAll(/```mermaid\n(stateDiagram-v2[\s\S]*?)```/g)];
  const edges: Edge[] = [];
  for (const block of blocks) {
    for (const line of block[1]!.split("\n")) {
      const match = /^\s*(\w+)\s*-->\s*(\w+)\s*:\s*(.+?)\s*$/.exec(line);
      if (match) {
        edges.push({ from: match[1]!, to: match[2]!, event: match[3]!.trim() });
      }
    }
  }
  return edges;
}

function parseTransitionTable(markdown: string): Edge[] {
  const edges: Edge[] = [];
  const sectionMatch = /^## .*transition table\s*$([\s\S]*?)(?=^## |\Z)/im.exec(markdown);
  const section = sectionMatch ? sectionMatch[1]! : markdown;
  for (const line of section.split("\n")) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line
      .trim()
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
    if (cells.length !== 3) continue;
    if (cells[0] === "From" && cells[1] === "Event" && cells[2] === "To") continue;
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
    edges.push({ from: cells[0]!, to: cells[2]!, event: cells[1]! });
  }
  return edges;
}

function edgeKey(edge: Edge): string {
  return `${edge.from} --> ${edge.to}: ${edge.event}`;
}

function doc(name: string): string {
  return readFileSync(join(repoRoot, "docs", name), "utf8");
}

for (const [file, requiredStates, allowedStates] of [
  [
    "booking-lifecycle.md",
    ["locked", "disputed", "released", "refunded"],
    [...ESCROW_STATES, "hold", "expired", "cancelled"],
  ],
  [
    "contract.md",
    ["deployed", "funded", "completed", "approved", "released", "refunded", "disputed"],
    ["deployed", "funded", "completed", "approved", "released", "refunded", "disputed"],
  ],
] as const) {
  test(`${file}: Mermaid state diagram edges match its transition table and allowed states`, () => {
    const markdown = doc(file);
    const diagramEdges = parseMermaidStateEdges(markdown);
    const tableEdges = parseTransitionTable(markdown);
    assert.ok(diagramEdges.length > 0, `${file} needs a Mermaid stateDiagram-v2`);
    assert.ok(tableEdges.length > 0, `${file} needs a transition table`);
    assert.deepEqual(
      diagramEdges.map(edgeKey).sort(),
      tableEdges.map(edgeKey).sort(),
      `${file} diagram and table must list the same transitions`,
    );
    const states = new Set<string>();
    for (const edge of diagramEdges) {
      states.add(edge.from);
      states.add(edge.to);
    }
    for (const state of requiredStates) {
      assert.ok(states.has(state), `${file} diagram must include state "${state}"`);
    }
    for (const state of states) {
      assert.ok(
        (allowedStates as readonly string[]).includes(state),
        `${file} diagram uses unknown state "${state}"`,
      );
    }
  });
}

test("architecture and money docs have non-empty Mermaid diagrams", () => {
  for (const file of ["architecture.md", "money.md"]) {
    const markdown = doc(file);
    const blocks = [...markdown.matchAll(/```mermaid\n([\s\S]*?)```/g)];
    assert.ok(blocks.length > 0, `${file} needs at least one Mermaid diagram`);
    for (const block of blocks) {
      assert.ok(block[1]!.trim().length > 0, `${file} has an empty Mermaid diagram`);
    }
  }
});

test("README links the four docs and root summary files are removed", () => {
  const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
  for (const link of [
    "docs/architecture.md",
    "docs/booking-lifecycle.md",
    "docs/money.md",
    "docs/contract.md",
  ]) {
    assert.ok(readme.includes(link), `README must link ${link}`);
  }
  for (const removed of [
    "IMPLEMENTATION_SUMMARY.md",
    "ISSUE_48_FIX_SUMMARY.md",
    "ISSUE_50_SUMMARY.md",
    "ISSUE_51_SUMMARY.md",
    "WEEKLY_AVAILABILITY_INTEGRATION.md",
  ]) {
    assert.equal(existsSync(join(repoRoot, removed)), false, `${removed} should be removed`);
    assert.ok(!readme.includes(removed), `README must not reference removed ${removed}`);
  }
});
