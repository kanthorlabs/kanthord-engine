import assert from "node:assert/strict";
import { test } from "node:test";
import { REASON_MAX_LENGTH } from "../../kernel/probe.ts";
import { STOP_DETAIL_MAX_LENGTH } from "../../scheduler/contract.ts";
import { fittedDetail, OUTPUT_TAIL_LENGTH } from "./stop-detail.ts";

const ESCAPE = "\u001b";
const CONTROL = "\u0001";
const ESCAPE_PERIOD = 5;
const FILE_COUNT = 20000;
const FILE_LENGTH = 40;
const FIELD_COUNT = 10;
const SIX_FIELDS = 6;
const QUOTES = 2;
const FAILED_EXIT = 1;
const NEXT = 1;
const NO_INDEX = 0;
const SMALL_FILE_COUNT = 10;
const LONG_FIELD_LENGTH = 400;

function parsed(detail: string): Record<string, unknown> {
  assert.ok(detail.length <= STOP_DETAIL_MAX_LENGTH);
  return JSON.parse(detail);
}

function withTail(tail: string): string {
  return JSON.stringify({ exit_code: FAILED_EXIT, output_tail: tail });
}

test("short fields and a short tail keep the fields in order and the whole tail", () => {
  const detail = fittedDetail({
    fields: { exit_code: FAILED_EXIT, command: "make" },
    tail: "done",
  });
  assert.deepEqual(Object.keys(parsed(detail)), [
    "exit_code",
    "command",
    "output_tail",
  ]);
  assert.deepEqual(parsed(detail), {
    exit_code: FAILED_EXIT,
    command: "make",
    output_tail: "done",
  });
});

test("an ANSI tail keeps the longest raw suffix that fits", () => {
  const tail = Array.from({ length: OUTPUT_TAIL_LENGTH }, (_, index) =>
    index % ESCAPE_PERIOD === NO_INDEX ? ESCAPE : "a",
  ).join("");
  const kept = String(
    parsed(fittedDetail({ fields: { exit_code: FAILED_EXIT }, tail }))
      .output_tail,
  );
  assert.ok(kept.length > NO_INDEX);
  assert.ok(tail.endsWith(kept));
  const longer = tail.slice(tail.length - kept.length - NEXT);
  assert.ok(withTail(longer).length > STOP_DETAIL_MAX_LENGTH);
  assert.ok(withTail(kept).length <= STOP_DETAIL_MAX_LENGTH);
});

test("many files keep the longest prefix that fits and count the omitted files", () => {
  const files = Array.from({ length: FILE_COUNT }, (_, index) =>
    String(index).padStart(FILE_LENGTH, "f"),
  );
  const result = parsed(
    fittedDetail({ fields: { exit_code: FAILED_EXIT }, tail: "tail", files }),
  );
  const kept = result.changed_tracked_files as string[];
  assert.ok(kept.length > NO_INDEX);
  assert.deepEqual(kept, files.slice(NO_INDEX, kept.length));
  assert.equal(result.changed_tracked_files_omitted, FILE_COUNT - kept.length);
  const next = files.slice(NO_INDEX, kept.length + NEXT);
  const longer = JSON.stringify({
    exit_code: FAILED_EXIT,
    output_tail: "",
    changed_tracked_files: next,
    changed_tracked_files_omitted: FILE_COUNT - next.length,
  });
  assert.ok(longer.length > STOP_DETAIL_MAX_LENGTH);
});

test("fields that leave no room for the files and the tail drop both and count every file", () => {
  const fixed = Object.fromEntries(
    Array.from({ length: SIX_FIELDS }, (_, index) => [
      `field_${index}`,
      "x".repeat(REASON_MAX_LENGTH - QUOTES),
    ]),
  );
  const omittedOnly = (fields: Record<string, unknown>) =>
    JSON.stringify({
      ...fields,
      changed_tracked_files_omitted: SMALL_FILE_COUNT,
    });
  const room =
    STOP_DETAIL_MAX_LENGTH - omittedOnly({ ...fixed, rest: "" }).length;
  const fields = { ...fixed, rest: "y".repeat(room) };
  const files = Array.from({ length: SMALL_FILE_COUNT }, (_, index) =>
    String(index),
  );
  const bare = JSON.stringify({
    ...fields,
    output_tail: "",
    changed_tracked_files: [],
    changed_tracked_files_omitted: SMALL_FILE_COUNT,
  });
  assert.ok(bare.length > STOP_DETAIL_MAX_LENGTH);
  assert.ok(omittedOnly(fields).length <= STOP_DETAIL_MAX_LENGTH);
  const result = parsed(fittedDetail({ fields, tail: "tail", files }));
  assert.ok(!("output_tail" in result));
  assert.ok(!("changed_tracked_files" in result));
  assert.equal(result.changed_tracked_files_omitted, SMALL_FILE_COUNT);
});

test("many fields of control characters still give a detail within the limit", () => {
  const fields = Object.fromEntries(
    Array.from({ length: FIELD_COUNT }, (_, index) => [
      `field_${index}`,
      CONTROL.repeat(REASON_MAX_LENGTH),
    ]),
  );
  parsed(fittedDetail({ fields, tail: "tail", files: ["a"] }));
});

test("a field is cut so that its JSON text holds at most 300 characters", () => {
  const result = parsed(
    fittedDetail({
      fields: { command: CONTROL.repeat(LONG_FIELD_LENGTH) },
      tail: "",
    }),
  );
  assert.ok(JSON.stringify(result.command).length <= REASON_MAX_LENGTH);
});

test("a tail that ends in a surrogate pair at the cut point holds no lone surrogate", () => {
  const pair = "\u{1F600}";
  const tail = `${pair.repeat(OUTPUT_TAIL_LENGTH / pair.length)}a`;
  const result = parsed(
    fittedDetail({ fields: { exit_code: FAILED_EXIT }, tail }),
  );
  const kept = String(result.output_tail);
  assert.ok(kept.length > NO_INDEX);
  assert.equal(kept.length, OUTPUT_TAIL_LENGTH - NEXT);
  assert.ok(kept.isWellFormed());
});
