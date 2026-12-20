import { parseCommand } from './agent.ts';
import { spokenGen } from './testdata.ts';

// Turns what a person said (a voice transcript, so fillers, run-ons, "dot com", mis-hearings) into the agent's exact
// commands. It never acts: it proposes, and the session decides whether to show the person first. Where it is unsure
// it still proposes its best reading, flagged, so the person's correction is one edit away.
// shortcut: rules plus what earlier corrections taught, no language model; add one behind interpret() when the rules
// plateau (the eval in understand.test.ts says when).

// What the page offers right now, and (learned in earlier sessions) where its links lead.
export type Snapshot = { fields: string[]; clickables: string[]; headings?: string[]; pages?: Record<string, string> };
export type Lesson = { heard: string; commands: string[] }; // a person's earlier correction
export type Understood = { commands: string[]; notes: string[]; confident: boolean; learned: boolean };

const WORDS: Record<string, number> = { zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, eighty: 80, ninety: 90 };

// "three thousand" 3000, "eight thousand eighty" 8080, "five one seven three" 5173, "12" 12; undefined when it isn't a number.
export function numberOf(text: string): number | undefined {
  const tokens = text.toLowerCase().replace(/-/g, ' ').split(/\s+/).filter((token) => token !== '' && token !== 'and');
  if (tokens.length === 0) return undefined;
  if (tokens.every((token) => /^\d+$/.test(token) || (WORDS[token] ?? 99) < 10)) return Number(tokens.map((token) => (/^\d+$/.test(token) ? token : String(WORDS[token]))).join(''));
  let total = 0;
  let part = 0;
  for (const token of tokens) {
    if (/^\d+$/.test(token)) part += Number(token);
    else if (token === 'hundred') part = (part || 1) * 100;
    else if (token === 'thousand') {
      total += (part || 1) * 1000;
      part = 0;
    } else if (WORDS[token] !== undefined) part += WORDS[token];
    else return undefined;
  }
  return total + part;
}

const NUMBER_WORDS = Object.keys(WORDS).join('|');
const tidy = (text: string) => text.trim().replace(/^["'“”]+|["'“”.,!?]+$/g, '').trim();

// "localhost three thousand slash login" -> "localhost:3000/login"; "example dot com slash cart" -> "example.com/cart".
export function spokenUrl(text: string): string {
  const port = new RegExp(`\\b(localhost|\\d+\\.\\d+\\.\\d+\\.\\d+)\\s+(?:colon\\s+|port\\s+)?((?:(?:${NUMBER_WORDS}|hundred|thousand|and|\\d+)[\\s-]*)+)`, 'i');
  const withPort = text.replace(port, (all, host: string, spoken: string) => {
    const value = numberOf(spoken);
    return value === undefined ? all : `${host}:${value} `;
  });
  return withPort.replace(/\s+colon\s+/gi, ':').replace(/\s+slash\s*/gi, '/').replace(/\s+dot\s+/gi, '.').replace(/\s+/g, '').replace(/^https?\/\//i, (scheme) => scheme.replace('/', ':/'));
}

const looksLikeUrl = (text: string) => /^(https?:\/\/\S+|\/\S*|localhost\S*|\d+\.\d+\.\d+\.\d+\S*|[\w-]+(\.[\w-]+)+\S*)$/i.test(text);
const withScheme = (url: string) => (/^https?:\/\//i.test(url) || url.startsWith('/') ? url : `${/^(localhost|\d)/i.test(url) ? 'http' : 'https'}://${url}`);

// "abhijit at gmail dot com" -> "abhijit@gmail.com", only when it reads like an address.
export const spokenValue = (text: string): string => (spokenGen(text) !== undefined ? `{${spokenGen(text)}}` : /\bat\b.*\bdot\b/i.test(text) && !/[@]/.test(text) ? text.replace(/\s+at\s+/i, '@').replace(/\s+dot\s+/gi, '.').replace(/\s+/g, '') : text);

// --- grounding: say what the page calls it ---------------------------------------------------------------------

const squash = (text: string) => text.toLowerCase().replace(/log\s*in|sign\s*in/g, 'signin').replace(/log\s*out|sign\s*out/g, 'signout').replace(/gn/g, 'n').replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/[^a-z0-9]/g, '');

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length] ?? 0;
}

const score = (spoken: string, name: string): number => {
  const a = squash(spoken);
  const b = squash(name);
  if (a === '' || b === '') return 0;
  if (a === b) return 1;
  if (b.includes(a) || a.includes(b)) return 0.9 * (Math.min(a.length, b.length) / Math.max(a.length, b.length) + 0.1);
  return 1 - distance(a, b) / Math.max(a.length, b.length);
};

// The page's own name for what was said: exact, a close one (a mis-hearing: "sine in"), or the words as spoken.
export function ground(spoken: string, names: readonly string[]): { text: string; how: 'exact' | 'close' | 'unknown' } {
  // What is written on the page exactly as said wins over a look-alike ("Sign in" the button over "Log in" the link).
  const same = names.find((name) => name.trim().toLowerCase() === spoken.trim().toLowerCase());
  if (same !== undefined) return { text: same, how: 'exact' };
  const seen = new Set<string>();
  const ranked = names.filter((name) => !seen.has(squash(name)) && seen.add(squash(name))).map((name) => ({ name, value: score(spoken, name) })).sort((x, y) => y.value - x.value);
  const [best, second] = ranked;
  if (best === undefined || best.value < 0.65 || (second !== undefined && second.value > best.value - 0.05 && second.value >= 0.65)) return { text: spoken, how: 'unknown' };
  return { text: best.name, how: best.value === 1 || squash(best.name) === squash(spoken) ? 'exact' : 'close' };
}

// --- reading one clause -----------------------------------------------------------------------------------------

const LEAD = /^(?:(?:okay|ok|so|um+|uh+|er|and|then|now|alright|all right|also|just|actually|yeah|well|next|first|finally|after that|please)\b[\s,]*)+/i;
const POLITE = /^(?:(?:can|could|would|will) you(?: please)?|i (?:want|need|'d like|would like) you to|let'?s|you should|go ahead and|i want to|i'd like to)\s+/i;
const FIELD_NOUN = /\s+(?:field|box|input|bar|area|text ?box|text ?field|drop ?-?down(?: menu| list)?|select(?:or)?|picker|menu)$/i;
const CLICK_NOUN = /\s+(?:button|link|tab|icon|option|checkbox|menu|item)$/i;
const VERB = '(?:click|press|type|enter|put|fill|wait|open|go|check|make sure|verify|hit|tap|select|choose|save|add|navigate|visit|expect|undo|show)';

export const normalize = (text: string): string => text.toLowerCase().replace(/[^a-z0-9@. /]+/g, ' ').replace(/\s+/g, ' ').trim();

// A person's whole breath into clauses, one action each.
export function clausesOf(utterance: string): string[] {
  return utterance
    .split(new RegExp(`(?:[.;!?]\\s+|\\s*,\\s*(?:and\\s+)?(?:then\\s+)?|\\s+and\\s+then\\s+|\\s+then\\s+|\\s+after that,?\\s+|\\s+and\\s+(?=${VERB}\\b))`, 'i'))
    .map((clause) => clause.trim())
    .filter((clause) => clause !== '');
}

type Read = { command?: string; note?: string; confident: boolean };

function readClause(raw: string, page: Snapshot): Read {
  let c = raw.trim();
  let before = '';
  while (before !== c) {
    before = c;
    c = c.replace(LEAD, '').replace(POLITE, '').trim();
  }
  c = c.replace(/\bplease\b/gi, '').replace(/\s+/g, ' ').trim();
  const lower = c.toLowerCase();

  if (/^(?:undo|scratch|never ?mind|forget|take back|cancel)\b(?: that| it| the last(?: one| step)?)?$/.test(lower)) return { command: 'undo', confident: true };
  if (/^(?:look|what'?s on (?:the |this )?(?:page|screen)|what can i (?:do|click|press)(?: here)?|describe (?:the |this )?page)$/.test(lower)) return { command: 'look', confident: true };
  if (/^(?:show|list|read back)\b(?: me)?(?: the| what)?(?: steps?| recording| so far| we did)?$|^what (?:have|did) (?:we|i) (?:done|do)/.test(lower)) return { command: 'show', confident: true };
  if (/^(?:quit|exit|stop|close(?: the browser)?|i'?m done|that'?s (?:all|it))$/.test(lower)) return { command: 'quit', confident: true };

  const save = /^(?:save|add|record|keep|store)\b(.*)$|^(?:this|that|it)(?:'s| is| seems like| looks like)\b.*\b(?:flow|reusable)\b/.exec(lower);
  if (save !== null && (/\b(?:regression|suite|flow|test)\b/.test(lower) || /^save\b/.test(lower) || /^(?:add|keep|store|record) (?:this|that|it)$/.test(lower))) {
    const name = /\b(?:as|called|named)\s+(.+)$/.exec(c)?.[1] ?? /^save\s+(?!(?:this|that|it|the flow|the test|to |as )\b)(\S.*)$/i.exec(c)?.[1];
    return { command: `save${name === undefined ? '' : ` ${tidy(name)}`}`, confident: name !== undefined };
  }

  const wait = /^wait\b\s*(.*)$|^give it\s+(.*)$/.exec(lower);
  if (wait !== null) {
    const rest = (wait[1] ?? wait[2] ?? '').replace(/^(?:for|about|around|another|just)\s+/, '').replace(/^(?:for\s+)/, '');
    if (/^(?:a couple|couple)(?: of)?\s+(?:seconds?|secs?)$/.test(rest)) return { command: 'wait 2', confident: true };
    if (/^(?:a few|few)\s+(?:seconds?|secs?)$/.test(rest)) return { command: 'wait 3', confident: true };
    if (/^(?:a|one)\s+(?:second|sec|moment|bit|beat)$/.test(rest)) return { command: 'wait 1', confident: true };
    const time = /^(.+?)\s*(milliseconds?|ms|seconds?|secs?|s)?$/.exec(rest);
    const amount = time?.[1] === undefined ? undefined : /^\d+(\.\d+)?$/.test(time[1]) ? Number(time[1]) : numberOf(time[1]);
    if (amount !== undefined) return { command: `wait ${amount}${/^m/.test(time?.[2] ?? '') ? 'ms' : ''}`, confident: true };
    const target = tidy(rest.replace(/\s+(?:to|until it)?\s*(?:load|finish|appear|show(?: up)?|come up|be visible|display|loads|appears)$/, '').replace(/^(?:the|a|an)\s+/, ''));
    if (/^(?:the )?(?:page|it|everything|things|app|site|screen)$/.test(target)) return { note: 'Playwright waits for pages to load by itself, so I left that out of the test', confident: true };
    if (target !== '') return { command: `wait for ${tidy(c.slice(c.toLowerCase().indexOf(target)).slice(0, target.length))}`, confident: true };
    return { command: 'wait 1', confident: false };
  }

  const expect = /^(?:make sure|check|verify|confirm|ensure|assert|expect|i should see|i expect to see|we should see|you should see|it should (?:say|show)|see)(?: that)?\s+(.+)$/i.exec(c);
  if (expect !== null) {
    let what = tidy(expect[1] ?? '');
    const url = /^(?:the )?(?:url|address|page)(?: is| should be| contains| has| ends with)?\s+(\S+)$/i.exec(what);
    if (url?.[1] !== undefined) return { command: `expect url ${url[1].startsWith('/') ? url[1] : spokenUrl(url[1])}`, confident: true };
    what = tidy(what.replace(/^(?:(?:i|we|you) (?:can )?see\s+)/i, '').replace(/^(?:that |the page |it )?(?:says|shows|has|reads|displays|contains)\s+/i, '').replace(/\s+(?:is|are)?\s*(?:showing|visible|there|on the page|on screen|shows up|appears|appeared|present)$/i, ''));
    return what === '' ? { confident: false } : { command: `expect ${what}`, confident: true };
  }

  const fill =
    new RegExp(`^(?:type|enter|put|input|write|key in|punch in|fill in)\\s+(.+)\\s+(?:in|into|on|inside|to)\\s+(?:the\\s+)?(.+)$`, 'i').exec(c) ??
    undefined;
  if (fill !== null && fill !== undefined) {
    const field = ground(tidy((fill[2] ?? '').replace(FIELD_NOUN, '')), page.fields);
    return { command: `fill ${field.text} with ${spokenValue(tidy(fill[1] ?? ''))}`, confident: field.how !== 'unknown' };
  }
  const named = /^(?:fill in|fill out|fill|set|enter|put in|type in|type)\s+(?:the\s+|my\s+)?(.+?)\s+(?:with|to|as|=)\s+(.+)$/i.exec(c);
  if (named !== null) {
    const field = ground(tidy((named[1] ?? '').replace(FIELD_NOUN, '')), page.fields);
    return { command: `fill ${field.text} with ${spokenValue(tidy(named[2] ?? ''))}`, confident: field.how !== 'unknown' };
  }
  const bare = /^(?:fill in|fill out|enter|put in|type in|type)\s+(?:the\s+|my\s+)?(.+)$/i.exec(c);
  if (bare !== null) {
    const field = ground(tidy((bare[1] ?? '').replace(FIELD_NOUN, '')), page.fields);
    return { command: `fill ${field.text} with `, confident: false }; // no value was said: the person completes it
  }

  // Moving around a page the way a person does: any of the ways people ask to scroll, and how far.
  const scrolling = /^(?:please\s+)?(?:scroll|swipe|page (?:down|up)|(?:go|move|come|head|take me|bring me|look|keep going|slide|jump|skip)\s+(?:a bit\s+|a little\s+|further\s+|way\s+|all the way\s+|back\s+)?(?:down|up|lower|higher|to the (?:top|bottom|end))|(?:see|show me|let me see|reveal) (?:more|what'?s (?:below|above)|the rest)|further (?:down|up)|lower|higher)\b/i.test(c);
  if (scrolling) {
    const to = /\bto\s+(?!(?:the\s+)?(?:top|bottom|end)\b)(?:the\s+)?(.+?)$/i.exec(c);
    if (to !== null) return { command: `scroll to ${tidy(to[1] ?? '')}`, confident: true };
    const edge = /\b(?:all the way|the very|to the|bottom of|end of|top of)\b.*\b(top|bottom|end)\b|\b(?:the )?(top|bottom|end)(?: of (?:the )?page)?$/i.exec(c);
    if (edge !== null) return { command: `scroll ${/top/i.test(edge[0]) ? 'top' : 'bottom'}`, confident: true };
    const up = /\b(up|higher|back up|above)\b/i.test(c);
    const amount = /\b(a bit|a little|slightly|a tad|bit|little|tiny|just)\b/i.test(c) ? 300 : /\b(a lot|far|way|much|lots|a long way|all|entire|whole)\b/i.test(c) ? 1600 : undefined;
    return { command: `scroll ${up ? 'up' : 'down'}${amount === undefined ? '' : ` ${amount}`}`, confident: true };
  }

  const go = /^(?:go|navigate|head|jump|browse|take me|open|visit|load|launch|pull up|bring up|goto)\b(?: me)?(?: back)?(?: over)?(?: to)?\s+(.+)$/i.exec(c);
  if (go !== null) {
    const target = tidy((go[1] ?? '').replace(/^(?:the\s+|this\s+|that\s+)+/i, '').replace(/^(?:url|link|site|address|website)\s+/i, ''));
    const url = /^[\w./:-]+$/.test(target) ? target : spokenUrl(target.replace(/^slash\s+/i, '/'));
    if (looksLikeUrl(url) && !/^\/\//.test(url)) return { command: `open ${withScheme(url)}`, confident: true };
    const place = /^(.+?)\s+(?:page|screen|section)$/i.exec(target)?.[1] ?? target;
    const link = ground(place, page.clickables);
    if (link.how !== 'unknown') return { command: `click ${link.text}`, confident: true };
    // Not on this page, but an earlier session found where it leads.
    const known = ground(place.toLowerCase(), Object.keys(page.pages ?? {}));
    const path = known.how === 'unknown' ? undefined : page.pages?.[known.text];
    if (path !== undefined) return { command: `open ${path}`, confident: true };
    if (/^open$/i.test(/^\w+/.exec(c)?.[0] ?? '') && !/page|screen/i.test(target)) return { command: `click ${tidy(target)}`, confident: false };
    return { command: `open /${place.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, confident: false }; // a guess at the path
  }

  const key = /^(?:press|hit)\s+(?:the\s+)?(enter|return|escape|esc|tab|space(?:bar)?|backspace|delete|page ?up|page ?down|home|end|arrow ?(?:up|down|left|right)|(?:up|down|left|right) arrow)(?:\s+key)?$/i.exec(c);
  if (key !== null) {
    const name = (key[1] ?? '').toLowerCase().replace(/\s+/g, '');
    const arrow = /^(up|down|left|right)arrow$/.exec(name)?.[1];
    const names: Record<string, string> = { return: 'Enter', enter: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: 'Space', spacebar: 'Space', backspace: 'Backspace', delete: 'Delete', pageup: 'PageUp', pagedown: 'PageDown', home: 'Home', end: 'End' };
    return { command: `press ${arrow !== undefined ? `Arrow${arrow[0]?.toUpperCase()}${arrow.slice(1)}` : /^arrow/.test(name) ? `Arrow${name[5]?.toUpperCase()}${name.slice(6)}` : (names[name] ?? name)}`, confident: true };
  }
  const hover = /^(?:hover|mouse over|move (?:the )?mouse (?:to|over))(?:\s+(?:over|on))?\s+(?:the\s+)?(.+)$/i.exec(c);
  if (hover !== null) {
    const target = ground(tidy((hover[1] ?? '').replace(CLICK_NOUN, '')), page.clickables);
    return { command: `hover ${target.text}`, confident: target.how !== 'unknown' };
  }
  const choose = /^(?:select|choose|pick|set)\s+(?:the\s+)?(.+?)\s+(?:in|from|for|on)\s+(?:the\s+)?(.+)$/i.exec(c);
  if (choose !== null) {
    const field = ground(tidy((choose[2] ?? '').replace(FIELD_NOUN, '')), page.fields);
    if (field.how !== 'unknown') return { command: `select ${tidy(choose[1] ?? '')} in ${field.text}`, confident: true };
  }
  const tick = /^(tick|untick|uncheck|check|switch on|switch off|turn on|turn off)\s+(?:the\s+)?(.+?)(?:\s+(?:box|checkbox|toggle|switch))?$/i.exec(c);
  if (tick !== null) {
    const field = ground(tidy(tick[2] ?? ''), page.fields);
    if (field.how !== 'unknown') return { command: `${/^(?:tick|check|switch on|turn on)$/i.test(tick[1] ?? '') ? 'check' : 'uncheck'} ${field.text}`, confident: true };
  }

  // "click the radio box for small", "pick the express option", "turn on the newsletter switch": the control, by its name.
  const control = /^(?:click|select|choose|pick|tick|check|press|hit|tap|toggle|turn on|switch on)\s+(?:on\s+)?(?:the\s+)?(?:radio(?:\s+(?:button|box))?|check\s?box|tick\s?box|option|toggle|switch)(?:\s+(?:for|of|called|named|labell?ed|saying|that says))?\s+(.+)$/i.exec(c);
  if (control !== null) {
    const name = tidy(control[1] ?? '');
    const button = ground(name, page.clickables);
    if (button.how !== 'unknown') return { command: `click ${button.text}`, confident: true };
    const field = ground(name, page.fields);
    return { command: `check ${field.text}`, confident: field.how !== 'unknown' };
  }
  // "change size to large", "set the country to india", "pick large from the dropdown for size"
  const change = /^(?:change|set|switch|make)\s+(?:the\s+)?(.+?)\s+(?:to|as|=)\s+(.+)$/i.exec(c);
  if (change !== null) {
    const field = ground(tidy((change[1] ?? '').replace(FIELD_NOUN, '')), page.fields);
    if (field.how !== 'unknown') return { command: `select ${tidy(change[2] ?? '')} in ${field.text}`, confident: true };
  }
  const click = /^(?:click|press|hit|tap|push|select|choose|pick|check|toggle)(?: on)?\s+(?:the\s+)?(.+)$/i.exec(c);
  if (click !== null) {
    // "add to cart on the desk lamp": the control, then the thing it belongs to.
    const [, what = '', context] = /^(.+?)\s+(?:on|for|next to|beside|of|in|under|from)\s+(?:the\s+)?(.+)$/i.exec(click[1] ?? '') ?? [];
    const inner = context === undefined ? undefined : ground(tidy(what.replace(CLICK_NOUN, '')), page.clickables);
    if (inner !== undefined && context !== undefined && inner.how !== 'unknown') return { command: `click ${inner.text} within ${tidy(context)}`, confident: true };
    const target = ground(tidy((click[1] ?? '').replace(CLICK_NOUN, '')), page.clickables);
    return { command: `click ${target.text}`, confident: target.how !== 'unknown' };
  }
  if (/^(?:log ?in|sign ?in|submit|continue|log ?out|sign ?out)$/i.test(c)) {
    const target = ground(c, page.clickables);
    return { command: `click ${target.text}`, confident: target.how !== 'unknown' };
  }

  // "password hunter2": a field's name, then its value, as people say it after "type me@x.com in the email box".
  const field = [...page.fields].sort((a, b) => b.length - a.length).find((name) => lower.startsWith(`${name.toLowerCase()} `));
  if (field !== undefined) return { command: `fill ${field} with ${spokenValue(tidy(c.slice(field.length).replace(/^\s*(?:is|as|to|=)\s+/i, '')))}`, confident: true };

  // Already an exact command ("click Sign in", "fill Email with a@b.c")? Keep it, grounded like the rest.
  const exact = parseCommand(c);
  return exact === undefined ? { confident: false } : { command: c, confident: true };
}

// Learned clauses first: a correction beats a rule.
function lessonFor(heard: string, lessons: readonly Lesson[]): Lesson | undefined {
  const exact = lessons.findLast((lesson) => lesson.heard === heard);
  if (exact !== undefined) return exact;
  const words = new Set(heard.split(' '));
  let best: { lesson: Lesson; value: number } | undefined;
  for (const lesson of lessons) {
    const other = new Set(lesson.heard.split(' '));
    const value = [...words].filter((word) => other.has(word)).length / new Set([...words, ...other]).size;
    if (value >= 0.8 && (best === undefined || value >= best.value)) best = { lesson, value };
  }
  return best?.lesson;
}

export function interpret(utterance: string, page: Snapshot, lessons: readonly Lesson[] = []): Understood {
  const whole = lessonFor(normalize(utterance), lessons);
  if (whole !== undefined) return { commands: whole.commands, notes: [], confident: true, learned: true };
  const out: Understood = { commands: [], notes: [], confident: true, learned: false };
  // A name the page really has, with a comma or full stop inside ("Alone, then ask for a review"), is one thing.
  const kept: string[] = [];
  const guarded = [...page.clickables, ...page.fields]
    .filter((name) => /[,.;!?]/.test(name))
    .sort((x, y) => y.length - x.length)
    .reduce((text, name) => text.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (found) => `\u0001${kept.push(found) - 1}\u0001`), utterance);
  for (const clause of clausesOf(guarded).map((part) => part.replace(/\u0001(\d+)\u0001/g, (_, index: string) => kept[Number(index)] ?? ''))) {
    const lesson = lessonFor(normalize(clause), lessons);
    if (lesson !== undefined) {
      out.commands.push(...lesson.commands);
      out.learned = true;
      continue;
    }
    const read = readClause(clause, page);
    if (read.command !== undefined) out.commands.push(read.command);
    if (read.note !== undefined) out.notes.push(read.note);
    if (!read.confident) out.confident = false;
    if (read.command === undefined && read.note === undefined) out.notes.push(`I didn't get "${clause}"`);
  }
  if (out.commands.some((command) => command.startsWith('save '))) out.commands = out.commands.filter((command) => command !== 'save');
  if (out.commands.length === 0 || out.notes.some((note) => note.startsWith("I didn't"))) out.confident = false;
  return out;
}
