import {
  findKnownText,
  findPatternText,
  knownMatcher,
  mapSensitiveStrings,
  SensitiveRule,
  type SensitiveSpan,
} from "./sensitive-text.ts";

export type KnownSecrets = () => Promise<readonly string[]>;

export interface SecretWarning {
  rule: SensitiveRule;
  count: number;
}

export interface SecretFinding {
  rule: SensitiveRule;
}

const DIRECTORY_ASSIGNMENT =
  /^[^\S\n]*(?:[^\s:;=]+:\d+:)?[^\S\n]*(?:-[^\S\n]+|export[^\S\n]+)?(?:OLD)?PWD(?:=|:[^\S\n]+)["']?$/;
const LINE_BREAK = "\n";

export function sessionSecrets(source: KnownSecrets): KnownSecrets {
  const kept = new Set<string>();
  return async () => {
    for (const secret of await source()) if (secret) kept.add(secret);
    return [...kept];
  };
}

function stringsOf(value: unknown): string[] {
  const strings: string[] = [];
  mapSensitiveStrings(value, (text) => {
    strings.push(text);
    return text;
  });
  return strings;
}

function directoryAssignment(text: string, span: SensitiveSpan): boolean {
  if (
    span.rule !== SensitiveRule.EnvAssignment &&
    span.rule !== SensitiveRule.ConnectionSecret
  )
    return false;
  const lineStart = text.lastIndexOf(LINE_BREAK, span.start - 1) + 1;
  return DIRECTORY_ASSIGNMENT.test(text.slice(lineStart, span.start));
}

function patternFinding(text: string): SecretFinding | null {
  for (const span of findPatternText(text)) {
    const found = directoryAssignment(text, span)
      ? findPatternText(text.slice(span.start, span.end))[0]
      : span;
    if (found) return { rule: found.rule };
  }
  return null;
}

export async function findSecret(
  value: unknown,
  secrets: KnownSecrets,
): Promise<SecretFinding | null> {
  const matcher = knownMatcher();
  for (const secret of await secrets()) matcher.addSecret(secret);
  const texts = stringsOf(value);
  for (const text of texts) {
    const known = findKnownText(text, matcher)[0];
    if (known) return { rule: known.rule };
  }
  for (const text of texts) {
    const pattern = patternFinding(text);
    if (pattern) return pattern;
  }
  return null;
}
