import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempProject } from '../shared/testing/project.ts';
import { accuracy, learn, loadLessons, record } from './learning.ts';
import { ground, interpret, numberOf, spokenUrl, spokenValue, type Snapshot } from './understand.ts';

const page: Snapshot = { fields: ['Email', 'Password', 'Search products'], clickables: ['Sign in', 'Add to cart', 'Cart', 'Products', 'Forgot password?'] };
const said = (utterance: string) => interpret(utterance, page).commands;

// The eval: how real people talk, and what the agent should make of it. Grow this with every correction worth keeping.
const EVAL: [string, string[]][] = [
  ['okay so go to localhost three thousand slash login', ['open http://localhost:3000/login']],
  ['open this URL example dot com slash cart', ['open https://example.com/cart']],
  ['um navigate to /products please', ['open /products']],
  ['type me at x dot test in the email box', ['fill Email with me@x.test']],
  ['scroll down', ['scroll down']],
  ['scroll the page up a bit', ['scroll up 300']],
  ['scroll all the way to the bottom of the page', ['scroll bottom']],
  ['hit the enter key', ['press Enter']],
  ['scroll a bit', ['scroll down 300']],
  ['scroll down a little', ['scroll down 300']],
  ['scroll way down', ['scroll down 1600']],
  ['go down a bit', ['scroll down 300']],
  ['take me back up', ['scroll up']],
  ['jump to the bottom of the page', ['scroll bottom']],
  ['let me see more', ['scroll down']],
  ['scroll down to pricing', ['scroll to pricing']],
  ['put hunter2 into the password field', ['fill Password with hunter2']],
  ['fill in the email with a@b.c', ['fill Email with a@b.c']],
  ['hit the sine in button', ['click Sign in']],
  ['could you click on the add to cart button', ['click Add to cart']],
  ['then wait a couple of seconds', ['wait 2']],
  ['wait five seconds', ['wait 5']],
  ['wait for the welcome message to appear', ['wait for welcome message']],
  ['make sure I see welcome back', ['expect welcome back']],
  ['check that the url is /home', ['expect url /home']],
  ['that looks like a reusable flow, save it as login happy path', ['save login happy path']],
  ['add this to regression as checkout', ['save checkout']],
  ['scratch that', ['undo']],
  ['go to localhost three thousand slash login, type me at x dot test in the email box, then hit sign in and wait two seconds', ['open http://localhost:3000/login', 'fill Email with me@x.test', 'click Sign in', 'wait 2']],
  ['click Sign in', ['click Sign in']], // an exact command is left as it was
  ['add this item to the cart', []], // not a "save": the page's cart is for a click, which this phrase does not say
];

for (const [heard, commands] of EVAL) test(`understands: ${heard}`, () => assert.deepEqual(said(heard), commands));

test('spoken numbers, urls and values', () => {
  assert.equal(numberOf('three thousand'), 3000);
  assert.equal(numberOf('eight thousand eighty'), 8080);
  assert.equal(numberOf('five one seven three'), 5173);
  assert.equal(spokenUrl('localhost colon five one seven three slash app'), 'localhost:5173/app');
  assert.equal(spokenValue('abhijit at gmail dot com'), 'abhijit@gmail.com');
  assert.equal(spokenValue('see you at the lake'), 'see you at the lake');
});

test('what the page calls it beats what was heard, and a doubtful match is not taken', () => {
  assert.deepEqual(ground('sine in', page.clickables), { text: 'Sign in', how: 'close' });
  assert.deepEqual(ground('log in', page.clickables), { text: 'Sign in', how: 'exact' });
  assert.equal(ground('banana', page.clickables).how, 'unknown');
});

test('it says when it is unsure, and does not run pretending', () => {
  assert.equal(interpret('click the banana', page).confident, false);
  assert.equal(interpret('hit the sine in button', page).confident, true);
  assert.deepEqual(interpret('do a barrel roll', page), { commands: [], notes: ['I didn\'t get "do a barrel roll"'], confident: false, learned: false });
  assert.deepEqual(interpret('wait for the page to load', page).commands, []); // Playwright waits by itself; it says so
});

test('a correction is learned, a password never is, and accuracy is counted', () => {
  const root = mkdtempSync(join(tmpdir(), 'flows-learn-'));
  try {
    const project = tempProject(root);
    const proposed = said('smash the big green thing');
    assert.deepEqual(proposed, []);
    learn(project, 'smash the big green thing', proposed, ['click Add to cart']);
    assert.deepEqual(interpret('smash the big green thing', page, loadLessons(project)).commands, ['click Add to cart']);
    // a worded-differently repeat, close enough, is understood too
    assert.deepEqual(interpret('then smash the big green thing', page, loadLessons(project)).commands, ['click Add to cart']);
    learn(project, 'put in my secret', [], ['fill Password with hunter2']);
    assert.equal(loadLessons(project).length, 1);
    record(project, 'accepted');
    record(project, 'edited');
    record(project, 'skipped');
    assert.deepEqual(accuracy(project), { asked: 2, accepted: 1 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a name on the page with a comma in it is not split into two clauses', () => {
  const page = { fields: [], clickables: ['Alone, then ask for a review', 'Back'] };
  assert.deepEqual(interpret('click Alone, then ask for a review', page).commands, ['click Alone, then ask for a review']);
  assert.deepEqual(interpret('click alone, then ask for a review, then click back', page).commands, ['click Alone, then ask for a review', 'click Back']);
});
