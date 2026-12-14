/** The single line the Context inspector shows when no section has content.
    Offline wording follows D9: "The Loom server is offline." */
export function inspectorEmptyText(statusKnown: boolean, reachable: boolean): string {
  if (!statusKnown) return "Checking the Loom server…";
  if (!reachable) return "The Loom server is offline. Server details appear here once it reconnects.";
  return "No session selected and Loom reported no server details. Pick a session in the Conversation tab.";
}

/** The read-only model catalogue is only a fallback: when the Session model
    picker is shown, the picker is the single model surface. */
export function showModelCatalog(hasSessionDetail: boolean, modelCount: number): boolean {
  return modelCount > 0 && !hasSessionDetail;
}
