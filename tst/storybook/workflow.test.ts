/**
 * The CI workflow, read as data: the page previews are published from main
 * only, by one job that alone may write to Pages, with every action named
 * by its full commit; and that job can neither fail nor hang, because
 * Heroku waits for every check on a commit before it deploys the app.
 */
import fs from 'node:fs';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  'continue-on-error'?: boolean;
  'timeout-minutes'?: number;
}
interface Job {
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  'timeout-minutes'?: number;
  'continue-on-error'?: boolean;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  environment?: { name: string };
  outputs?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: unknown;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

const FILE = '.github/workflows/node.js.yml';
const read = (text = fs.readFileSync(FILE, 'utf8')) => parse(text) as Workflow;

const MAIN = "github.ref == 'refs/heads/main'";
/** The one folder that is built, checked, handed over and published. */
const FOLDER = 'storybook/storybook-static';
const BUILD = 'bash scripts/build-storybook.sh';
const LEAK_CHECK = `bash scripts/check-previews-public.sh ${FOLDER}`;

/** `on: push`, `on: [push]` or `on: { push: ... }`: the events named. */
function triggers(on: unknown): string[] {
  if (typeof on === 'string') {
    return [on];
  }
  return Array.isArray(on) ? on.map(String) : Object.keys(on ?? {});
}
const PAGES_ACTION =
  /^actions\/(upload-pages-artifact|configure-pages|deploy-pages)@/;

/** Everything that must hold; a list of what does not. */
function wrong(flow: Workflow): string[] {
  const problems: string[] = [];
  const say = (ok: boolean, what: string) => {
    if (!ok) {
      problems.push(what);
    }
  };
  say(
    JSON.stringify(flow.permissions) === '{"contents":"read"}',
    'the workflow token is not read-only by default',
  );
  // A pull request from a fork must never run with this repository's token
  // (pull_request_target), and nothing but a push or a pull request starts
  // a run at all.
  const events = triggers(flow.on);
  say(
    events.length > 0 &&
      events.every((e) => e === 'push' || e === 'pull_request'),
    `the workflow runs on more than a push or a pull request: ${events.join(', ')}`,
  );
  for (const [name, job] of Object.entries(flow.jobs)) {
    // A step that is asked about must be there: a mistyped id reads as
    // empty, never as an error.
    const ids = job.steps.map((s) => s.id);
    for (const [, id] of JSON.stringify(job).matchAll(/steps\.([\w-]+)\./g)) {
      say(
        ids.includes(id),
        `${name}: asks about a step "${id}" it does not have`,
      );
    }
    for (const [, from, output] of JSON.stringify(job).matchAll(
      /needs\.([\w-]+)\.outputs\.([\w-]+)/g,
    )) {
      say(
        flow.jobs[from]?.outputs?.[output] !== undefined,
        `${name}: asks ${from} for "${output}", which it does not give`,
      );
    }
    for (const step of job.steps) {
      if (step.uses !== undefined) {
        say(
          /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(step.uses),
          `${name}: ${step.uses} is not named by a full commit`,
        );
        if (PAGES_ACTION.test(step.uses)) {
          say(
            name === 'publish-previews' ||
              (name === 'previews' && step.if === MAIN),
            `${name}: ${step.uses} can run outside main`,
          );
        }
      }
    }
    if (name !== 'publish-previews') {
      say(
        job.permissions === undefined,
        `${name}: asks for permissions of its own`,
      );
    }
  }
  const publish = flow.jobs['publish-previews'];
  say(publish !== undefined, 'no publish-previews job');
  if (publish === undefined) {
    return problems;
  }
  say(publish.if === MAIN, 'publish-previews can run outside main');
  say(
    publish.environment?.name === 'github-pages',
    'publish-previews does not publish through the github-pages environment',
  );
  const step = (id: string) => publish.steps.find((s) => s.id === id);
  say(
    step('configure')?.if ===
      "steps.pages-on.outcome == 'success' && needs.previews.outputs.handed-over == 'success'",
    'publish-previews: Set up Pages runs without Pages on and a build handed over',
  );
  say(
    step('deploy')?.if === "steps.configure.outcome == 'success'",
    'publish-previews: Publish runs when the step before it did not work',
  );
  const waitsFor = [publish.needs ?? []].flat();
  say(
    waitsFor.includes('previews'),
    'publish-previews does not wait for the build',
  );
  // The unit tests hold checks the build does not (every staff page has a
  // story, the leak checks catch what they should), so a red one stops the
  // publish too.
  const tests = flow.jobs.build;
  const unit = tests?.steps.find((s) => s.with?.cmd === 'test');
  say(
    waitsFor.includes('build') &&
      unit !== undefined &&
      unit.if === undefined &&
      unit['continue-on-error'] === undefined &&
      tests.if === undefined &&
      tests['continue-on-error'] === undefined,
    'publish-previews does not wait for the unit tests',
  );
  say(
    JSON.stringify(publish.permissions) ===
      '{"contents":"read","pages":"write","id-token":"write"}',
    'publish-previews has other permissions than it needs',
  );
  say(
    publish.concurrency?.group === 'pages' &&
      publish.concurrency['cancel-in-progress'] === false,
    'publish-previews: two publishes could run at once',
  );
  const limits = publish.steps.map((s) => s['timeout-minutes'] ?? Infinity);
  const total = limits.reduce((sum, n) => sum + n, 0);
  say(
    typeof publish['timeout-minutes'] === 'number' &&
      publish['timeout-minutes'] <= 30 &&
      total < publish['timeout-minutes'],
    'publish-previews: the steps can run longer than the job may',
  );
  for (const step of publish.steps) {
    const shown = step.name ?? step.uses ?? '?';
    say(
      step['continue-on-error'] === true,
      `publish-previews: "${shown}" can fail the job`,
    );
    say(
      (step['timeout-minutes'] ?? Infinity) <= 12,
      `publish-previews: "${shown}" has no time limit`,
    );
  }
  const last = publish.steps[publish.steps.length - 1];
  say(
    last?.if === 'always()' && /::warning title=/.test(last.run ?? ''),
    'publish-previews: the last step does not warn about a failed publish',
  );
  for (const id of ['pages-on', 'configure', 'deploy']) {
    say(
      (last?.run ?? '').includes('$') &&
        JSON.stringify(last).includes(`steps.${id}.outcome`),
      `publish-previews: the warning does not look at the ${id} step`,
    );
  }
  const handOver = flow.jobs.previews?.steps.find((s) =>
    (s.uses ?? '').startsWith('actions/upload-pages-artifact@'),
  );
  say(handOver !== undefined, 'previews: the build is not handed over');
  say(
    handOver?.['continue-on-error'] === true &&
      (handOver['timeout-minutes'] ?? Infinity) <= 10,
    'previews: handing the build over can fail or hang the job',
  );
  const check = flow.jobs.previews?.steps.findIndex((s) =>
    (s.run ?? '').includes('scripts/check-previews-public.sh'),
  );
  const give = flow.jobs.previews?.steps.findIndex((s) => s === handOver);
  say(
    check !== undefined && check >= 0 && give !== undefined && check < give,
    'previews: the build is handed over before it is checked for real data',
  );
  say(
    handOver?.with?.path === FOLDER,
    'previews: the folder handed over is not the folder that was checked',
  );
  say(
    flow.jobs.previews?.outputs?.['handed-over'] ===
      '${{ steps.hand-over.outcome }}',
    'previews: does not tell the publish job whether the build was handed over',
  );
  const limit = flow.jobs.previews?.['timeout-minutes'];
  say(
    typeof limit === 'number' && limit <= 30,
    'previews: the job has no time limit',
  );
  say(
    flow.jobs.previews?.['continue-on-error'] !== true,
    'previews: the job cannot fail',
  );
  // The three steps that decide whether the folder may be published: each
  // exactly as written, always run, and able to fail the job.
  const steps = flow.jobs.previews?.steps ?? [];
  const deciding: [string, Step | undefined, (run: string) => boolean][] = [
    [
      'build',
      steps.find((s) => (s.run ?? '').includes('build-storybook.sh')),
      (run) => run === BUILD,
    ],
    [
      'story count',
      steps.find((s) => s.name === 'Every story has its page'),
      (run) =>
        run.includes(`const out = "${FOLDER}/";`) &&
        run.includes(
          'process.exit(stories.length > 0 && without.length === 0 ? 0 : 1);',
        ) &&
        !/(\|\|\s*(true|:|exit 0|echo)\b|\bset \+e\b|;\s*true\b)/.test(run),
    ],
    [
      'check for real data',
      steps.find((s) => (s.run ?? '').includes('check-previews-public.sh')),
      (run) => run === LEAK_CHECK,
    ],
  ];
  for (const [what, found, asWritten] of deciding) {
    say(
      found !== undefined &&
        found.if === undefined &&
        found['continue-on-error'] === undefined &&
        asWritten((found.run ?? '').trim()),
      `previews: the ${what} step cannot stop the publish`,
    );
  }
  const checkStep = flow.jobs.previews?.steps[check ?? -1];
  say(
    checkStep !== undefined &&
      checkStep.if === undefined &&
      checkStep['continue-on-error'] !== true,
    'previews: the check for real data cannot stop the publish',
  );
  return problems;
}

describe('CI: publishing the page previews', () => {
  it('the workflow as it is holds every rule', () => {
    expect(wrong(read())).toEqual([]);
  });

  /** One change to the file's text, and the rule that must catch it. */
  const text = fs.readFileSync(FILE, 'utf8');
  const BREAKS: [string, (t: string) => string, string][] = [
    [
      'the publish job without its main-only condition',
      (t) =>
        t.replace(
          /( {2}publish-previews:\n) {4}if: github\.ref == 'refs\/heads\/main'\n/,
          '$1',
        ),
      'publish-previews can run outside main',
    ],
    [
      'the hand-over without its main-only condition',
      (t) =>
        t.replace(
          /( {6}id: hand-over\n) {6}if: github\.ref == 'refs\/heads\/main'\n/,
          '$1',
        ),
      'can run outside main',
    ],
    [
      'a pages action named by a tag',
      (t) =>
        t.replace(
          /actions\/deploy-pages@[0-9a-f]{40}/,
          'actions/deploy-pages@v5',
        ),
      'actions/deploy-pages@v5 is not named by a full commit',
    ],
    [
      'any other action named by a tag',
      (t) => t.replace(/actions\/checkout@[0-9a-f]{40}/, 'actions/checkout@v3'),
      'actions/checkout@v3 is not named by a full commit',
    ],
    [
      'a short commit',
      (t) =>
        t.replace(
          /actions\/configure-pages@([0-9a-f]{7})[0-9a-f]{33}/,
          'actions/configure-pages@$1',
        ),
      'is not named by a full commit',
    ],
    [
      'a publish step that can fail the job',
      (t) =>
        t.replace(
          /( {6}id: deploy\n[^\n]*\n) {6}continue-on-error: true\n/,
          '$1',
        ),
      '"Publish" can fail the job',
    ],
    [
      'a publish step with no time limit',
      (t) =>
        t.replace(
          /( {6}id: configure\n(?:[^\n]*\n){2}) {6}timeout-minutes: 5\n/,
          '$1',
        ),
      '"Set up Pages" has no time limit',
    ],
    [
      'a hand-over that can fail the job',
      (t) =>
        t.replace(
          /( {6}id: hand-over\n[^\n]*\n) {6}continue-on-error: true\n/,
          '$1',
        ),
      'handing the build over can fail or hang the job',
    ],
    [
      'no warning at the end',
      (t) => t.replace('::warning title=', '::notice title='),
      'the last step does not warn about a failed publish',
    ],
    [
      'a writable token for every job',
      (t) => t.replace('permissions:\n  contents: read\n', ''),
      'the workflow token is not read-only by default',
    ],
    [
      'the check for real data switched off',
      (t) =>
        t.replace(
          '      run: bash scripts/check-previews-public.sh',
          '      continue-on-error: true\n      run: bash scripts/check-previews-public.sh',
        ),
      'the check for real data cannot stop the publish',
    ],
    [
      'the environment renamed',
      (t) => t.replace('      name: github-pages\n', '      name: pages\n'),
      'does not publish through the github-pages environment',
    ],
    [
      'another folder handed over than the one checked',
      (t) =>
        t.replace(
          '        path: storybook/storybook-static\n',
          '        path: storybook/storybook-static.building\n',
        ),
      'the folder handed over is not the folder that was checked',
    ],
    [
      'another folder checked than the one handed over',
      (t) =>
        t.replace(
          'check-previews-public.sh storybook/storybook-static\n',
          'check-previews-public.sh storybook\n',
        ),
      'the check for real data step cannot stop the publish',
    ],
    [
      'runs for pull requests with the repository token',
      (t) => t.replace('on: push\n', 'on: [push, pull_request_target]\n'),
      'runs on more than a push or a pull request: push, pull_request_target',
    ],
    [
      'runs on a timer too',
      (t) =>
        t.replace(
          'on: push\n',
          'on:\n  push:\n  schedule:\n    - cron: "0 0 * * *"\n',
        ),
      'runs on more than a push or a pull request: push, schedule',
    ],
    [
      'a build that cannot fail (|| true)',
      (t) =>
        t.replace(
          '      run: bash scripts/build-storybook.sh\n',
          '      run: bash scripts/build-storybook.sh || true\n',
        ),
      'the build step cannot stop the publish',
    ],
    [
      'a build that cannot fail (continue-on-error)',
      (t) =>
        t.replace(
          '      run: bash scripts/build-storybook.sh\n',
          '      continue-on-error: true\n      run: bash scripts/build-storybook.sh\n',
        ),
      'the build step cannot stop the publish',
    ],
    [
      'a story count that cannot fail (|| true)',
      (t) =>
        t.replace(
          "        '\n    - name: Nothing in",
          "        ' || true\n    - name: Nothing in",
        ),
      'the story count step cannot stop the publish',
    ],
    [
      'a story count that cannot fail (continue-on-error)',
      (t) =>
        t.replace(
          '    - name: Every story has its page\n',
          '    - name: Every story has its page\n      continue-on-error: true\n',
        ),
      'the story count step cannot stop the publish',
    ],
    [
      'a check for real data that cannot fail (|| true)',
      (t) =>
        t.replace(
          'check-previews-public.sh storybook/storybook-static\n',
          'check-previews-public.sh storybook/storybook-static || true\n',
        ),
      'the check for real data step cannot stop the publish',
    ],
    [
      'a step asked about that is not there',
      (t) =>
        t.replace(
          "if: steps.configure.outcome == 'success'",
          "if: steps.configured.outcome == 'success'",
        ),
      'asks about a step "configured" it does not have',
    ],
    [
      'the warning asking about a step that is not there',
      (t) =>
        t.replace(
          'DEPLOY: ${{ steps.deploy.outcome }}',
          'DEPLOY: ${{ steps.publish.outcome }}',
        ),
      'asks about a step "publish" it does not have',
    ],
    [
      'the handed-over output removed',
      (t) =>
        t.replace(
          '    outputs:\n      handed-over: ${{ steps.hand-over.outcome }}\n',
          '',
        ),
      'asks previews for "handed-over", which it does not give',
    ],
    [
      'the handed-over output reading another step',
      (t) =>
        t.replace(
          'handed-over: ${{ steps.hand-over.outcome }}',
          'handed-over: ${{ steps.hand-over.conclusion }}',
        ),
      'does not tell the publish job whether the build was handed over',
    ],
    [
      'the previews job without its time limit',
      (t) =>
        t.replace(
          '  previews:\n    runs-on: ubuntu-latest\n    timeout-minutes: 20\n',
          '  previews:\n    runs-on: ubuntu-latest\n',
        ),
      'previews: the job has no time limit',
    ],
    [
      'Publish run whatever came before',
      (t) =>
        t.replace(
          "      if: steps.configure.outcome == 'success'\n",
          '      if: always()\n',
        ),
      'Publish runs when the step before it did not work',
    ],
    [
      'Set up Pages run whatever came before',
      (t) =>
        t.replace(
          "      if: steps.pages-on.outcome == 'success' && needs.previews.outputs.handed-over == 'success'\n",
          '      if: always()\n',
        ),
      'Set up Pages runs without Pages on and a build handed over',
    ],
    [
      'a publish that does not wait for the unit tests',
      (t) => t.replace('needs: [previews, build]', 'needs: previews'),
      'does not wait for the unit tests',
    ],
    [
      'a publish that does not wait for the build of the previews',
      (t) => t.replace('needs: [previews, build]', 'needs: [build]'),
      'does not wait for the build',
    ],
    [
      'unit tests that cannot fail',
      (t) =>
        t.replace(
          '    - name: Unit tests\n',
          '    - name: Unit tests\n      continue-on-error: true\n',
        ),
      'does not wait for the unit tests',
    ],
    [
      'more permissions for the publish job',
      (t) =>
        t.replace(
          '      pages: write\n',
          '      pages: write\n      actions: write\n',
        ),
      'publish-previews has other permissions than it needs',
    ],
  ];

  it.each(BREAKS)('is caught: %s', (_name, change, rule) => {
    const changed = change(text);
    expect(changed).not.toBe(text);
    expect(wrong(read(changed)).join('\n')).toContain(rule);
  });
});
