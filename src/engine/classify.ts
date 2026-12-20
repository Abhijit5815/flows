import { FALLBACK_CATEGORY_ID, type Category } from '../model/category.ts';
import type { Flow } from '../model/flow.ts';

export type Classified = Pick<Flow, 'category' | 'destructive'>;

// Plain words, no model: a flow that deletes, cancels or resets something is held for a person's say-so before a
// test may run it. The first category whose words appear in the flow's text wins; none matching is "browse".
const DESTRUCTIVE = /\b(delete|remove|cancel|refund|destroy|drop|purge|wipe|deactivate|terminate|revoke|reset|unsubscribe|close account)\b/i;
const CATEGORY_WORDS: [string, RegExp][] = [
  ['auth', /\b(log ?in|log ?out|sign ?in|sign ?out|sign ?up|register|password|session|token|auth)\b/i],
  ['admin', /\b(admin|moderat|manage users|dashboard)\b/i],
  ['search', /\b(search|filter|find|query)\b/i],
  ['settings', /\b(settings?|profile|account|preferences?)\b/i],
  ['create-edit', /\b(create|add|new|edit|update|save|submit|post|checkout|order|upload|put|patch)\b/i],
];

export function classify(text: string, categories: readonly Category[]): Classified {
  const allowed = new Set(categories.filter((category) => category.id !== FALLBACK_CATEGORY_ID).map((category) => category.id));
  const hit = CATEGORY_WORDS.find(([id, words]) => allowed.has(id) && words.test(text));
  return { destructive: DESTRUCTIVE.test(text) ? 'yes' : 'no', category: hit?.[0] ?? (allowed.has('browse') ? 'browse' : FALLBACK_CATEGORY_ID) };
}
