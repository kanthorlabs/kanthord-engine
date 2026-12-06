if (process.env.NODE_TEST_CONTEXT === "child-v8")
  process.stdout._handle?.setBlocking?.(true);
