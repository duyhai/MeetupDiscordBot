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
  for (const [name, job] of Object.entries(flow.jobs)) {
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
    publish.needs === 'previews',
    'publish-previews does not wait for the build',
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
