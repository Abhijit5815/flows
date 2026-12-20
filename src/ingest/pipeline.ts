import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { FrameworkAdapter } from '../adapters/adapter.ts';
import { ADAPTERS, adapterFor } from '../adapters/registry.ts';
import type { Project, Repo } from '../config/project.ts';
import { GraphBuilder } from '../graph/builder.ts';
import type { Graph } from '../graph/schema.ts';
import { repoFile, saveGraph } from '../graph/store.ts';
import { sha256 } from '../shared/hash.ts';
import { writeJsonAtomic } from '../shared/json-file.ts';
import { cachedFacts } from './cache.ts';
import { stackOf, type Stack } from './detect.ts';
import { listFiles } from './files.ts';
import { FileFactsSchema, isSource, matchRules } from './match.ts';
import { Resolver } from './resolve.ts';

// PLAN.md Phase 2 coverage report: what was listed, parsed and recognised in one scan. Saved with the graph.
const PlaceSchema = z.object({ file: z.string(), line: z.int().min(1), reason: z.string() });
export const CoverageSchema = z.object({
  files: z.int().min(0), // every file in the repo folder
  sources: z.int().min(0), // source files the rules ran on; the rest were skipped
  parsed: z.array(z.string()), // source files parsed this time; the rest came from the cache
  parseErrors: z.array(z.object({ file: z.string(), errors: z.int().min(1) })),
  unrecognised: z.array(PlaceSchema),
  excluded: z.array(z.string()), // node ids left out by exclusion rules, with what only they led to
});

export type Coverage = z.infer<typeof CoverageSchema>;

export type ScanResult = { repo: Repo; stack: Stack; graph: Graph | undefined; coverage: Coverage; ms: number };

export type ScanOptions = { adapters?: readonly FrameworkAdapter[] };

// Lists, parses (cached per file) and extracts one repo's graph, then saves it with its coverage report.
// Reads files only; never runs them.
export async function scanRepo(project: Project, repo: Repo, options: ScanOptions = {}): Promise<ScanResult> {
  const started = performance.now();
  const adapters = options.adapters ?? ADAPTERS;
  const dir = resolve(project.root, repo.path);
  const stack = stackOf(project.root, repo, adapters);
  const files = listFiles(dir);
  const read = (path: string): string => readFileSync(join(dir, path), 'utf8');
  const sources = new Map(files.filter(isSource).map((path) => [path, read(path)]));
  const coverage: Coverage = { files: files.length, sources: sources.size, parsed: [], parseErrors: [], unrecognised: [], excluded: [] };
  if (stack.framework === undefined) return { repo, stack, graph: undefined, coverage, ms: performance.now() - started };
  const adapter = adapterFor(stack.framework, repo.role, adapters);
  const rules = adapter === undefined ? [] : adapter.rules;
  const version = sha256(JSON.stringify({ adapter: adapter?.id, rules }));
  const sourceFiles = [...sources].map(([path, source]) => ({ path, source }));
  const { facts, computed } = cachedFacts(repoFile(project, 'facts', repo), version, FileFactsSchema, sourceFiles, (file) => matchRules(rules, file));
  coverage.parsed = computed;
  coverage.parseErrors = [...facts].flatMap(([file, { parseErrors }]) => (parseErrors > 0 ? [{ file, errors: parseErrors }] : []));

  // The adapter sees only its own rules' matches, so files with nothing for it are never loaded into ts-morph.
  const own = new Set(rules.map((rule) => rule.id));
  const matched = new Map(
    [...facts].flatMap(([file, found]) => {
      const mine = found.facts.filter((fact) => own.has(fact.rule));
      return mine.length > 0 ? [[file, { ...found, facts: mine }] as const] : [];
    }),
  );
  const builder = new GraphBuilder();
  if (adapter !== undefined) coverage.unrecognised = adapter.extract({ files, facts: matched, read, resolver: new Resolver(dir, sources), graph: builder, guards: [] });
  const graph = builder.build(repo.role, repo.path, adapter?.id ?? 'none') as Graph;
  saveGraph(project, graph);

  writeJsonAtomic(repoFile(project, 'coverage', repo), coverage);
  return { repo, stack, graph, coverage, ms: performance.now() - started };
}
