import { isMainThread } from "node:worker_threads";
import { replaceWithExit } from "../src/kernel/exit.ts";

if (process.env.NODE_TEST_CONTEXT === "child-v8") {
  process.stdout._handle?.setBlocking?.(true);
  if (isMainThread) process.reallyExit = replaceWithExit;
}
