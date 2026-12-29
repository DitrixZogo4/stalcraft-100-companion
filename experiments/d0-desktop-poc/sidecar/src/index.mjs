#!/usr/bin/env node
import { startSidecar } from "./bootstrap.mjs";

/**
 * Production sidecar entrypoint (staged into the installer bundle).
 * Registers production RPC methods only; development/CI-only modules are not
 * part of the staged resources (see scripts/stage-sidecar.mjs and
 * scripts/check-prod-bundle.mjs).
 */
await startSidecar();
