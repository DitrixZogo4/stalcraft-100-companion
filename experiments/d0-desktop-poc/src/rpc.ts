import { invoke } from "@tauri-apps/api/core";

/**
 * Typed wrappers around the two Tauri commands exposed by the Rust shell:
 * - `rpc(method, params)` forwards a JSON-RPC style call to the Node sidecar.
 * - `sidecar_status()` reports the supervised sidecar process state.
 * Errors coming back from the sidecar keep their structured {code, message, details} shape.
 */

export interface RpcErrorShape {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export class RpcCallError extends Error {
  code: string;
  details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "RpcCallError";
    this.code = code;
    this.details = details;
  }
}

function toRpcError(error: unknown): RpcCallError {
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    const shape = error as { code?: unknown; message?: unknown; details?: unknown };
    return new RpcCallError(
      String(shape.code ?? "UNKNOWN_ERROR"),
      String(shape.message ?? "unknown error"),
      (shape.details as Record<string, unknown> | undefined) ?? undefined,
    );
  }
  return new RpcCallError("IPC_ERROR", error instanceof Error ? error.message : String(error));
}

export async function rpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  try {
    return await invoke<T>("rpc", { method, params });
  } catch (error) {
    throw toRpcError(error);
  }
}

export interface SidecarStatus {
  state: string;
  pid?: number;
  restarts?: number;
  lastError?: string;
  dbPath?: string;
}

export async function sidecarStatus(): Promise<SidecarStatus> {
  try {
    return await invoke<SidecarStatus>("sidecar_status");
  } catch (error) {
    throw toRpcError(error);
  }
}

export interface HealthResult {
  status: string;
  ready: boolean;
  pid: number;
  protocol: number;
  uptimeMs: number;
  node: string;
  sqliteVersion: string;
  txActive: boolean;
}

export interface GuideSummary {
  id: string;
  slug: string;
  title: string;
  latestPublishedVersionNo: number | null;
  latestVersionStatus: string | null;
  latestPublishedAt: string | null;
  versionCount: number;
}

export interface GuideListResult {
  query: string;
  guides: GuideSummary[];
}

export interface DraftResult {
  guideId: string;
  slug: string;
  title: string;
  versionId: string;
  versionNo: number;
  status: string;
  contentHash: string;
  itemCount: number;
}

export interface VersionActionResult {
  guideId: string;
  slug: string;
  versionId: string;
  versionNo: number;
  status: string;
  contentHash: string;
}

export interface PublishResult extends VersionActionResult {
  publishedAt: string;
  publishedBy: string;
}

export interface HoldTransactionResult {
  id: string;
  committed: boolean;
  heldMs: number;
}

export interface BusyResult {
  busyMs: number;
}
