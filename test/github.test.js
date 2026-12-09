'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { parseRepoUrl, triggerWorkflowDispatch, listBranches } = require('../src/github');

test('parseRepoUrl handles https URLs', () => {
  assert.deepStrictEqual(parseRepoUrl('https://github.com/owner/repo'), {
    owner: 'owner',
    repo: 'repo',
  });
});

test('parseRepoUrl strips a trailing .git and slash', () => {
  assert.deepStrictEqual(parseRepoUrl('https://github.com/owner/repo.git/'), {
    owner: 'owner',
    repo: 'repo',
  });
});

test('parseRepoUrl handles ssh remotes', () => {
  assert.deepStrictEqual(parseRepoUrl('git@github.com:owner/repo.git'), {
    owner: 'owner',
    repo: 'repo',
  });
});

test('parseRepoUrl handles owner/repo shorthand', () => {
  assert.deepStrictEqual(parseRepoUrl('owner/repo'), { owner: 'owner', repo: 'repo' });
});

test('parseRepoUrl throws when missing', () => {
  assert.throws(() => parseRepoUrl(''), /Missing target repository URL/);
});

test('triggerWorkflowDispatch throws without a token', async () => {
  await assert.rejects(
    () =>
      triggerWorkflowDispatch({
        token: '',
        owner: 'o',
        repo: 'r',
        workflowFile: 'ci.yml',
        ref: 'main',
      }),
    /Missing GitHub token/
  );
});

test('triggerWorkflowDispatch POSTs to the dispatches endpoint with auth', async () => {
  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 204, statusText: 'No Content' };
  };

  try {
    await triggerWorkflowDispatch({
      token: 'secret-token',
      owner: 'octocat',
      repo: 'hello-world',
      workflowFile: 'ci.yml',
      ref: 'main',
    });
  } finally {
    global.fetch = originalFetch;
  }

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(
    calls[0].url,
    'https://api.github.com/repos/octocat/hello-world/actions/workflows/ci.yml/dispatches'
  );
  assert.strictEqual(calls[0].options.method, 'POST');
  assert.strictEqual(calls[0].options.headers.Authorization, 'Bearer secret-token');
  assert.deepStrictEqual(JSON.parse(calls[0].options.body), { ref: 'main' });
});

test('triggerWorkflowDispatch surfaces a non-2xx response', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: false,
    status: 404,
    statusText: 'Not Found',
    text: async () => 'workflow not found',
  });

  try {
    await assert.rejects(
      () =>
        triggerWorkflowDispatch({
          token: 't',
          owner: 'o',
          repo: 'r',
          workflowFile: 'ci.yml',
          ref: 'main',
        }),
      /GitHub workflow dispatch returned 404 Not Found: workflow not found/
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('listBranches filters the real list-branches response shape', async () => {
  const originalFetch = global.fetch;
  // The list endpoint returns only { name, commit: { sha, url } } per branch.
  global.fetch = async () => ({
    ok: true,
    json: async () => [
      { name: 'feature/login', commit: { sha: 'a1', url: 'u1' }, protected: false },
      { name: 'feature/logout', commit: { sha: 'b2', url: 'u2' }, protected: false },
      { name: 'main', commit: { sha: 'c3', url: 'u3' }, protected: true },
    ],
  });

  try {
    const branches = await listBranches({ token: 't', owner: 'o', repo: 'r', filter: 'LOG' });
    assert.deepStrictEqual(branches, ['feature/login', 'feature/logout']);
  } finally {
    global.fetch = originalFetch;
  }
});

test('getLatestRelease returns the tag, and null when the repo has no releases', async () => {
  const { getLatestRelease } = require('../src/github');
  const original = global.fetch;
  try {
    global.fetch = async (url) => {
      assert.strictEqual(url, 'https://api.github.com/repos/o/r/releases/latest');
      return { ok: true, status: 200, json: async () => ({ tag_name: 'release-2026.11.21-133332', name: 'n', html_url: 'u', published_at: 't', body: 'x' }) };
    };
    assert.deepStrictEqual(await getLatestRelease({ token: 't', owner: 'o', repo: 'r' }), {
      tag_name: 'release-2026.11.21-133332', name: 'n', html_url: 'u', published_at: 't',
    });
    global.fetch = async () => ({ ok: false, status: 404 });
    assert.strictEqual(await getLatestRelease({ token: 't', owner: 'o', repo: 'r' }), null);
  } finally {
    global.fetch = original;
  }
});

test('mergeFlagAges takes the latest commit across lines naming each flag, in C# and TS', () => {
  const { mergeFlagAges } = require('../src/github');
  const old = { oid: 'a', committedDate: '2026-01-01T00:00:00Z', url: 'u1' };
  const recent = { oid: 'b', committedDate: '2026-06-01T00:00:00Z', url: 'u2' };
  const flags = new Map();

  const cs = [
    '  public const string OrgPlanPicker = "org_plan_picker";',
    '  public const string StaffAccountDeletion = "staff_account_deletion";',
    '  [OrgPlanPicker] = FlagDefault.OnInTest,',
  ].join('\n');
  mergeFlagAges(flags, cs, [
    { startingLine: 1, endingLine: 2, commit: old },
    { startingLine: 3, endingLine: 3, commit: recent },
  ]);

  const ts = [
    "  OrgPlanPicker: 'org_plan_picker',",
    "export const FEATURE_FLAGS_HEADER = 'X-Feature-Flags'",
  ].join('\n');
  mergeFlagAges(flags, ts, [{ startingLine: 1, endingLine: 2, commit: old }]);

  assert.deepStrictEqual([...flags.keys()].sort(), ['org_plan_picker', 'staff_account_deletion']);
  assert.strictEqual(flags.get('org_plan_picker').commit.oid, 'b');
  assert.strictEqual(flags.get('staff_account_deletion').commit.oid, 'a');
});
