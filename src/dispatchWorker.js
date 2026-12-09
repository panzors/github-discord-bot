'use strict';

const { editOriginalInteractionResponse } = require('./discord');
const { parseRepoUrl, triggerWorkflowDispatch, listIssues, getLatestRelease, compareCommits, getAddedFiles, getRecentCommits, getFeatureFlagAges, listStaleOpenIssues } = require('./github');

const DISCORD_MAX_CONTENT = 2000;

/**
 * Joins lines between a prefix and footer, dropping trailing lines (with an
 * "... and N more" note) so the result fits Discord's 2000-char content limit.
 */
function fitLines(prefix, lines, footer = '', noun = 'item') {
  const full = prefix + lines.join('\n') + footer;
  if (full.length <= DISCORD_MAX_CONTENT) return full;
  const reserve = 40; // room for the "... and N more" note
  const visible = [];
  for (const line of lines) {
    if ((prefix + [...visible, line].join('\n') + footer).length > DISCORD_MAX_CONTENT - reserve) break;
    visible.push(line);
  }
  const hidden = lines.length - visible.length;
  return prefix + visible.join('\n') + `\n... and ${hidden} more ${noun}${hidden === 1 ? '' : 's'}` + footer;
}

/**
 * Triggers the GitHub workflow and then edits the original (deferred) Discord
 * interaction message with the result.
 *
 * The interaction handler kicks this off without awaiting it (fire-and-forget)
 * so it can acknowledge Discord within its 3s window. The interaction token is
 * valid for 15 minutes, which comfortably covers the dispatch. Note this is
 * best-effort: if the Function instance is recycled right after the ack, the
 * follow-up may not be delivered.
 *
 * @param {object} message - The dispatch payload.
 * @param {string} message.applicationId - Discord application id.
 * @param {string} message.token - Discord interaction token.
 * @param {string} message.branch - Git ref to run the workflow on.
 * @param {boolean} [message.fastMode] - The fast_mode workflow input.
 * @param {boolean} [message.recordVideo] - The record_video workflow input.
 * @param {object} context - The Azure Functions invocation context.
 */
async function handleDispatch(message, context) {
  const { applicationId, token, branch, fastMode, recordVideo } = message;

  try {
    const { owner, repo } = parseRepoUrl(process.env.TARGET_REPO_URL);
    const workflowFile = process.env.TARGET_WORKFLOW_FILE;

    await triggerWorkflowDispatch({
      token: process.env.TARGET_GITHUB_TOKEN,
      owner,
      repo,
      workflowFile,
      ref: branch,
      inputs: { fast_mode: fastMode, record_video: recordVideo },
    });

    context.log(`Dispatched ${workflowFile} on ${owner}/${repo}@${branch} (fast_mode=${fastMode}, record_video=${recordVideo})`);

    const flags = [];
    if (fastMode) flags.push('fast mode');
    if (recordVideo) flags.push('record video');
    const flagStr = flags.length ? ` (${flags.join(', ')})` : '';

    await editOriginalInteractionResponse({
      applicationId,
      token,
      payload: { content: `🚀 Running e2e on \`${owner}/${repo}\` @ \`${branch}\`${flagStr}.` },
    });
  } catch (error) {
    context.error('Failed to dispatch workflow from queue:', error.message);
    // Surface the failure back to the user in their deferred message. Swallow
    // any follow-up error so we don't crash the invocation (and retry endlessly)
    // just because the edit failed.
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: `❌ Failed to trigger e2e: ${error.message}` },
      });
    } catch (followUpError) {
      context.error('Failed to post failure follow-up to Discord:', followUpError.message);
    }
  }
}

/**
 * Fetches issues (opened or closed) from GitHub and edits the deferred Discord
 * interaction message with the results.
 *
 * @param {object} message
 * @param {string} message.applicationId
 * @param {string} message.token
 * @param {'open'|'closed'} message.state
 * @param {number} message.days
 * @param {object} context
 */
async function handleIssues(message, context) {
  const { applicationId, token, state, days } = message;

  try {
    const { owner, repo } = parseRepoUrl(process.env.TARGET_REPO_URL);
    const issues = await listIssues({
      token: process.env.TARGET_GITHUB_TOKEN,
      owner,
      repo,
      state,
      days,
    });

    const hours = days * 24;
    const timeLabel = hours === 24 ? 'last 24 hours' : `last ${hours} hours`;
    const verb = state === 'closed' ? 'closed' : 'opened';
    const repoUrl = `https://github.com/${owner}/${repo}`;

    let content;
    if (issues.length === 0) {
      content = `No issues ${verb} in the ${timeLabel} for [${owner}/${repo}](${repoUrl}).`;
    } else {
      const lines = issues.map(i => `• [#${i.number} ${i.title}](${i.html_url})`);
      content = fitLines(`**${issues.length} issue${issues.length === 1 ? '' : 's'} ${verb} in the ${timeLabel}** — [${owner}/${repo}](${repoUrl}):\n`, lines, '', 'issue');
    }

    await editOriginalInteractionResponse({ applicationId, token, payload: { content } });
  } catch (error) {
    context.error('Failed to fetch issues:', error.message);
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: `❌ Failed to fetch issues: ${error.message}` },
      });
    } catch (followUpError) {
      context.error('Failed to post failure follow-up to Discord:', followUpError.message);
    }
  }
}

/**
 * Triggers the deploy workflow on the target repository and edits the original
 * Discord interaction message with the result.
 *
 * @param {object} message
 * @param {string} message.applicationId - Discord application id.
 * @param {string} message.token - Discord interaction token.
 * @param {object} context - The Azure Functions invocation context.
 */
async function handleDeploy(message, context) {
  const { applicationId, token } = message;

  if (!process.env.TARGET_REPO_URL || !process.env.TARGET_GITHUB_TOKEN) {
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: 'Nothing happened because no action has been configured.' },
      });
    } catch (error) {
      context.error('Failed to post unconfigured response to Discord:', error.message);
    }
    return;
  }

  try {
    const { owner, repo } = parseRepoUrl(process.env.TARGET_REPO_URL);
    const workflowFile = process.env.TARGET_DEPLOY_WORKFLOW_FILE || 'deploy.yml';

    let note = '';
    let migrations = [];
    try {
      const release = await getLatestRelease({ token: process.env.TARGET_GITHUB_TOKEN, owner, repo });
      if (release) {
        const added = await getAddedFiles({ token: process.env.TARGET_GITHUB_TOKEN, owner, repo, base: release.tag_name, head: 'main' });
        migrations = added.filter(f => f.toLowerCase().endsWith('.sql'));
        if (migrations.length) note = '\n\n⚠️ **Migrations needed** — new SQL files since last deploy:\n';
      } else {
        note = '\n\n⚠️ Could not check for migrations: no previous release found.';
      }
    } catch (error) {
      context.error('Failed to check for migrations:', error.message);
      note = `\n\n⚠️ Could not check for migrations: ${error.message}`;
    }

    await triggerWorkflowDispatch({
      token: process.env.TARGET_GITHUB_TOKEN,
      owner,
      repo,
      workflowFile,
      ref: 'main',
    });

    context.log(`Dispatched ${workflowFile} on ${owner}/${repo}@main`);

    await editOriginalInteractionResponse({
      applicationId,
      token,
      payload: { content: fitLines(`🚀 Deploying \`${owner}/${repo}\` to production. Check [Actions](https://github.com/${owner}/${repo}/actions) for progress.${note}`, migrations.map(f => `• \`${f}\``), '', 'file') },
    });
  } catch (error) {
    context.error('Failed to dispatch deploy workflow:', error.message);
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: `❌ Failed to trigger deploy: ${error.message}` },
      });
    } catch (followUpError) {
      context.error('Failed to post failure follow-up to Discord:', followUpError.message);
    }
  }
}

/**
 * Triggers the Storybook deploy workflow on the target repository for the given
 * branch and edits the original Discord interaction message with the result.
 *
 * @param {object} message
 * @param {string} message.applicationId - Discord application id.
 * @param {string} message.token - Discord interaction token.
 * @param {string} message.branchName - Branch to deploy (the branch workflow input).
 * @param {object} context - The Azure Functions invocation context.
 */
async function handleDeployStorybook(message, context) {
  const { applicationId, token, branchName } = message;

  if (!process.env.TARGET_REPO_URL || !process.env.TARGET_GITHUB_TOKEN) {
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: 'Nothing happened because no action has been configured.' },
      });
    } catch (error) {
      context.error('Failed to post unconfigured response to Discord:', error.message);
    }
    return;
  }

  try {
    const { owner, repo } = parseRepoUrl(process.env.TARGET_REPO_URL);
    const workflowFile = process.env.TARGET_DEPLOY_STORYBOOK_WORKFLOW_FILE || 'deploy-storybook.yml';

    await triggerWorkflowDispatch({
      token: process.env.TARGET_GITHUB_TOKEN,
      owner,
      repo,
      workflowFile,
      ref: 'main',
      inputs: { branch: branchName },
    });

    context.log(`Dispatched ${workflowFile} on ${owner}/${repo}@main (branch=${branchName})`);

    await editOriginalInteractionResponse({
      applicationId,
      token,
      payload: { content: `📚 Deploying Storybook for \`${owner}/${repo}\` @ \`${branchName}\`. Check [Actions](https://github.com/${owner}/${repo}/actions) for progress.` },
    });
  } catch (error) {
    context.error('Failed to dispatch deploy storybook workflow:', error.message);
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: `❌ Failed to trigger Storybook deploy: ${error.message}` },
      });
    } catch (followUpError) {
      context.error('Failed to post failure follow-up to Discord:', followUpError.message);
    }
  }
}

/**
 * Triggers the smoke test live workflow on the target repository and edits the
 * original Discord interaction message with the result.
 *
 * @param {object} message
 * @param {string} message.applicationId - Discord application id.
 * @param {string} message.token - Discord interaction token.
 * @param {object} context - The Azure Functions invocation context.
 */
async function handleSmokeTestLive(message, context) {
  const { applicationId, token } = message;

  if (!process.env.TARGET_REPO_URL || !process.env.TARGET_GITHUB_TOKEN) {
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: 'Nothing happened because no action has been configured.' },
      });
    } catch (error) {
      context.error('Failed to post unconfigured response to Discord:', error.message);
    }
    return;
  }

  try {
    const { owner, repo } = parseRepoUrl(process.env.TARGET_REPO_URL);
    const workflowFile = process.env.TARGET_SMOKE_TEST_LIVE_WORKFLOW_FILE || 'smoke-test-live.yml';

    await triggerWorkflowDispatch({
      token: process.env.TARGET_GITHUB_TOKEN,
      owner,
      repo,
      workflowFile,
      ref: 'main',
    });

    context.log(`Dispatched ${workflowFile} on ${owner}/${repo}@main`);

    await editOriginalInteractionResponse({
      applicationId,
      token,
      payload: { content: `🔍 Running smoke tests on \`${owner}/${repo}\`. Check [Actions](https://github.com/${owner}/${repo}/actions) for progress.` },
    });
  } catch (error) {
    context.error('Failed to dispatch smoke test workflow:', error.message);
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: `❌ Failed to trigger smoke tests: ${error.message}` },
      });
    } catch (followUpError) {
      context.error('Failed to post failure follow-up to Discord:', followUpError.message);
    }
  }
}

/**
 * Fetches the latest successful deployment and diffs it against main branch.
 *
 * @param {object} message
 * @param {string} message.applicationId - Discord application id.
 * @param {string} message.token - Discord interaction token.
 * @param {object} context - The Azure Functions invocation context.
 */
async function handleDiffWithDeployed(message, context) {
  const { applicationId, token } = message;

  if (!process.env.TARGET_REPO_URL || !process.env.TARGET_GITHUB_TOKEN) {
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: 'Nothing happened because no action has been configured.' },
      });
    } catch (error) {
      context.error('Failed to post unconfigured response to Discord:', error.message);
    }
    return;
  }

  try {
    const { owner, repo } = parseRepoUrl(process.env.TARGET_REPO_URL);
    const targetBranch = process.env.TARGET_BRANCH || 'main';

    context.log(`Diff with deployed: owner=${owner}, repo=${repo}, branch=${targetBranch}`);

    const release = await getLatestRelease({ token: process.env.TARGET_GITHUB_TOKEN, owner, repo });

    if (!release) {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: '❌ No published releases found.' },
      });
      return;
    }

    // The compare API accepts tag names directly, so no need to resolve the tag to a SHA.
    const commits = await compareCommits({
      token: process.env.TARGET_GITHUB_TOKEN,
      owner,
      repo,
      base: release.tag_name,
      head: targetBranch,
    });

    context.log(`Compared ${release.tag_name} to ${targetBranch}, found ${commits.length} commits`);

    const footer = `\n\n**Deployed release:** [\`${release.tag_name}\`](${release.html_url})\n**Released at:** ${release.published_at}`;
    let content;
    if (commits.length === 0) {
      content = `✅ Latest release is up to date with \`${targetBranch}\`.${footer}`;
    } else {
      const commitLines = commits.map(c => `• [\`${c.sha}\`](${c.html_url}) — ${c.message}`);
      const prefix = `🚀 **${commits.length} commit${commits.length === 1 ? '' : 's'} ahead on \`${targetBranch}\`:**\n`;
      content = fitLines(prefix, commitLines, footer, 'commit');
    }

    await editOriginalInteractionResponse({ applicationId, token, payload: { content } });
  } catch (error) {
    context.error('Failed to diff with deployed:', error.message);
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: `❌ Failed to diff with deployed: ${error.message}` },
      });
    } catch (followUpError) {
      context.error('Failed to post failure follow-up to Discord:', followUpError.message);
    }
  }
}

/**
 * Fetches recent commits from a branch and edits the deferred Discord
 * interaction message with the results.
 *
 * @param {object} message
 * @param {string} message.applicationId - Discord application id.
 * @param {string} message.token - Discord interaction token.
 * @param {number} message.count - Number of commits to fetch (default: 5).
 * @param {string} message.branch - Branch name (default: main).
 * @param {object} context - The Azure Functions invocation context.
 */
async function handleDiff(message, context) {
  const { applicationId, token, count = 10, branch = 'main' } = message;

  if (!process.env.TARGET_REPO_URL || !process.env.TARGET_GITHUB_TOKEN) {
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: 'Nothing happened because no action has been configured.' },
      });
    } catch (error) {
      context.error('Failed to post unconfigured response to Discord:', error.message);
    }
    return;
  }

  try {
    const { owner, repo } = parseRepoUrl(process.env.TARGET_REPO_URL);
    const commits = await getRecentCommits({
      token: process.env.TARGET_GITHUB_TOKEN,
      owner,
      repo,
      branch,
      count,
    });

    context.log(`Successfully fetched ${commits.length} commits from ${owner}/${repo}@${branch}`);

    let content;
    if (commits.length === 0) {
      content = `No commits found on \`${branch}\` for [${owner}/${repo}](https://github.com/${owner}/${repo}).`;
    } else {
      const commitLines = commits.map(c => `• [\`${c.sha}\`](${c.html_url}) — ${c.message}`);
      const repoUrl = `https://github.com/${owner}/${repo}`;
      content = fitLines(`**Last ${commits.length} commit${commits.length === 1 ? '' : 's'} on \`${branch}\`** — [${owner}/${repo}](${repoUrl}):\n`, commitLines, '', 'commit');
    }

    await editOriginalInteractionResponse({ applicationId, token, payload: { content } });
  } catch (error) {
    context.error('Failed to fetch recent commits:', error.message);
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: `❌ Failed to fetch commits: ${error.message}` },
      });
    } catch (followUpError) {
      context.error('Failed to post failure follow-up to Discord:', followUpError.message);
    }
  }
}

/**
 * Lists every feature flag in the target repo with how long since a line naming it last changed,
 * oldest first, and edits the deferred reply with the result.
 */
async function handleFeatureFlags(message, context) {
  const { applicationId, token } = message;

  if (!process.env.TARGET_REPO_URL || !process.env.TARGET_GITHUB_TOKEN) {
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: 'Nothing happened because no action has been configured.' },
      });
    } catch (error) {
      context.error('Failed to post unconfigured response to Discord:', error.message);
    }
    return;
  }

  try {
    const { owner, repo } = parseRepoUrl(process.env.TARGET_REPO_URL);
    const flags = await getFeatureFlagAges({ token: process.env.TARGET_GITHUB_TOKEN, owner, repo });
    const repoLink = `[${owner}/${repo}](https://github.com/${owner}/${repo})`;

    let content;
    if (flags.length === 0) {
      content = `No feature flags found in ${repoLink}.`;
    } else {
      const lines = flags
        .sort((a, b) => a.commit.committedDate.localeCompare(b.commit.committedDate))
        .map(f => {
          const days = Math.floor((Date.now() - new Date(f.commit.committedDate)) / 86_400_000);
          return `• \`${f.name}\` — **${days} day${days === 1 ? '' : 's'}** since last change ([\`${f.commit.oid.slice(0, 7)}\`](${f.commit.url}), ${f.commit.committedDate.slice(0, 10)})`;
        });
      content = fitLines(`**Feature flags** — ${repoLink}, oldest first:\n`, lines, '', 'flag');
    }

    await editOriginalInteractionResponse({ applicationId, token, payload: { content } });
  } catch (error) {
    context.error('Failed to fetch feature flags:', error.message);
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: `❌ Failed to fetch feature flags: ${error.message}` },
      });
    } catch (followUpError) {
      context.error('Failed to post failure follow-up to Discord:', followUpError.message);
    }
  }
}

/**
 * Formats open issues into ready-for-human / needs-triage / other sections, keeping the
 * incoming (least recently updated first) order within each. An issue with both labels shows
 * only under ready-for-human.
 */
function formatOpenIssues(issues, repoLink, now = Date.now()) {
  const has = (issue, label) => issue.labels.some(l => l.name.toLowerCase() === label);
  const line = i => {
    const days = Math.floor((now - new Date(i.updated_at)) / 86_400_000);
    return `• [#${i.number} ${i.title}](<${i.html_url}>) — ${days}d since update`;
  };
  const ready = issues.filter(i => has(i, 'ready-for-human'));
  const triage = issues.filter(i => !ready.includes(i) && has(i, 'needs-triage'));
  const other = issues.filter(i => !ready.includes(i) && !triage.includes(i));

  const lines = [];
  for (const [title, group] of [['🙋 **Ready for human**', ready], ['🏷️ **Needs triage**', triage], ['**Other**', other]]) {
    if (group.length === 0) continue;
    lines.push(`\n${title} (${group.length})`, ...group.map(line));
  }
  return fitLines(`**${issues.length} open issue${issues.length === 1 ? '' : 's'}** — ${repoLink}, oldest update first:`, lines, '', 'line');
}

/**
 * Lists open issues by staleness (see formatOpenIssues) and edits the deferred reply with the result.
 */
async function handleOpenIssues(message, context) {
  const { applicationId, token } = message;

  if (!process.env.TARGET_REPO_URL || !process.env.TARGET_GITHUB_TOKEN) {
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: 'Nothing happened because no action has been configured.' },
      });
    } catch (error) {
      context.error('Failed to post unconfigured response to Discord:', error.message);
    }
    return;
  }

  try {
    const { owner, repo } = parseRepoUrl(process.env.TARGET_REPO_URL);
    const issues = await listStaleOpenIssues({ token: process.env.TARGET_GITHUB_TOKEN, owner, repo });
    const repoLink = `[${owner}/${repo}](https://github.com/${owner}/${repo})`;
    const content = issues.length === 0 ? `No open issues in ${repoLink}.` : formatOpenIssues(issues, repoLink);

    await editOriginalInteractionResponse({ applicationId, token, payload: { content } });
  } catch (error) {
    context.error('Failed to fetch open issues:', error.message);
    try {
      await editOriginalInteractionResponse({
        applicationId,
        token,
        payload: { content: `❌ Failed to fetch open issues: ${error.message}` },
      });
    } catch (followUpError) {
      context.error('Failed to post failure follow-up to Discord:', followUpError.message);
    }
  }
}

module.exports = { handleDispatch, handleIssues, handleDeploy, handleDeployStorybook, handleSmokeTestLive, handleDiffWithDeployed, handleDiff, handleFeatureFlags, handleOpenIssues, formatOpenIssues, fitLines };
