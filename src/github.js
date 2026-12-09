'use strict';

const GITHUB_API_BASE = 'https://api.github.com';

/**
 * Parses a GitHub repository URL (or "owner/repo" shorthand) into its owner and
 * repo parts.
 *
 * Accepts forms such as:
 *   - https://github.com/owner/repo
 *   - https://github.com/owner/repo.git
 *   - git@github.com:owner/repo.git
 *   - owner/repo
 *
 * @param {string} repoUrl - The repository URL or shorthand.
 * @returns {{ owner: string, repo: string }}
 * @throws {Error} If the value cannot be parsed into owner/repo.
 */
function parseRepoUrl(repoUrl) {
  if (!repoUrl || typeof repoUrl !== 'string') {
    throw new Error('Missing target repository URL. Set the TARGET_REPO_URL setting.');
  }

  const trimmed = repoUrl.trim().replace(/\/+$/, '').replace(/\.git$/, '');

  // git@github.com:owner/repo
  const sshMatch = trimmed.match(/^git@[^:]+:([^/]+)\/(.+)$/);
  if (sshMatch) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }

  // https://github.com/owner/repo (any host)
  const urlMatch = trimmed.match(/^https?:\/\/[^/]+\/([^/]+)\/(.+)$/);
  if (urlMatch) {
    return { owner: urlMatch[1], repo: urlMatch[2] };
  }

  // owner/repo shorthand
  const shorthandMatch = trimmed.match(/^([^/]+)\/([^/]+)$/);
  if (shorthandMatch) {
    return { owner: shorthandMatch[1], repo: shorthandMatch[2] };
  }

  throw new Error(`Could not parse owner/repo from TARGET_REPO_URL: "${repoUrl}"`);
}

/**
 * Triggers a workflow_dispatch event on a GitHub Actions workflow in another
 * repository.
 *
 * @param {object} options
 * @param {string} options.token - GitHub token with permission to dispatch workflows.
 * @param {string} options.owner - Target repository owner.
 * @param {string} options.repo - Target repository name.
 * @param {string} options.workflowFile - Workflow file name (e.g. "ci.yml") or workflow id.
 * @param {string} options.ref - Git ref (branch or tag) to run the workflow on.
 * @param {object} [options.inputs] - Optional workflow_dispatch inputs.
 * @returns {Promise<void>} Resolves when GitHub accepts the dispatch (HTTP 204).
 * @throws {Error} If a required value is missing or GitHub returns a non-2xx response.
 */
async function triggerWorkflowDispatch({ token, owner, repo, workflowFile, ref, inputs }) {
  if (!token) {
    throw new Error('Missing GitHub token. Set the TARGET_GITHUB_TOKEN setting.');
  }
  if (!workflowFile) {
    throw new Error('Missing workflow file. Set the TARGET_WORKFLOW_FILE setting.');
  }
  if (!ref) {
    throw new Error('Missing workflow ref. Set the TARGET_WORKFLOW_REF setting.');
  }

  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(
    workflowFile
  )}/dispatches`;

  const body = { ref };
  if (inputs && typeof inputs === 'object') {
    body.inputs = inputs;
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'github-discord-bot',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  // A successful workflow dispatch returns 204 No Content.
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(
      `GitHub workflow dispatch returned ${response.status} ${response.statusText}: ${text}`
    );
  }
}

/**
 * Lists branches for a repository in GitHub's (alphabetical) order.
 *
 * @param {object} options
 * @param {string} options.token - GitHub token.
 * @param {string} options.owner - Repository owner.
 * @param {string} options.repo - Repository name.
 * @param {string} [options.filter] - Optional substring filter applied to branch names.
 * @returns {Promise<string[]>} Branch names, capped at 25 (Discord's autocomplete limit).
 */
async function listBranches({ token, owner, repo, filter = '' }) {
  if (!token) {
    throw new Error('Missing GitHub token. Set the TARGET_GITHUB_TOKEN setting.');
  }

  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/branches?per_page=100`;

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'github-discord-bot',
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub branches API returned ${response.status} ${response.statusText}: ${text}`);
  }

  const branches = await response.json();
  const lowerFilter = filter.toLowerCase();

  // The list endpoint returns only { name, commit: { sha, url } }, so there is
  // no commit date to sort by; keep GitHub's alphabetical order.
  return branches
    .filter(b => !lowerFilter || b.name.toLowerCase().includes(lowerFilter))
    .map(b => b.name)
    .slice(0, 25);
}

/**
 * Lists issues for a repository filtered by state and creation/close date.
 *
 * @param {object} options
 * @param {string} options.token - GitHub token.
 * @param {string} options.owner - Repository owner.
 * @param {string} options.repo - Repository name.
 * @param {'open'|'closed'} options.state - Issue state to filter by.
 * @param {number} options.days - Number of days to look back.
 * @returns {Promise<Array<{number: number, title: string, html_url: string, created_at: string, closed_at: string|null}>>}
 */
async function listIssues({ token, owner, repo, state, days }) {
  if (!token) {
    throw new Error('Missing GitHub token. Set the TARGET_GITHUB_TOKEN setting.');
  }

  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/issues?state=${state}&since=${since}&per_page=100&sort=created&direction=desc`;

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'github-discord-bot',
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub issues API returned ${response.status} ${response.statusText}: ${text}`);
  }

  const issues = await response.json();
  // Exclude pull requests (GitHub issues API returns PRs too)
  const filtered = issues.filter(i => !i.pull_request);

  if (state === 'closed') {
    // For closed issues, filter by closed_at within the window
    const sinceDate = new Date(since);
    return filtered.filter(i => i.closed_at && new Date(i.closed_at) >= sinceDate);
  }

  return filtered;
}

/**
 * Gets the latest published (non-draft, non-prerelease) release.
 *
 * @returns {Promise<{tag_name: string, name: string, html_url: string, published_at: string} | null>}
 *   null when the repo has no releases.
 */
async function getLatestRelease({ token, owner, repo }) {
  if (!token) {
    throw new Error('Missing GitHub token. Set the TARGET_GITHUB_TOKEN setting.');
  }

  const response = await fetch(`${GITHUB_API_BASE}/repos/${owner}/${repo}/releases/latest`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'github-discord-bot',
    },
  });

  if (response.status === 404) return null;
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub releases API returned ${response.status} ${response.statusText}: ${text}`);
  }

  const { tag_name, name, html_url, published_at } = await response.json();
  return { tag_name, name, html_url, published_at };
}

/**
 * Gets the commit SHA for a branch.
 *
 * @param {object} options
 * @param {string} options.token - GitHub token.
 * @param {string} options.owner - Repository owner.
 * @param {string} options.repo - Repository name.
 * @param {string} options.branch - Branch name.
 * @returns {Promise<string>} The commit SHA for the branch.
 */
async function getBranchCommitSha({ token, owner, repo, branch }) {
  if (!token) {
    throw new Error('Missing GitHub token. Set the TARGET_GITHUB_TOKEN setting.');
  }

  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`;

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'github-discord-bot',
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub branch API returned ${response.status} ${response.statusText}: ${text}`);
  }

  const data = await response.json();
  return data.commit.sha;
}

/**
 * Compares two commits and returns the commits between them.
 *
 * @param {object} options
 * @param {string} options.token - GitHub token.
 * @param {string} options.owner - Repository owner.
 * @param {string} options.repo - Repository name.
 * @param {string} options.base - Base commit SHA (the "deployed" version).
 * @param {string} options.head - Head commit SHA (usually main).
 * @returns {Promise<Array<{sha: string, message: string, html_url: string, author: {login: string}}>>}
 */
async function compareCommits({ token, owner, repo, base, head }) {
  if (!token) {
    throw new Error('Missing GitHub token. Set the TARGET_GITHUB_TOKEN setting.');
  }

  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
  console.log(`Comparing commits at: ${url}`);

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'github-discord-bot',
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    console.log(`Compare response status: ${response.status}, body: ${text}`);
    throw new Error(`GitHub compare API returned ${response.status} ${response.statusText}: ${text}`);
  }

  const data = await response.json();

  return (data.commits || []).map(commit => ({
    sha: commit.sha.substring(0, 7),
    message: commit.commit.message.split('\n')[0],
    html_url: commit.html_url,
    author: { login: commit.author?.login || commit.commit.author.name },
  }));
}

/**
 * Lists filenames added between two commits.
 *
 * shortcut: GitHub's compare API returns at most 300 files, so huge diffs may miss some; paginate if that matters.
 *
 * @param {object} options
 * @param {string} options.token - GitHub token.
 * @param {string} options.owner - Repository owner.
 * @param {string} options.repo - Repository name.
 * @param {string} options.base - Base commit SHA or ref.
 * @param {string} options.head - Head commit SHA or ref.
 * @returns {Promise<string[]>}
 */
async function getAddedFiles({ token, owner, repo, base, head }) {
  if (!token) {
    throw new Error('Missing GitHub token. Set the TARGET_GITHUB_TOKEN setting.');
  }

  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'github-discord-bot',
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub compare API returned ${response.status} ${response.statusText}: ${text}`);
  }

  const data = await response.json();
  return (data.files || []).filter(f => f.status === 'added').map(f => f.filename);
}

/**
 * Fetches the last n commits from a repository on a specific branch.
 *
 * @param {object} options
 * @param {string} options.token - GitHub token.
 * @param {string} options.owner - Repository owner.
 * @param {string} options.repo - Repository name.
 * @param {string} options.branch - Branch name (default: main).
 * @param {number} options.count - Number of commits to fetch (default: 10, max: 30).
 * @returns {Promise<Array<{sha: string, message: string, html_url: string, author: {login: string}}>>}
 */
async function getRecentCommits({ token, owner, repo, branch = 'main', count = 10 }) {
  if (!token) {
    throw new Error('Missing GitHub token. Set the TARGET_GITHUB_TOKEN setting.');
  }

  const safeCount = Math.min(Math.max(1, count), 30);
  const url = `${GITHUB_API_BASE}/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(
    branch
  )}&per_page=${safeCount}`;

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'github-discord-bot',
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub commits API returned ${response.status} ${response.statusText}: ${text}`);
  }

  const commits = await response.json();

  return commits.map(commit => ({
    sha: commit.sha.substring(0, 7),
    message: commit.commit.message.split('\n')[0],
    html_url: commit.html_url,
    author: { login: commit.author?.login || commit.commit.author.name },
  }));
}

const FLAG_FILE_NAMES = ['featureflags.cs', 'featureflags.ts'];

const BLAME_QUERY = `query($owner: String!, $repo: String!, $path: String!, $expr: String!) {
  repository(owner: $owner, name: $repo) {
    defaultBranchRef { target { ... on Commit { blame(path: $path) { ranges {
      startingLine endingLine commit { oid committedDate url }
    } } } } }
    object(expression: $expr) { ... on Blob { text } }
  }
}`;

// Matches `public const string Name = "name"` (C#) and `Name: 'name'` (TS object entry).
const FLAG_DECLARATION = /^\s*(?:public\s+const\s+string\s+)?([A-Z]\w*)\s*[=:]\s*["']([a-z0-9_]+)["']/gm;

/**
 * Adds each flag declared in `text` to `flags` (keyed by snake_case name), with the latest
 * commit that touched any line naming it (declaration, defaults entry, ...).
 *
 * @param {Map<string, {name: string, commit: {oid: string, committedDate: string, url: string}}>} flags
 * @param {string} text - File contents.
 * @param {Array<{startingLine: number, endingLine: number, commit: object}>} ranges - GraphQL blame ranges.
 */
function mergeFlagAges(flags, text, ranges) {
  const lines = text.split('\n');
  for (const [, identifier, name] of text.matchAll(FLAG_DECLARATION)) {
    const pattern = new RegExp(`\\b${identifier}\\b`);
    for (let i = 0; i < lines.length; i++) {
      if (!pattern.test(lines[i])) continue;
      const commit = ranges.find(r => i + 1 >= r.startingLine && i + 1 <= r.endingLine)?.commit;
      const current = flags.get(name);
      if (commit && (!current || commit.committedDate > current.commit.committedDate)) {
        flags.set(name, { name, commit });
      }
    }
  }
}

/**
 * Finds every FeatureFlags.cs / featureFlags.ts on the default branch and returns each flag
 * with the last commit that changed a line naming it (via GraphQL blame).
 *
 * shortcut: the recursive tree API truncates past ~100k entries; switch to code search if the repo gets that big.
 *
 * @returns {Promise<Array<{name: string, commit: {oid: string, committedDate: string, url: string}}>>}
 */
async function getFeatureFlagAges({ token, owner, repo }) {
  if (!token) {
    throw new Error('Missing GitHub token. Set the TARGET_GITHUB_TOKEN setting.');
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'github-discord-bot',
  };

  const treeResponse = await fetch(`${GITHUB_API_BASE}/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`, { headers });
  if (!treeResponse.ok) {
    const text = await treeResponse.text().catch(() => '');
    throw new Error(`GitHub tree API returned ${treeResponse.status} ${treeResponse.statusText}: ${text}`);
  }
  const { tree } = await treeResponse.json();
  const paths = tree
    .filter(e => e.type === 'blob' && FLAG_FILE_NAMES.includes(e.path.split('/').pop().toLowerCase()))
    .map(e => e.path);

  const flags = new Map();
  for (const path of paths) {
    const response = await fetch(`${GITHUB_API_BASE}/graphql`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: BLAME_QUERY, variables: { owner, repo, path, expr: `HEAD:${path}` } }),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`GitHub GraphQL API returned ${response.status} ${response.statusText}: ${text}`);
    }
    const { data, errors } = await response.json();
    if (errors?.length) {
      throw new Error(`GitHub GraphQL error: ${errors[0].message}`);
    }
    mergeFlagAges(flags, data.repository.object?.text ?? '', data.repository.defaultBranchRef.target.blame.ranges);
  }

  return [...flags.values()];
}

/**
 * Lists open issues (not PRs), least recently updated first, skipping any labelled wontfix or vNext.
 *
 * shortcut: one search page, so at most the 100 stalest issues; paginate if the backlog outgrows that.
 *
 * @returns {Promise<Array<{number: number, title: string, html_url: string, updated_at: string, labels: Array<{name: string}>}>>}
 */
async function listStaleOpenIssues({ token, owner, repo }) {
  if (!token) {
    throw new Error('Missing GitHub token. Set the TARGET_GITHUB_TOKEN setting.');
  }

  const q = `repo:${owner}/${repo} is:issue is:open -label:wontfix -label:vNext`;
  const url = `${GITHUB_API_BASE}/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=asc&per_page=100`;

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'github-discord-bot',
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub search API returned ${response.status} ${response.statusText}: ${text}`);
  }

  const { items } = await response.json();
  return items;
}

module.exports = { parseRepoUrl, triggerWorkflowDispatch, listBranches, listIssues, getLatestRelease, getBranchCommitSha, compareCommits, getAddedFiles, getRecentCommits, mergeFlagAges, getFeatureFlagAges, listStaleOpenIssues };
