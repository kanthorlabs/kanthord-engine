import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  CODING_PROMPT,
  RE_AGENT_PROMPT,
  RE_ROLE_PROMPT,
  SWE_AGENT_PROMPT,
  SWE_ROLE_PROMPT,
} from "./prompt-assets.ts";
import { PromptTemplate } from "./contract.ts";
import { SHIPPED_TEMPLATES } from "./prompt-templates.ts";

const FORBIDDEN_ROLE_WORDS = /\b(worker|node branch|gate)\b/i;
const LAST_RE_JUDGEMENT_ITEM = 7;
const EXECUTION_HEADING = "## Execution";
const JUDGEMENT_HEADING = "## Judgement";

function sectionsOf(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  for (const part of text.split(/^(?=## )/m)) {
    sections.set(part.slice(0, part.indexOf("\n")), part);
  }
  return sections;
}

function joinSections(
  text: string,
  headings: readonly string[],
  edit: (heading: string, section: string) => string = (_, section) => section,
): string {
  const sections = sectionsOf(text);
  const parts = headings.map((heading) => {
    const section = sections.get(heading);
    assert.ok(section, `missing section ${heading}`);
    return edit(heading, section);
  });
  return parts.join("").replace(/\n+$/, "\n");
}

function replaceOnce(text: string, from: string, to: string): string {
  assert.ok(text.includes(from), `missing protocol text ${from}`);
  return text.replace(from, to);
}

function withoutProtocolText(heading: string, section: string): string {
  if (heading !== EXECUTION_HEADING) return section;
  const withoutVerifications = replaceOnce(
    section,
    " The worker runs the verifications after the turn.",
    "",
  );
  return replaceOnce(
    withoutVerifications,
    "into the node branch. The worker merges the base branch itself.",
    "into the branch of the workspace.",
  );
}

function judgementItemsOneToSeven(heading: string, section: string): string {
  if (heading !== JUDGEMENT_HEADING) return section;
  return section
    .split("\n")
    .filter((line) => {
      const item = /^(\d+)\. /.exec(line);
      return !item || Number(item[1]) <= LAST_RE_JUDGEMENT_ITEM;
    })
    .join("\n");
}

const SHARED_CODING_HEADINGS = ["## Code principles", "## Code", "## Tests"];
const SWE_PROTOCOL_SENTENCES = [
  "The worker runs the verifications after the turn.",
  "The worker merges the base branch itself.",
];
const PROTOCOL_JUDGEMENT_ITEM = 8;
const FRAMING_OF_TODAY_SHA256 =
  "f2a802c3dc851145e787badbb21e3ccfc3b33f37c0cf885bf631be4926867ac4";

function judgementItem(text: string, item: number): string {
  const line = sectionsOf(text)
    .get(JUDGEMENT_HEADING)
    ?.split("\n")
    .find((candidate) => candidate.startsWith(`${item}. `));
  assert.ok(line, `missing judgement item ${item}`);
  return line;
}

test("coding.md equals the three shared sections of swe@1.md and re@1.md", () => {
  assert.equal(
    CODING_PROMPT,
    joinSections(SWE_AGENT_PROMPT, SHARED_CODING_HEADINGS),
  );
  assert.equal(
    CODING_PROMPT,
    joinSections(RE_AGENT_PROMPT, SHARED_CODING_HEADINGS),
  );
});

test("role/swe@1.md equals swe@1.md less the shared sections and the protocol text", () => {
  assert.equal(
    SWE_ROLE_PROMPT,
    joinSections(
      SWE_AGENT_PROMPT,
      ["## Role", EXECUTION_HEADING, "## Findings"],
      withoutProtocolText,
    ),
  );
});

test("role/re@1.md equals re@1.md Role and Judgement items 1 to 7", () => {
  assert.equal(
    RE_ROLE_PROMPT,
    joinSections(
      RE_AGENT_PROMPT,
      ["## Role", JUDGEMENT_HEADING],
      judgementItemsOneToSeven,
    ),
  );
});

test("no Role holds the words worker, node branch or gate", () => {
  for (const role of [SWE_ROLE_PROMPT, RE_ROLE_PROMPT])
    assert.doesNotMatch(role, FORBIDDEN_ROLE_WORDS);
});

test("the framing templates hold the framing of today and the protocol text that leaves the Roles", () => {
  const today = SHIPPED_TEMPLATES[PromptTemplate.FramingEnvironment];
  assert.equal(
    createHash("sha256").update(today, "utf8").digest("hex"),
    FRAMING_OF_TODAY_SHA256,
  );
  for (const sentence of SWE_PROTOCOL_SENTENCES)
    assert.ok(SWE_AGENT_PROMPT.includes(sentence));
  assert.equal(
    SHIPPED_TEMPLATES[PromptTemplate.FramingWorker],
    `${today.trimEnd()} ${SWE_PROTOCOL_SENTENCES.join(" ")}\n`,
  );
  assert.equal(
    SHIPPED_TEMPLATES[PromptTemplate.FramingReviewer],
    `${today}\n${JUDGEMENT_HEADING}\n\n${judgementItem(RE_AGENT_PROMPT, PROTOCOL_JUDGEMENT_ITEM)}\n\n${sectionsOf(RE_AGENT_PROMPT).get("## Findings")!}`,
  );
});
