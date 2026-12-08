#!/usr/bin/env node
// Copyright 2026 The ThunderID Authors
// SPDX-License-Identifier: Apache-2.0

/* eslint-disable @thunderid/copyright-header */

// Works out releases from labels. Used by .github/workflows/release.yml.
//
// `plan` (default): the next release from the current branch. For each SDK it lists the commits since its tag
// (`sdk/<dir>/v<version>`) that touched `packages/<dir>`, finds each commit's merged pull request, and takes the
// highest bump among their labels: `breaking change` is a major, `Type/New Feature` a minor, `Type/Bug` and
// `Type/Improvement` a patch, and `skip-changelog` alone releases nothing. A pull request with none of these counts
// as a patch, so an unlabelled change is never left out. Every SDK that depends on a released SDK, directly or
// transitively, gets at least a patch. The plan is ordered so each SDK follows the SDKs it depends on, the order
// they are built and published in. Pull requests from `release/*` branches are ignored.
//
// Branch rules: `main` takes any bump. `<major>.x` (for example `1.x`) takes patches and minors for every SDK.
// `<dir>/<major>.<minor>.x` (for example `react/1.33.x`) releases only that SDK, patches only: the SDKs in this
// repository have different minors, so a minor line belongs to one SDK. A bump the branch does not take fails the
// plan and names the pull requests, rather than being capped silently. Both kinds of branch are created by
// .github/workflows/create-maintenance-branch.yml.
// While `.github/prerelease.json` (`{"id": "next"}`) exists, every version is a prerelease (`2.0.0-next.0`, then
// `-next.1`). Without it, an SDK still on a prerelease is released as its stable version.
//
// `pending`: the versions in package.json that have no tag yet, in publish order. They exist only once a release
// pull request is merged (release-pr-check.yml stops any other pull request changing a version).
//
// `branch <line> [<dir>]`: the name of a maintenance branch and the commit it is cut from, for
// create-maintenance-branch.yml. A minor line (`1.33 react`) is cut from that SDK's newest 1.33 release tag. A major
// line (`1`) is cut from main while every SDK there is still on that major (0.x SDKs aside), and otherwise from the
// newest release tag of any SDK on that major.
//
// Usage: RELEASE_BRANCH=main node scripts/release-plan.js [plan|pending|branch]
// Needs the SDKs' tags in the clone and, for `plan`, `gh` authenticated. Prints JSON; in GitHub Actions it also
// writes the `plan` or `pending` step output and a table to the job summary.

import {execFileSync} from 'node:child_process';
import {appendFileSync, existsSync, readdirSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = join(root, 'packages');
const prereleaseFile = join(root, '.github', 'prerelease.json');

const BUMPS = ['none', 'patch', 'minor', 'major'];
const DEP_FIELDS = ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies'];
const RELEASE_BRANCH_PREFIX = 'release/';

export const BUMP_BY_LABEL = {
  'Type/Bug': 'patch',
  'Type/Improvement': 'patch',
  'Type/New Feature': 'minor',
  'breaking change': 'major',
};
const NO_RELEASE_LABEL = 'skip-changelog';

const TITLES = {
  'better-auth': 'ThunderID Better Auth SDK',
  browser: 'ThunderID Browser SDK',
  express: 'ThunderID Express SDK',
  javascript: 'ThunderID JavaScript SDK',
  nextjs: 'ThunderID Next.js SDK',
  node: 'ThunderID Node SDK',
  nuxt: 'ThunderID Nuxt SDK',
  react: 'ThunderID React SDK',
  'react-router': 'ThunderID React Router SDK',
  'tanstack-router': 'ThunderID TanStack Router SDK',
  vue: 'ThunderID Vue SDK',
};

class ReleaseError extends Error {}

const maxBump = (...bumps) => bumps.reduce((a, b) => (BUMPS.indexOf(b) > BUMPS.indexOf(a) ? b : a), 'none');

export function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+)\.(\d+))?$/.exec(version);
  if (!match) throw new ReleaseError(`"${version}" is not a version this tooling can release from.`);
  const [, major, minor, patch, preid, prerelease] = match;
  return {
    core: [Number(major), Number(minor), Number(patch)],
    pre: preid === undefined ? null : {id: preid, n: Number(prerelease)},
  };
}

export function bumpForLabels(labels) {
  const fromLabels = maxBump(...labels.map((label) => BUMP_BY_LABEL[label] ?? 'none'));
  if (fromLabels !== 'none') return fromLabels;
  return labels.includes(NO_RELEASE_LABEL) ? 'none' : 'patch';
}

export function branchPolicy(branch) {
  const minorLine = /^([a-z0-9-]+)\/(\d+)\.(\d+)\.x$/.exec(branch);
  if (minorLine) {
    const [, only, major, minor] = minorLine;
    return {highest: 'patch', line: [Number(major), Number(minor)], only};
  }
  if (/^\d+\.x$/.test(branch)) return {highest: 'minor', line: [], only: null};
  return {highest: 'major', line: [], only: null};
}

export const distTagSuffix = (branch) => branch.replaceAll('/', '-');

const coreString = (core) => core.join('.');

function bumpCore([major, minor, patch], bump) {
  if (bump === 'major') return [major + 1, 0, 0];
  if (bump === 'minor') return [major, minor + 1, 0];
  return [major, minor, patch + 1];
}

function coreAfterPrerelease([major, minor, patch], bump) {
  if (bump === 'major') return minor === 0 && patch === 0 ? [major, minor, patch] : [major + 1, 0, 0];
  if (bump === 'minor') return patch === 0 ? [major, minor, patch] : [major, minor + 1, 0];
  return [major, minor, patch];
}

export function nextVersion(current, bump, preid) {
  const {core, pre} = parseVersion(current);
  const target = pre ? coreAfterPrerelease(core, bump) : bumpCore(core, bump);
  if (!preid) return coreString(target);
  const continues = pre && pre.id === preid && coreString(target) === coreString(core);
  return `${coreString(target)}-${preid}.${continues ? pre.n + 1 : 0}`;
}

export function loadPackages() {
  const packages = new Map();
  for (const entry of readdirSync(packagesDir, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue;
    const manifest = join(packagesDir, entry.name, 'package.json');
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    if (!pkg.private) packages.set(entry.name, pkg);
  }

  const dirByName = new Map([...packages].map(([dir, pkg]) => [pkg.name, dir]));
  const graph = new Map();
  for (const [dir, pkg] of packages) {
    const deps = new Set();
    for (const field of DEP_FIELDS) {
      for (const name of Object.keys(pkg[field] ?? {})) {
        if (dirByName.has(name) && name !== pkg.name) deps.add(dirByName.get(name));
      }
    }
    graph.set(dir, {deps, name: pkg.name, title: TITLES[dir] ?? `ThunderID ${pkg.name}`, version: pkg.version});
  }
  return graph;
}

export function publishOrder(graph, dirs) {
  const wanted = new Set(dirs);
  const ordered = [];
  const visiting = new Set();
  const done = new Set();
  const visit = (dir, path) => {
    if (done.has(dir)) return;
    if (visiting.has(dir)) throw new ReleaseError(`Dependency cycle between SDKs: ${[...path, dir].join(' → ')}`);
    visiting.add(dir);
    for (const dep of [...graph.get(dir).deps].sort()) visit(dep, [...path, dir]);
    visiting.delete(dir);
    done.add(dir);
    if (wanted.has(dir)) ordered.push(dir);
  };
  for (const dir of [...wanted].sort()) visit(dir, []);
  return ordered;
}

const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();

export const tagOf = (dir, version) => `sdk/${dir}/v${version}`;

function tagExists(tag) {
  return git('tag', '--list', tag) === tag;
}

function baselineTag(dir, version) {
  const exact = tagOf(dir, version);
  if (tagExists(exact)) return exact;
  return git('tag', '--list', `sdk/${dir}/v*`, '--merged', 'HEAD', '--sort=-v:refname').split('\n').find(Boolean);
}

function commitsTouching(dir, since) {
  const range = since ? `${since}..HEAD` : 'HEAD';
  return git('log', '--format=%H', range, '--', `packages/${dir}`).split('\n').filter(Boolean);
}

function graphql(query) {
  const out = execFileSync('gh', ['api', 'graphql', '-f', `query=${query}`], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out).data;
}

function pullRequestsFor(shas, repo, branch) {
  const [owner, name] = repo.split('/');
  const byCommit = new Map();
  for (let i = 0; i < shas.length; i += 50) {
    const batch = shas.slice(i, i + 50);
    const fields = batch
      .map(
        (sha, j) =>
          `c${j}: object(oid: "${sha}") { ... on Commit { associatedPullRequests(first: 10) { nodes {` +
          ' number title url merged baseRefName headRefName author { login } labels(first: 50) { nodes { name } } } } } }',
      )
      .join('\n');
    const data = graphql(`{ repository(owner: "${owner}", name: "${name}") { ${fields} } }`).repository;
    batch.forEach((sha, j) => {
      const nodes = data[`c${j}`]?.associatedPullRequests.nodes ?? [];
      const merged = nodes.filter((pr) => pr.merged);
      byCommit.set(sha, merged.find((pr) => pr.baseRefName === branch) ?? merged[0] ?? null);
    });
  }
  return byCommit;
}

function readPrerelease() {
  if (!existsSync(prereleaseFile)) return null;
  const {id} = JSON.parse(readFileSync(prereleaseFile, 'utf8'));
  if (!/^[a-z][a-z0-9-]*$/.test(id ?? '')) {
    throw new ReleaseError(`.github/prerelease.json must set "id" to a lowercase word such as "next".`);
  }
  return id;
}

function checkLine(dir, version, policy, branch) {
  const {core} = parseVersion(version);
  if (policy.line.some((part, i) => core[i] !== part)) {
    throw new ReleaseError(`${dir} would move to ${version}, which is outside the ${branch} line.`);
  }
}

export function planRelease({branch, repo}) {
  const graph = loadPackages();
  const preid = readPrerelease();
  const policy = branchPolicy(branch);
  if (policy.only && !graph.has(policy.only)) {
    throw new ReleaseError(`${branch} names the SDK "${policy.only}", which is not in packages/.`);
  }
  const inScope = (dir) => !policy.only || dir === policy.only;
  const problems = [];

  const changes = new Map();
  const shasByDir = new Map();
  for (const [dir, {version}] of graph) {
    shasByDir.set(dir, inScope(dir) ? commitsTouching(dir, baselineTag(dir, version)) : []);
  }
  const allShas = [...new Set([...shasByDir.values()].flat())];
  const prBySha = allShas.length > 0 ? pullRequestsFor(allShas, repo, branch) : new Map();

  for (const [dir, shas] of shasByDir) {
    const pulls = new Map();
    for (const sha of shas) {
      const pr = prBySha.get(sha);
      if (pr && !pr.headRefName.startsWith(RELEASE_BRANCH_PREFIX)) pulls.set(pr.number, pr);
    }
    const prs = [...pulls.values()]
      .map((pr) => ({
        author: pr.author?.login ?? null,
        bump: bumpForLabels(pr.labels.nodes.map((label) => label.name)),
        number: pr.number,
        title: pr.title,
        url: pr.url,
      }))
      .sort((a, b) => a.number - b.number);
    const bump = maxBump(...prs.map((pr) => pr.bump));
    if (BUMPS.indexOf(bump) > BUMPS.indexOf(policy.highest)) {
      const offending = prs.filter((pr) => BUMPS.indexOf(pr.bump) > BUMPS.indexOf(policy.highest));
      problems.push(
        `${graph.get(dir).name} has a ${bump} change, but ${branch} only takes up to ${policy.highest}: ` +
          offending.map((pr) => `#${pr.number}`).join(', '),
      );
    }
    changes.set(dir, {bump, prs});
  }
  if (problems.length > 0) throw new ReleaseError(problems.join('\n'));

  const dependents = new Map([...graph.keys()].map((dir) => [dir, new Set()]));
  for (const [dir, {deps}] of graph) for (const dep of deps) dependents.get(dep).add(dir);

  const released = new Map();
  for (const [dir, {bump}] of changes) {
    const graduates = !preid && parseVersion(graph.get(dir).version).pre !== null;
    if (bump !== 'none' || graduates) released.set(dir, new Set());
  }
  const queue = [...released.keys()];
  while (queue.length > 0) {
    const dir = queue.shift();
    for (const dependent of dependents.get(dir)) {
      if (!inScope(dependent)) continue;
      if (!released.has(dependent)) {
        released.set(dependent, new Set());
        queue.push(dependent);
      }
      released.get(dependent).add(dir);
    }
  }

  return publishOrder(graph, [...released.keys()]).map((dir) => {
    const {name, title, version} = graph.get(dir);
    const {bump: ownBump, prs} = changes.get(dir);
    const via = [...released.get(dir)].map((dep) => graph.get(dep).name).sort();
    const bump = maxBump(ownBump, 'patch');
    const next = nextVersion(version, bump, preid);
    checkLine(name, next, policy, branch);
    const reason =
      ownBump !== 'none'
        ? `${prs.filter((pr) => pr.bump !== 'none').length} pull request(s)`
        : via.length > 0
          ? `depends on ${via.join(', ')}`
          : 'leaves prerelease';
    return {
      bump,
      currentVersion: version,
      dir,
      name,
      prs: prs.filter((pr) => pr.bump !== 'none'),
      reason,
      selected: ownBump !== 'none',
      title,
      version: next,
      via,
    };
  });
}

export function pendingPublish(branch) {
  const graph = loadPackages();
  const {only} = branchPolicy(branch);
  const pending = [...graph]
    .filter(([dir, {version}]) => (!only || dir === only) && !tagExists(tagOf(dir, version)))
    .map(([dir]) => dir);
  return publishOrder(graph, pending).map((dir) => {
    const {name, title, version} = graph.get(dir);
    return {dir, name, prerelease: parseVersion(version).pre !== null, tag: tagOf(dir, version), title, version};
  });
}

export function maintenanceBranch(line, sdk, mainRef = 'origin/main') {
  const graph = loadPackages();
  const stableTags = (prefix) =>
    git('tag', '--list', `${prefix}*`)
      .split('\n')
      .filter((tag) => tag && !tag.includes('-', tag.lastIndexOf('/v')));

  const minor = /^(\d+)\.(\d+)$/.exec(line);
  if (minor) {
    if (!sdk || !graph.has(sdk)) {
      throw new ReleaseError(
        `A minor line needs the SDK it belongs to. Known SDKs: ${[...graph.keys()].sort().join(', ')}.`,
      );
    }
    const tags = stableTags(`sdk/${sdk}/v${line}.`).sort(
      (a, b) => Number(b.split('.').pop()) - Number(a.split('.').pop()),
    );
    if (tags.length === 0) throw new ReleaseError(`${graph.get(sdk).name} has no ${line}.x release to branch from.`);
    return {base: git('rev-parse', `${tags[0]}^{commit}`), branch: `${sdk}/${line}.x`, from: tags[0]};
  }

  if (!/^\d+$/.test(line))
    throw new ReleaseError(`"${line}" is not a line. Use a major such as 1, or a minor such as 1.33.`);
  const major = Number(line);
  const mainVersions = [...graph.keys()].map((dir) =>
    parseVersion(JSON.parse(git('show', `${mainRef}:packages/${dir}/package.json`)).version),
  );
  if (mainVersions.every(({core, pre}) => core[0] === 0 || (core[0] === major && pre === null))) {
    return {base: git('rev-parse', `${mainRef}^{commit}`), branch: `${major}.x`, from: mainRef};
  }
  const tags = stableTags('sdk/').filter((tag) => tag.slice(tag.lastIndexOf('/v') + 2).startsWith(`${major}.`));
  if (tags.length === 0) throw new ReleaseError(`No SDK has a ${major}.x release to branch from.`);
  const newest = tags
    .map((tag) => ({tag, time: Number(git('log', '-1', '--format=%ct', tag))}))
    .sort((a, b) => b.time - a.time)[0];
  return {base: git('rev-parse', `${newest.tag}^{commit}`), branch: `${major}.x`, from: newest.tag};
}

export function changelogSection(dir, version) {
  const file = join(packagesDir, dir, 'CHANGELOG.md');
  if (!existsSync(file)) return '';
  const lines = readFileSync(file, 'utf8').split('\n');
  const start = lines.findIndex((line) => line.trim() === `## ${version}`);
  if (start === -1) return '';
  const end = lines.findIndex((line, i) => i > start && /^## /.test(line));
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join('\n')
    .trim();
}

function writeOutputs(key, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${JSON.stringify(value)}\n`);
}

function summarize(title, rows, header) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const body =
    rows.length === 0
      ? ['Nothing to release.']
      : [
          header,
          `|${header
            .split('|')
            .slice(1, -1)
            .map(() => '---')
            .join('|')}|`,
          ...rows,
        ];
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [`## ${title}`, '', ...body, ''].join('\n'));
}

function main() {
  const [mode = 'plan'] = process.argv.slice(2);
  const branch = process.env.RELEASE_BRANCH ?? process.env.GITHUB_REF_NAME ?? git('branch', '--show-current');
  const repo = process.env.GITHUB_REPOSITORY ?? 'thunder-id/javascript-sdks';

  if (mode === 'pending') {
    const pending = pendingPublish(branch);
    console.log(JSON.stringify(pending, null, 2));
    writeOutputs('pending', pending);
    summarize(
      '📦 Versions to publish',
      pending.map((entry) => `| \`${entry.name}\` | ${entry.version} |`),
      '| SDK | Version |',
    );
    return;
  }

  if (mode === 'branch') {
    const [, line, sdk] = process.argv.slice(2);
    const result = maintenanceBranch(line ?? '', sdk || null, process.env.MAIN_REF ?? 'origin/main');
    console.log(JSON.stringify(result, null, 2));
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        Object.entries(result)
          .map(([key, value]) => `${key}=${value}\n`)
          .join(''),
      );
    }
    return;
  }

  if (mode !== 'plan') throw new ReleaseError(`Unknown mode "${mode}". Use "plan", "pending" or "branch".`);
  const plan = planRelease({branch, repo});
  console.log(JSON.stringify(plan, null, 2));
  writeOutputs('plan', plan);
  summarize(
    `📋 Next release from ${branch}`,
    plan.map((entry) => `| \`${entry.name}\` | ${entry.currentVersion} | ${entry.version} | ${entry.reason} |`),
    '| SDK | Current | Next | Why |',
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error;
    console.error(`❌ ${error.message}`);
    process.exit(1);
  }
}
