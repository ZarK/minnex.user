/**
 * The hub definition of Minnex User: the kinds of user-records.md v2 from @tjalve/minnex-facts, with one change.
 * User keeps one person record, the owner (decision 46), so every person claim joins the owner's record, whatever
 * Contacts reference it carries.
 */
import { userHub, type HubDefinition, type JoinFunction } from "@tjalve/minnex-facts";

/** Every person claim joins the person record that exists: there is only the owner. */
const ownerJoin: JoinFunction = (_item, clusters) => [...clusters];

export const ownerHub: HubDefinition = {
  ...userHub,
  kinds: userHub.kinds.map((k) => (k.kind === "person" ? { ...k, join: { rule: "custom" as const, candidates: ownerJoin } } : k)),
};

/** The kinds of Minnex User, with the plural that scopes and capability ids use. */
export const KINDS = ownerHub.kinds.map((k) => ({ kind: k.kind, plural: k.plural }));

/** The producer scopes of user-records.md v2 (Scopes in v1). */
export const SCOPES: readonly string[] = [
  "photos.trips",
  "photos.stays",
  "finance.homes",
  "finance.trips",
  "finance.chapters",
  "finance.milestones",
  "health.stays",
  "health.places",
  "health.trips",
  "health.milestones",
  "contacts.persons",
  "contacts.homes",
  "contacts.workplaces",
];

export function kindOfPlural(plural: string): string | undefined {
  return KINDS.find((k) => k.plural === plural)?.kind;
}
