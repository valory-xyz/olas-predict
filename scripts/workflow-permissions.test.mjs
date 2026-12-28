#!/usr/bin/env node
// Parses on the workflows' two-space indentation so no YAML parser dependency is needed.

/* eslint-disable no-undef -- standalone test module: uses JS built-in globals (works across legacy + flat eslint configs) */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const WORKFLOWS_DIR = new URL('../.github/workflows/', import.meta.url);

const JOB_KEY = /^ {2}([A-Za-z0-9_-]+):\s*(#.*)?$/;
const JOB_PERMISSIONS = /^ {4}permissions:/;
const TOP_LEVEL_KEY = /^[A-Za-z]/;
const JOB_INDENT = /^ {2}[^ #]/;

const scanJobs = (lines) => {
  const jobs = [];
  const missing = [];
  let inJobs = false;
  let job = null;
  let hasPermissions = false;

  const closeJob = () => {
    if (job && !hasPermissions) missing.push(job);
    job = null;
  };

  for (const line of lines) {
    if (TOP_LEVEL_KEY.test(line)) {
      closeJob();
      inJobs = line.startsWith('jobs:');
      continue;
    }
    if (!inJobs) continue;

    const jobMatch = line.match(JOB_KEY);
    if (jobMatch) {
      closeJob();
      job = jobMatch[1];
      jobs.push(job);
      hasPermissions = false;
    } else if (JOB_INDENT.test(line)) {
      throw new Error(`unrecognised job line: ${line}`);
    } else if (JOB_PERMISSIONS.test(line)) {
      hasPermissions = true;
    }
  }
  closeJob();
  return { jobs, missing };
};

const jobsMissingPermissions = (lines) => {
  const { jobs, missing } = scanJobs(lines);
  assert.ok(jobs.length > 0, 'no jobs parsed under jobs:');
  return missing;
};

test('scanJobs reports a job without permissions', () => {
  const lines = [
    'jobs:',
    '  locked:',
    '    permissions:',
    '      contents: read',
    '  open:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: echo',
  ];
  assert.deepEqual(scanJobs(lines), { jobs: ['locked', 'open'], missing: ['open'] });
});

test('a workflow-level permissions block does not replace job-level ones', () => {
  const lines = ['permissions: write-all', 'jobs:', '  open:', '    runs-on: ubuntu-latest'];
  assert.deepEqual(jobsMissingPermissions(lines), ['open']);
});

test('a workflow with no parseable jobs fails instead of passing', () => {
  const lines = ['jobs:', '    build:', '      runs-on: ubuntu-latest'];
  assert.throws(() => jobsMissingPermissions(lines), /no jobs parsed/);
});

test('scanJobs ignores permissions nested below the job level', () => {
  const lines = [
    'jobs:',
    '  open:',
    '    steps:',
    '      - uses: some/action',
    '        with:',
    '          permissions: write',
  ];
  assert.deepEqual(scanJobs(lines), { jobs: ['open'], missing: ['open'] });
});

test('scanJobs stops at the next top-level key after jobs', () => {
  const lines = ['jobs:', '  open:', '    runs-on: x', 'other:', '  later:', '    permissions: {}'];
  assert.deepEqual(scanJobs(lines), { jobs: ['open'], missing: ['open'] });
});

test('scanJobs rejects a job key it cannot parse', () => {
  for (const key of ['  "quoted":', '  flow: { runs-on: x }', '  anchored: &anchor']) {
    assert.throws(() => scanJobs(['jobs:', key, '    runs-on: x']), /unrecognised job line/);
  }
});

test('scanJobs skips comments at job indentation', () => {
  const lines = ['jobs:', '  # a note', '  locked:', '    permissions: {}'];
  assert.deepEqual(scanJobs(lines), { jobs: ['locked'], missing: [] });
});

const workflowFiles = readdirSync(WORKFLOWS_DIR).filter((name) => /\.ya?ml$/.test(name));

test('workflows directory holds at least one workflow', () => {
  assert.ok(workflowFiles.length > 0);
});

for (const name of workflowFiles) {
  test(`${name}: every job declares its token permissions`, () => {
    const lines = readFileSync(new URL(name, WORKFLOWS_DIR), 'utf8').split('\n');
    assert.deepEqual(jobsMissingPermissions(lines), []);
  });
}
