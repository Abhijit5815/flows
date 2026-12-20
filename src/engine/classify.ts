import { FALLBACK_CATEGORY_ID, type Category } from '../model/category.ts';
import type { Flow } from '../model/flow.ts';

export type Classified = Pick<Flow, 'category' | 'destructive'>;

// Plain words, no model. A flow that deletes, cancels, resets or changes existing data is held for a person's say-so
// before a test may run it. Scored on ground-truth/flow-labels.json (see classify.test.ts).
const STRONG = /\b(delete|remove|cancel|refund|destroy|drop|purge|wipe|deactivate|terminate|revoke|reset|unsubscribe|close account)\b|^(DELETE)\s/i;
// Changing a record is a write too, but merely opening the page that edits it is not.
const CHANGES = /\b(update|edit|rename|overwrite|modify|patch|put|change)\b|^(PUT|PATCH)\s/i;
const JUST_OPENS = /^(page:|view|open|read|see|browse|list|show|visit|go to)/i;

// In order: the first that matches wins, so "Admin resets a password" is admin's and "Change my password" settings'.
const ADMIN = /\b(admin(istrator)?s?|moderator|support staff|any user|all (users|organi[sz]ations)|another user'?s|reported)\b/i;
const SEARCH = /\b(search|filter|sort|narrow|look ?up|find|query|results)\b/i;
const VIEW = /^(view|open|read|see|browse|list|show|visit|go to)\b/i;
const OWN_SETTING = /^(change|update|edit|set|turn|switch|pick|choose|configure)\b.*\b(my|account|password|theme|language|time ?zone|notification|emails?|preference|avatar|display name|profile|setting)/i;
const AUTH = /\b(log ?in|log ?out|sign ?(in|out|up|ing)|register|(create|new) (an )?account|verify|one-time|guest|password|session|token|auth)\b/i;
const SETTINGS = /\b(settings?|preferences?|profile|account)\b/i;
const CREATE_EDIT = /\b(create|add|new|edit|update|rename|duplicate|save|submit|post|checkout|order|upload|put|patch)\b/i;

export function classify(text: string, categories: readonly Category[]): Classified {
  const allowed = new Set(categories.filter((category) => category.id !== FALLBACK_CATEGORY_ID).map((category) => category.id));
  const order: [string, boolean][] = [
    ['admin', ADMIN.test(text)],
    ['search', SEARCH.test(text)],
    ['browse', VIEW.test(text)],
    ['settings', OWN_SETTING.test(text)],
    ['auth', AUTH.test(text)],
    ['settings', SETTINGS.test(text)],
    ['create-edit', CREATE_EDIT.test(text)],
  ];
  const hit = order.find(([id, matches]) => matches && allowed.has(id));
  return { destructive: STRONG.test(text) || (CHANGES.test(text) && !JUST_OPENS.test(text)) ? 'yes' : 'no', category: hit?.[0] ?? (allowed.has('browse') ? 'browse' : FALLBACK_CATEGORY_ID) };
}
