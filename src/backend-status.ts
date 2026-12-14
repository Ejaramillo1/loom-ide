// The local Loom backend as Loom Desktop supervises it (src-tauri/src/backend.rs).
// Pure helpers so the status pill wording is testable without the DOM.

export type BackendPhase = "starting" | "ready" | "degraded" | "stopped";
export type BackendOwner = "desktop" | "external" | "none";

export interface LoomBackendStatus {
  phase: BackendPhase;
  owner: BackendOwner;
  addr: string;
  pid: number | null;
  binary: string | null;
  restarts: number;
  last_error: string | null;
  detail: string;
}

/** Tauri event carrying a LoomBackendStatus on every change. */
export const BACKEND_STATUS_EVENT = "loom-backend-status";

export interface PillText {
  text: string;
  title: string;
}

/**
 * What the status pill says while the Loom gateway is not reachable, when
 * the supervisor knows more than "offline". Null keeps the pill's own copy.
 */
export function backendOfflinePill(status: LoomBackendStatus | null): PillText | null {
  if (!status) return null;
  const error = status.last_error ? ` Last error: ${status.last_error}` : "";
  switch (status.phase) {
    case "starting":
      return status.owner === "desktop"
        ? { text: "Starting Loom…", title: `${status.detail} Loom Desktop is waiting for it to answer at ${status.addr}.` }
        : { text: "Checking Loom…", title: status.detail };
    case "degraded":
      return { text: "Loom restarting…", title: `${status.detail}${error}` };
    case "stopped":
      return {
        text: "Loom stopped",
        title: `${status.detail}${error} Click to retry.`,
      };
    case "ready":
      return null;
  }
}

/** One sentence for the pill tooltip saying who runs the backend. */
export function backendOwnerNote(status: LoomBackendStatus | null): string {
  if (!status) return "";
  if (status.owner === "desktop") {
    return `Loom Desktop started this backend${status.pid ? ` (pid ${status.pid})` : ""} and stops it on exit.`;
  }
  if (status.owner === "external") {
    return "This backend was already running; Loom Desktop leaves it running on exit.";
  }
  return "";
}

/** Whether a click on the pill should ask the supervisor to retry. */
export function backendWantsRetry(status: LoomBackendStatus | null): boolean {
  return status?.phase === "stopped";
}
