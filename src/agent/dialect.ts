import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { Node, Project, SyntaxKind, type CallExpression, type SourceFile } from 'ts-morph';

// How a project already writes its Playwright tests, read from the project itself: where tests live and what they are
// called, where `test` comes from (a custom fixtures file, or @playwright/test), whether they open pages relative to a
// baseURL, and the page-object methods and helper functions that already do what a recorded step does. A new test is
// written the same way and calls those instead of repeating them, so it joins the suite instead of sitting beside it.
// shortcut: classes and functions are matched by what they fill and click; Playwright fixtures that hand out page
// objects (test.extend) are not followed, so a test gets `new LoginPage(page)` in its body rather than a fixture.

export type Op = { act: 'fill' | 'click' | 'goto'; field: boolean; text: string; param?: number; literal?: string; unknown?: boolean };
// also: other helpers it calls with the page (a sign-in that goes on to answer a check-in): reused, and said so.
export type Unit = { file: string; name: string; className?: string; ops: Op[]; params: string[]; also?: string[] };
export type Dialect = {
  configFile?: string;
  testDir: string | undefined; // absolute; undefined when the project has no Playwright config
  extension: string; // ".spec.ts"
  module: string; // where `test` comes from: "@playwright/test", or an absolute file path
  names: string[]; // of "test" and "expect", those the module exports
  describe: boolean; // tests sit in a test.describe
  relativeGoto: boolean; // page.goto('/login') rather than base + '/login'
  baseURL?: string; // the config's literal baseURL
  units: Unit[];
};

export const STANDARD: Dialect = { testDir: undefined, extension: '.spec.ts', module: '@playwright/test', names: ['test', 'expect'], describe: false, relativeGoto: false, units: [] };

const SKIP = /^(node_modules|dist|build|\..*)$/;
const CONFIG = /^playwright\.config\.(ts|js|mjs|cjs|mts)$/;
const TEST_FILE = /\.(spec|test)\.(ts|js|mts|mjs)$/;
const SUPPORT = /^(pages?|page-objects?|pom|support|helpers?|utils?|fixtures?|lib|steps|flows)$/i;

function walk(dir: string, keep: (name: string) => boolean, depth = 4): string[] {
  if (!existsSync(dir) || depth < 0) return [];
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.test(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path, keep, depth - 1);
    return keep(name) ? [path] : [];
  });
}

// The shallowest playwright.config, looking up to three folders down (apps/web/playwright.config.ts in a monorepo).
function findConfig(root: string): string | undefined {
  let level = [root];
  for (let depth = 0; depth < 4 && level.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      const own = names.find((name) => CONFIG.test(name));
      if (own !== undefined) return join(dir, own);
      for (const name of names) if (!SKIP.test(name) && !name.startsWith('.') && statSync(join(dir, name)).isDirectory()) next.push(join(dir, name));
    }
    level = next;
  }
  return undefined;
}

const text = (node: Node | undefined): string | undefined => (node !== undefined && (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) ? node.getLiteralText() : undefined);
// A plain pattern like /^Password/ or /log in/i names its words: read it as that text.
const nameOf = (node: Node | undefined): string | undefined => text(node) ?? (node !== undefined && Node.isRegularExpressionLiteral(node) ? /^\/\^?([\w '-]+?)\$?\/[a-z]*$/.exec(node.getText())?.[1] : undefined);
const norm = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();

// What a locator expression finds, by how the person would say it: a field, or a button/link/text to click.
function describeLocator(node: Node | undefined, known: ReadonlyMap<string, Node>): { field: boolean; text: string } | undefined {
  if (node === undefined) return undefined;
  if (Node.isPropertyAccessExpression(node) && node.getExpression().getKind() === SyntaxKind.ThisKeyword) return describeLocator(known.get(node.getName()), known);
  if (Node.isIdentifier(node)) return describeLocator(known.get(node.getText()), known);
  if (!Node.isCallExpression(node)) return undefined;
  const callee = node.getExpression();
  const name = Node.isPropertyAccessExpression(callee) ? callee.getName() : '';
  const [first, second] = node.getArguments();
  switch (name) {
    case 'getByLabel':
    case 'getByPlaceholder': {
      const value = nameOf(first);
      return value === undefined ? undefined : { field: true, text: value };
    }
    case 'getByText': {
      const value = nameOf(first);
      return value === undefined ? undefined : { field: false, text: value };
    }
    case 'getByRole': {
      const role = text(first);
      const option = second !== undefined && Node.isObjectLiteralExpression(second) ? second.getProperty('name') : undefined;
      const value = option !== undefined && Node.isPropertyAssignment(option) ? nameOf(option.getInitializer()) : undefined;
      return role === undefined || value === undefined ? undefined : { field: role === 'textbox' || role === 'combobox', text: value };
    }
    case 'locator': {
      const selector = text(first);
      const named = selector === undefined ? undefined : /^\[name=["']?([^"'\]]+)["']?\]$/.exec(selector)?.[1];
      return named === undefined ? undefined : { field: true, text: named };
    }
    default:
      return undefined;
  }
}

// What a function or method does in the page, in order: each fill and click, with what it finds.
// A string literal, or a module constant that is one (`PASSWORD`), with `as const` looked through.
function literalOf(node: Node | undefined, constants: ReadonlyMap<string, string>): string | undefined {
  if (node === undefined) return undefined;
  if (Node.isAsExpression(node) || Node.isParenthesizedExpression(node)) return literalOf(node.getExpression(), constants);
  return text(node) ?? (Node.isIdentifier(node) ? constants.get(node.getText()) : undefined);
}

function opsOf(body: Node, params: readonly string[], known: ReadonlyMap<string, Node>, constants: ReadonlyMap<string, string>): { ops: Op[]; also: string[] } {
  const local = new Map(known);
  for (const declaration of body.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const initializer = declaration.getInitializer();
    if (initializer !== undefined) local.set(declaration.getName(), initializer);
  }
  const ops: Op[] = [];
  const also: string[] = [];
  for (const call of body.getDescendantsOfKind(SyntaxKind.CallExpression) as CallExpression[]) {
    const callee = call.getExpression();
    if (Node.isIdentifier(callee) && callee.getText() !== 'expect' && /^(this\.)?page$/.test(call.getArguments()[0]?.getText() ?? '')) also.push(callee.getText());
    if (Node.isPropertyAccessExpression(callee) && callee.getName() === 'goto') {
      const path = literalOf(call.getArguments()[0], constants);
      if (path !== undefined) ops.push({ act: 'goto', field: false, text: path });
      continue;
    }
    if (!Node.isPropertyAccessExpression(callee) || !['fill', 'click'].includes(callee.getName())) continue;
    const act = callee.getName() as 'fill' | 'click';
    const found = describeLocator(callee.getExpression(), local);
    if (found === undefined) {
      ops.push({ act, field: act === 'fill', text: '', unknown: true });
      continue;
    }
    const value = call.getArguments()[0];
    const index = value !== undefined && Node.isIdentifier(value) ? params.indexOf(value.getText()) : -1;
    const literal = literalOf(value, constants);
    ops.push({ act, ...found, ...(act === 'fill' && index >= 0 ? { param: index } : {}), ...(act === 'fill' && index < 0 && literal !== undefined ? { literal } : {}) });
  }
  return { ops, also: [...new Set(also)] };
}

const isPage = (type: string | undefined) => type === 'Page';

function unitsOf(file: SourceFile): Unit[] {
  const path = file.getFilePath();
  const units: Unit[] = [];
  const constants = new Map(file.getVariableDeclarations().flatMap((declaration) => {
    const value = literalOf(declaration.getInitializer(), new Map());
    return value === undefined ? [] : [[declaration.getName(), value] as const];
  }));
  for (const cls of file.getClasses()) {
    const ctor = cls.getConstructors()[0];
    const ctorParams = ctor?.getParameters() ?? [];
    if (!cls.isExported() || cls.getName() === undefined || ctorParams.length !== 1 || !isPage(ctorParams[0]?.getTypeNode()?.getText())) continue;
    // `this.email = page.getByLabel('Email')` and `email = this.page.getByLabel('Email')`: the controls a method names.
    const known = new Map<string, Node>();
    for (const property of cls.getProperties()) {
      const initializer = property.getInitializer();
      if (initializer !== undefined) known.set(property.getName(), initializer);
    }
    for (const assignment of ctor?.getDescendantsOfKind(SyntaxKind.BinaryExpression) ?? []) {
      const left = assignment.getLeft();
      if (Node.isPropertyAccessExpression(left) && left.getExpression().getKind() === SyntaxKind.ThisKeyword) known.set(left.getName(), assignment.getRight());
    }
    for (const method of cls.getMethods()) {
      if (method.hasModifier('private') || method.hasModifier('protected') || method.hasModifier('static')) continue;
      const params = method.getParameters().map((param) => param.getName());
      const body = method.getBody();
      if (body === undefined) continue;
      const { ops, also } = opsOf(body, params, known, constants);
      if (ops.length > 0) units.push({ file: path, className: cls.getName(), name: method.getName(), ops, params, ...(also.length > 0 ? { also } : {}) });
    }
  }
  for (const fn of file.getFunctions()) {
    const first = fn.getParameters()[0];
    const body = fn.getBody();
    if (!fn.isExported() || fn.getName() === undefined || first === undefined || body === undefined || !isPage(first.getTypeNode()?.getText())) continue;
    const params = fn.getParameters().slice(1).map((param) => param.getName());
    const { ops, also } = opsOf(body, params, new Map(), constants);
    if (ops.length > 0) units.push({ file: path, name: fn.getName() as string, ops, params, ...(also.length > 0 ? { also } : {}) });
  }
  return units;
}

// The project's dialect, or the standard one when it has no Playwright config.
export function profileOf(root: string): Dialect {
  const configFile = findConfig(root);
  if (configFile === undefined) return STANDARD;
  const config = readFileSync(configFile, 'utf8');
  const configDir = dirname(configFile);
  const testDir = join(configDir, /testDir:\s*['"`]([^'"`]+)/.exec(config)?.[1] ?? '.');
  const baseURL = /baseURL:\s*['"`](https?:\/\/[^'"`]+)/.exec(config)?.[1];
  const hasBaseURL = /baseURL\s*:/.test(config);

  const testFiles = walk(testDir, (name) => TEST_FILE.test(name)).slice(0, 300);
  const nonTests = (dir: string) => walk(dir, (file) => /\.(ts|js)$/.test(file) && !TEST_FILE.test(file) && !CONFIG.test(file));
  const support = [...nonTests(testDir), ...[configDir, testDir].flatMap((dir) => readdirSync(dir).filter((name) => SUPPORT.test(name) && statSync(join(dir, name)).isDirectory()).flatMap((name) => nonTests(join(dir, name))))];
  const project = new Project({ skipAddingFilesFromTsConfig: true, compilerOptions: { allowJs: true } });
  const files = [...new Set([...testFiles, ...support])].slice(0, 400).flatMap((path) => {
    try {
      return [project.addSourceFileAtPath(path)];
    } catch {
      return [];
    }
  });
  const tests = files.filter((file) => TEST_FILE.test(file.getFilePath()));

  // Where `test` comes from, as most of the suite writes it.
  const modules = new Map<string, { count: number; names: Set<string> }>();
  for (const file of tests) {
    for (const declaration of file.getImportDeclarations()) {
      const names = declaration.getNamedImports().map((named) => named.getName());
      if (!names.includes('test')) continue;
      const specifier = declaration.getModuleSpecifierValue();
      const key = specifier.startsWith('.') ? join(dirname(file.getFilePath()), specifier) : specifier;
      const entry = modules.get(key) ?? { count: 0, names: new Set<string>() };
      entry.count++;
      for (const name of names) if (name === 'test' || name === 'expect') entry.names.add(name);
      modules.set(key, entry);
    }
  }
  const [module, used] = [...modules].sort((a, b) => b[1].count - a[1].count)[0] ?? ['@playwright/test', { names: new Set(['test', 'expect']) }];
  const extensions = new Map<string, number>();
  for (const path of testFiles) {
    const ext = /\.(spec|test)\.\w+$/.exec(path)?.[0] ?? '.spec.ts';
    extensions.set(ext, (extensions.get(ext) ?? 0) + 1);
  }
  const extension = [...extensions].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '.spec.ts';
  const describes = tests.filter((file) => file.getFullText().includes('test.describe(')).length;
  const relativeGoto = tests.some((file) => /\.goto\(\s*['"`]\//.test(file.getFullText())) || (hasBaseURL && tests.length === 0);
  return {
    configFile,
    testDir,
    extension,
    module,
    names: [...used.names],
    describe: tests.length > 0 && describes / tests.length > 0.5,
    relativeGoto: relativeGoto || hasBaseURL,
    ...(baseURL === undefined ? {} : { baseURL }),
    units: files.flatMap(unitsOf),
  };
}

export const importPath = (from: string, to: string): string => {
  const path = relative(dirname(from), to).replace(/\.(ts|js|mts|mjs)$/, '').split('\\').join('/');
  return path.startsWith('.') ? path : `./${path}`;
};
