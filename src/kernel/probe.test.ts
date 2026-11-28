import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { background, CancellationContext, type Context } from "./context.ts";
import { ResourceFailureReason, ResourceStatus } from "./health.ts";
import { HttpStatus } from "./http.ts";
import {
  AUTHORIZATION_HEADER,
  headerSecrets,
  probeHttp,
  redactReason,
  redactText,
  thrownReason,
} from "./probe.ts";
import { stopAfter } from "./stop-test-support.ts";

const SECRET = "test_private-resource-health-secret";
const URL = "https://probe.example/v1/check";
const HEADERS = { [AUTHORIZATION_HEADER]: `Bearer ${SECRET}` };
const NO_CALLS = 0;
const ONE_CALL = 1;
const REASON_LIMIT = 300;
const TEXT_WORDS = 200;
const TEXT_LENGTH = 1000;
const DEADLINE_MS = 50;

const check = (context: Context) => probeHttp(URL, HEADERS, context);

{
  for (const [status, expected] of [
    [HttpStatus.OK, ResourceStatus.Healthy],
    [HttpStatus.Unauthorized, ResourceStatus.Unhealthy],
    [HttpStatus.Forbidden, ResourceStatus.Unknown],
    [HttpStatus.InternalServerError, ResourceStatus.Unhealthy],
  ] as const) {
    test(`probeHttp maps HTTP ${status}, sends the expected request and releases the body`, async (t) => {
      const cancel = t.mock.fn();
      const fetch = t.mock.method(
        globalThis,
        "fetch",
        async () => new Response(new ReadableStream({ cancel }), { status }),
      );
      const result = await check(background);
      assert.equal(result, expected);
      assert.equal(fetch.mock.callCount(), ONE_CALL);
      assert.equal(cancel.mock.callCount(), ONE_CALL);
      assert.ok(!result.includes(SECRET));
    });
  }

  test(`probeHttp skips cancelled and expired contexts`, async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => {
      throw new Error("unexpected request");
    });
    const cancelled = new CancellationContext();
    cancelled.cancel();
    const expired = new CancellationContext(background, Date.now());
    assert.equal(await check(cancelled), ResourceStatus.Unknown);
    assert.equal(await check(expired), ResourceStatus.Unknown);
    assert.equal(fetch.mock.callCount(), NO_CALLS);
  });

  test(`probeHttp aborts an in-flight request through the context signal`, async (t) => {
    const context = new CancellationContext();
    const entered = Promise.withResolvers<AbortSignal>();
    stopAfter(t, () => context.cancel());
    t.mock.method(
      globalThis,
      "fetch",
      (_url: Parameters<typeof globalThis.fetch>[0], options?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = options!.signal!;
          signal.addEventListener("abort", () => reject(new Error(SECRET)), {
            once: true,
          });
          entered.resolve(signal);
        }),
    );
    const pending = check(context);
    const signal = await entered.promise;
    context.cancel();
    assert.equal(await pending, ResourceStatus.Unknown);
    assert.equal(signal, context.signal);
    assert.equal(signal.aborted, true);
  });
}

for (const [status, expected, failureReason] of [
  [
    HttpStatus.Unauthorized,
    ResourceStatus.Unhealthy,
    ResourceFailureReason.Unauthorized,
  ],
  [
    HttpStatus.Forbidden,
    ResourceStatus.Unknown,
    ResourceFailureReason.Forbidden,
  ],
  [
    HttpStatus.TooManyRequests,
    ResourceStatus.Unhealthy,
    ResourceFailureReason.RateLimited,
  ],
  [
    HttpStatus.InternalServerError,
    ResourceStatus.Unhealthy,
    ResourceFailureReason.InvalidResponse,
  ],
] as const) {
  test(`probeHttp observes ${status} as ${failureReason}`, async (t) => {
    const observed: Array<[string, string]> = [];
    const observe = (reason: string, observedReason: string) =>
      void observed.push([reason, observedReason]);
    t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(null, { status }),
    );
    assert.equal(await probeHttp(URL, HEADERS, background, observe), expected);
    assert.deepEqual(observed, [[`status=${status}`, failureReason]]);
  });
}

const REDACTED_TOKEN = "token [redacted]";
test("probeHttp observes a network error as unreachable without the secret", async (t) => {
  const observed: Array<[string, string]> = [];
  const observe = (reason: string, failureReason: string) =>
    void observed.push([reason, failureReason]);
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error(SECRET);
  });
  assert.equal(
    await probeHttp(URL, HEADERS, background, observe),
    ResourceStatus.Unknown,
  );
  assert.equal(observed.length, ONE_CALL);
  assert.equal(observed[0]![1], ResourceFailureReason.Unreachable);
  assert.ok(!observed[0]![0].includes(SECRET));
});

test("probeHttp past its deadline observes deadline_exceeded", async (t) => {
  const server = createServer(() => {});
  stopAfter(t, () => server.closeAllConnections());
  stopAfter(t, () => server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const observed: string[] = [];
  assert.equal(
    await probeHttp(
      `http://127.0.0.1:${port}/`,
      HEADERS,
      new CancellationContext(background, Date.now() + DEADLINE_MS),
      (_reason, failureReason) => void observed.push(failureReason),
    ),
    ResourceStatus.Unknown,
  );
  assert.deepEqual(observed, [ResourceFailureReason.DeadlineExceeded]);
});

test("probeHttp cancelled by its caller observes unclassified", async (t) => {
  const caller = new CancellationContext();
  t.mock.method(globalThis, "fetch", async () => {
    caller.cancel();
    throw caller.signal.reason;
  });
  const observed: string[] = [];
  assert.equal(
    await probeHttp(
      URL,
      HEADERS,
      caller,
      (_reason, failureReason) => void observed.push(failureReason),
    ),
    ResourceStatus.Unknown,
  );
  assert.deepEqual(observed, [ResourceFailureReason.Unclassified]);
});

test("redactReason removes secrets, bearer values, JWTs and long tokens and bounds the length", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature";
  const reason = redactReason(
    `failed ${SECRET} Bearer abc.def ${jwt} ${"A".repeat(400)}`,
    [SECRET],
  );
  assert.ok(!reason.includes(SECRET));
  assert.ok(!reason.includes("abc.def"));
  assert.ok(!reason.includes(jwt));
  assert.ok(reason.length <= REASON_LIMIT);
});

test("redactText answers a text with no secret unchanged and cuts nothing", () => {
  const text = "word ".repeat(TEXT_WORDS);
  assert.equal(text.length, TEXT_LENGTH);
  assert.equal(redactText(text), text);
});

test("redactText removes the secrets that redactReason removes", () => {
  const text = `failed ${SECRET} Bearer abc.def ${"A".repeat(400)}`;
  assert.ok(!redactText(text, [SECRET]).includes(SECRET));
  assert.ok(!redactText(text).includes("abc.def"));
  assert.ok(!redactText(text).includes("A".repeat(40)));
});

test("redactReason still answers at most 300 characters of a long text", () => {
  assert.equal(redactReason("word ".repeat(TEXT_WORDS)).length, REASON_LIMIT);
});

test("redactReason keeps an absolute file path that names the cause", () => {
  const path =
    "/home/kanthord/.local/share/kanthord/node_modules/@earendil-works/pi-ai/dist/auth/oauth/anthropic.js";
  const reason = redactReason(
    `OAuth auth derivation failed for anthropic: Cannot find module '${path}' imported from /home/kanthord/.local/share/kanthord/node_modules/@earendil-works/pi-ai/dist/auth/resolve.js`,
  );
  assert.ok(reason.includes(`'${path}'`));
  assert.ok(reason.includes("/pi-ai/dist/auth/resolve.js"));
  for (const token of [
    `${"A".repeat(40)}/${"B".repeat(8)}`,
    "abcdefgh/ijklmnop/qrstuvwx+yz012345/6789",
    "abcdefgh/ijklmnop/qrstuvwxyz012345678",
  ])
    assert.equal(redactReason(`token ${token}`), REDACTED_TOKEN);
});

test("thrownReason removes a short bare secret of a header value", () => {
  const short = "ghp_short1";
  const headers = {
    [AUTHORIZATION_HEADER]: `Bearer ${short}`,
    "x-api-key": short,
  };
  const reason = thrownReason(
    new Error(`request failed for ${short}`),
    headerSecrets(headers),
  );
  assert.ok(!reason.includes(short));
});

const POOL_ROOT = "/w/pool/0123456789abcdef0123456789abcdef";
const BARE_TOKEN = "Qx".repeat(20);
const PATH_SECRET = "pathsecretvalue";
const REDACTED_VALUE = "[redacted]";
const DOC_PATH = "docs/brainstorm/worker-service.impl.md";

test("redactText keeps an ERR_ code", () => {
  const text = "[ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY] Aborted";
  assert.equal(redactText(text), text);
});

test("redactText keeps a relative path that names an entry under root", () => {
  const root = mkdtempSync(join(tmpdir(), "probe-root-"));
  try {
    mkdirSync(join(root, "docs/brainstorm"), { recursive: true });
    writeFileSync(join(root, DOC_PATH), "x");
    const text = `grep -q x ${DOC_PATH}`;
    assert.equal(redactText(text, [], root), text);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("redactText keeps the old rule for a relative match that names no entry", () => {
  const root = mkdtempSync(join(tmpdir(), "probe-root-"));
  try {
    assert.equal(
      redactText(`grep -q x ${DOC_PATH}`, [], root),
      `grep -q x ${REDACTED_VALUE}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("redactText redacts a relative match with .. segments that names an entry outside root", () => {
  const root = mkdtempSync(join(tmpdir(), "probe-root-"));
  const outside = mkdtempSync(join(tmpdir(), "probe-outside-entry-"));
  try {
    writeFileSync(join(outside, "entry.txt"), "x");
    assert.equal(
      redactText(`cat ../${basename(outside)}/entry.txt`, [], root),
      `cat ${REDACTED_VALUE}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("redactText keeps a path that starts with root", () => {
  const text = `error in ${POOL_ROOT}/src/a.ts here`;
  assert.equal(redactText(text, [], POOL_ROOT), text);
});

test("redactText redacts a token segment after root that names no entry", () => {
  const token = "Qx".repeat(21);
  assert.equal(
    redactText(`x ${POOL_ROOT}/src/${token}`, [], POOL_ROOT),
    `x ${REDACTED_VALUE}`,
  );
});

test("redactText still redacts a bare token with and without root", () => {
  assert.equal(redactText(`t ${BARE_TOKEN}`), `t ${REDACTED_VALUE}`);
  assert.equal(
    redactText(`t ${BARE_TOKEN}`, [], POOL_ROOT),
    `t ${REDACTED_VALUE}`,
  );
});

test("redactText redacts a secret inside a kept path", () => {
  const text = redactText(
    `${POOL_ROOT}/src/${PATH_SECRET}/a.ts`,
    [PATH_SECRET],
    POOL_ROOT,
  );
  assert.ok(!text.includes(PATH_SECRET));
  assert.ok(text.includes(REDACTED_VALUE));
});

test("redactText keeps the old rule for a match with = under root", () => {
  assert.equal(
    redactText(`x ${POOL_ROOT}/src/a=b.ts`, [], POOL_ROOT),
    `x ${REDACTED_VALUE}`,
  );
});
