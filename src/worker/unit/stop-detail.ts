import { z } from "zod";
import { REASON_MAX_LENGTH } from "../../kernel/probe.ts";
import { STOP_DETAIL_MAX_LENGTH } from "../../scheduler/contract.ts";

export const OUTPUT_TAIL_LENGTH = 1500;
const NO_LENGTH = 0;
const QUOTES_LENGTH = 2;
const HALVES = 2;
const textSchema = z.string();
const ARRAY_SEPARATOR_LENGTH = 1;
const OUTPUT_TAIL_FIELD = "output_tail";
const CHANGED_FILES_FIELD = "changed_tracked_files";
const CHANGED_FILES_OMITTED_FIELD = "changed_tracked_files_omitted";
const LOW_SURROGATE_FIRST = 0xdc00;
const LOW_SURROGATE_LAST = 0xdfff;

export interface DetailInput {
  fields: Record<string, unknown>;
  tail: string;
  files?: readonly string[];
  omitted?: number;
}

interface DetailParts {
  fields: Record<string, unknown>;
  tail: string | null;
  files: readonly string[] | undefined;
  omitted: number;
}

function jsonLength(value: string): number {
  return JSON.stringify(value).length;
}

function renderDetail(parts: DetailParts): string {
  return JSON.stringify({
    ...parts.fields,
    ...(parts.tail === null ? {} : { [OUTPUT_TAIL_FIELD]: parts.tail }),
    ...(parts.files === undefined
      ? {}
      : { [CHANGED_FILES_FIELD]: parts.files }),
    ...(parts.omitted > NO_LENGTH
      ? { [CHANGED_FILES_OMITTED_FIELD]: parts.omitted }
      : {}),
  });
}

function omittedFieldLength(count: number): number {
  return count > NO_LENGTH
    ? JSON.stringify({ [CHANGED_FILES_OMITTED_FIELD]: count }).length - 1
    : NO_LENGTH;
}

function cutJson(value: string, limit: number): string {
  let length = QUOTES_LENGTH;
  let end = NO_LENGTH;
  for (const character of value) {
    length += jsonLength(character) - QUOTES_LENGTH;
    if (length > limit) break;
    end += character.length;
  }
  return value.slice(NO_LENGTH, end);
}

function cutFields(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      textSchema.safeParse(value).success
        ? cutJson(String(value), REASON_MAX_LENGTH)
        : value,
    ]),
  );
}

function longestStringKey(fields: Record<string, unknown>): string | null {
  let longest: string | null = null;
  let longestLength = NO_LENGTH;
  for (const [key, value] of Object.entries(fields)) {
    const text = textSchema.safeParse(value);
    if (!text.success || text.data.length === NO_LENGTH) continue;
    const length = jsonLength(text.data);
    if (length <= longestLength) continue;
    longest = key;
    longestLength = length;
  }
  return longest;
}

function cutLongestFirst(
  fields: Record<string, unknown>,
  render: (fields: Record<string, unknown>) => string,
): string {
  const cut = { ...fields };
  let detail = render(cut);
  while (detail.length > STOP_DETAIL_MAX_LENGTH) {
    const key = longestStringKey(cut);
    if (key === null) break;
    const value = String(cut[key]);
    const excess = detail.length - STOP_DETAIL_MAX_LENGTH;
    cut[key] = cutJson(
      value,
      Math.max(jsonLength(value) - excess, QUOTES_LENGTH),
    );
    detail = render(cut);
  }
  return detail;
}

function keptFileCount(
  files: readonly string[],
  room: number,
  slack: number,
): number {
  let used = NO_LENGTH;
  let kept = NO_LENGTH;
  for (const [index, file] of files.entries()) {
    used +=
      jsonLength(file) +
      (index > NO_LENGTH ? ARRAY_SEPARATOR_LENGTH : NO_LENGTH);
    if (used <= room) kept = index + 1;
  }
  return used <= room + slack ? files.length : kept;
}

function startsWithLowSurrogate(text: string): boolean {
  const code = text.charCodeAt(NO_LENGTH);
  return code >= LOW_SURROGATE_FIRST && code <= LOW_SURROGATE_LAST;
}

function suffixOf(tail: string, length: number): string {
  const suffix = tail.slice(tail.length - length);
  return startsWithLowSurrogate(suffix) ? suffix.slice(1) : suffix;
}

function fittedTail(tail: string, room: number): string {
  const limited = tail.slice(-OUTPUT_TAIL_LENGTH);
  let low = NO_LENGTH;
  let high = limited.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / HALVES);
    if (jsonLength(suffixOf(limited, middle)) <= room) low = middle;
    else high = middle - 1;
  }
  return suffixOf(limited, low);
}

export function fittedDetail(input: DetailInput): string {
  const fields = cutFields(input.fields);
  const files = input.files;
  const already = input.omitted ?? NO_LENGTH;
  const total = files === undefined ? NO_LENGTH : files.length + already;
  const bare = renderDetail({
    fields,
    tail: "",
    files: files === undefined ? undefined : [],
    omitted: total,
  });
  if (bare.length > STOP_DETAIL_MAX_LENGTH)
    return cutLongestFirst(fields, (cut) =>
      renderDetail({
        fields: cut,
        tail: null,
        files: undefined,
        omitted: total,
      }),
    );
  const kept =
    files === undefined
      ? NO_LENGTH
      : keptFileCount(
          files,
          STOP_DETAIL_MAX_LENGTH - bare.length,
          omittedFieldLength(total) - omittedFieldLength(already),
        );
  const keptFiles = files?.slice(NO_LENGTH, kept);
  const omitted = files === undefined ? NO_LENGTH : total - kept;
  const skeleton = renderDetail({
    fields,
    tail: "",
    files: keptFiles,
    omitted,
  });
  const room = STOP_DETAIL_MAX_LENGTH - skeleton.length + QUOTES_LENGTH;
  return renderDetail({
    fields,
    tail: fittedTail(input.tail, room),
    files: keptFiles,
    omitted,
  });
}
