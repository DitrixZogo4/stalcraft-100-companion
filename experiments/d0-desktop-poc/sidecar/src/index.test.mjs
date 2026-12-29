#!/usr/bin/env node
import { startSidecar } from "./bootstrap.mjs";
import { createTestHandlers, TEST_METHOD_NAMES } from "./test-service.mjs";

/**
 * Development/CI test entrypoint. Adds test-only RPC handlers on top of the
 * production ones. This file and test-service.mjs are excluded from the
 * production bundle staged into the installer.
 */
await startSidecar({
  extraMethodNames: TEST_METHOD_NAMES,
  createExtraHandlers: (ctx) => createTestHandlers(ctx),
  allowFaultInjection: true,
});
