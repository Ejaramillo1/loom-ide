/** How the selected work's goal relates to the globally active intent.
    Identity is by ID only: two intents with the same statement are still
    different intents. */
export type IntentRelation =
  | "matched" // the work's goal is the active intent
  | "different" // the work's goal is another, known intent
  | "goal-missing" // the work names an intent that no longer exists
  | "unlinked" // the work has no goal intent
  | "no-work"; // nothing is selected

export function intentRelation(
  work: { intent_id?: string | null } | null | undefined,
  activeIntentId: string | null,
  knownIntentIds: readonly string[],
): IntentRelation {
  if (!work) return "no-work";
  const goal = work.intent_id || null;
  if (!goal) return "unlinked";
  if (!knownIntentIds.includes(goal)) return "goal-missing";
  return goal === activeIntentId ? "matched" : "different";
}

/** The label above the active-intent card. Matched work shows no card
    title: the Goal row already names that intent. */
export function activeIntentHeading(relation: IntentRelation): string {
  switch (relation) {
    case "matched":
      return "";
    case "different":
      return "Active intent · not this work's goal";
    case "goal-missing":
      return "Active intent · this work's goal intent was not found";
    case "unlinked":
      return "Active intent · this work has no linked goal";
    default:
      return "Active intent";
  }
}
