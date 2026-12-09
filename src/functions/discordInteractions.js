'use strict';

const { app } = require('@azure/functions');
const {
  InteractionType,
  InteractionResponseType,
  MessageFlags,
  verifyDiscordRequest,
  isAuthorized,
} = require('../discordInteractions');
const { parseRepoUrl, listBranches } = require('../github');
const { handleDispatch, handleIssues, handleDeploy, handleDeployStorybook, handleSmokeTestLive, handleDiffWithDeployed, handleDiff, handleFeatureFlags, handleOpenIssues } = require('../dispatchWorker');

const COMMAND_NAME = 'rune2e';
const ISSUES_OPENED_COMMAND = 'issuesopened';
const ISSUES_CLOSED_COMMAND = 'issuesclosed';
const DEPLOY_COMMAND = 'deploy';
const DEPLOY_STORYBOOK_COMMAND = 'deploystorybook';
const SMOKE_TEST_LIVE_COMMAND = 'runsmoketest';
const DIFF_WITH_DEPLOYED_COMMAND = 'diffwithdeployed';
const DIFF_COMMAND = 'diff';
const FEATURE_FLAGS_COMMAND = 'featureflags';
const OPEN_ISSUES_COMMAND = 'openissues';

async function discordInteractions(request, context) {
  const rawBody = await request.text();
  const signature = request.headers.get('x-signature-ed25519');
  const timestamp = request.headers.get('x-signature-timestamp');

  let isValid;
  try {
    isValid = verifyDiscordRequest({
      publicKey: process.env.DISCORD_PUBLIC_KEY,
      signature,
      timestamp,
      rawBody,
    });
  } catch (error) {
    context.error('Signature verification error:', error.message);
    return { status: 500, jsonBody: { error: error.message } };
  }

  if (!isValid) {
    return { status: 401, body: 'invalid request signature' };
  }

  const interaction = JSON.parse(rawBody);

  if (interaction.type === InteractionType.PING) {
    return { status: 200, jsonBody: { type: InteractionResponseType.PONG } };
  }

  if (!isAuthorized(interaction, process.env.DISCORD_ALLOWED_ROLE_IDS)) {
    context.log(`Denied ${interaction.data?.name} for user ${interaction.member?.user?.id ?? interaction.user?.id}`);
    if (interaction.type === InteractionType.APPLICATION_COMMAND_AUTOCOMPLETE) {
      return {
        status: 200,
        jsonBody: { type: InteractionResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT, data: { choices: [] } },
      };
    }
    return {
      status: 200,
      jsonBody: {
        type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
        data: { content: 'You do not have permission to use this command.', flags: MessageFlags.EPHEMERAL },
      },
    };
  }

  if (interaction.type === InteractionType.APPLICATION_COMMAND_AUTOCOMPLETE) {
    const focused = interaction.data?.options?.find(o => o.focused);
    const filter = focused?.value ?? '';

    try {
      const { owner, repo } = parseRepoUrl(process.env.TARGET_REPO_URL);
      const branches = await listBranches({
        token: process.env.TARGET_GITHUB_TOKEN,
        owner,
        repo,
        filter,
      });
      return {
        status: 200,
        jsonBody: {
          type: InteractionResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
          data: { choices: branches.map(b => ({ name: b, value: b })) },
        },
      };
    } catch (error) {
      context.error('Autocomplete branch fetch failed:', error.message);
      return {
        status: 200,
        jsonBody: {
          type: InteractionResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
          data: { choices: [] },
        },
      };
    }
  }

  if (interaction.type === InteractionType.APPLICATION_COMMAND) {
    const commandName = interaction.data?.name;
    const options = interaction.data?.options ?? [];

    if (commandName === ISSUES_OPENED_COMMAND || commandName === ISSUES_CLOSED_COMMAND) {
      const rawDays = options.find(o => o.name === 'days')?.value ?? 1;
      const days = Number.isInteger(rawDays) && rawDays > 0 ? rawDays : 1;
      const state = commandName === ISSUES_CLOSED_COMMAND ? 'closed' : 'open';
      const hours = days * 24;
      const timeLabel = hours === 24 ? 'last 24 hours' : `last ${hours} hours`;

      handleIssues(
        { applicationId: interaction.application_id, token: interaction.token, state, days },
        context
      ).catch(error => context.error('Background issues fetch failed:', error.message));

      context.log(`Acknowledged ${commandName} for days=${days}`);

      return {
        status: 200,
        jsonBody: {
          type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `Fetching issues ${state === 'closed' ? 'closed' : 'opened'} in the ${timeLabel}…`,
            flags: MessageFlags.EPHEMERAL,
          },
        },
      };
    }

    if (commandName === DEPLOY_COMMAND) {
      handleDeploy(
        { applicationId: interaction.application_id, token: interaction.token },
        context
      ).catch(error => context.error('Background deploy failed:', error.message));

      context.log('Acknowledged deploy command');

      return {
        status: 200,
        jsonBody: {
          type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: MessageFlags.EPHEMERAL },
        },
      };
    }

    if (commandName === DEPLOY_STORYBOOK_COMMAND) {
      const branchName = options.find(o => o.name === 'branchname')?.value;

      handleDeployStorybook(
        { applicationId: interaction.application_id, token: interaction.token, branchName },
        context
      ).catch(error => context.error('Background deploy storybook failed:', error.message));

      context.log(`Acknowledged deploystorybook command for branch ${branchName}`);

      return {
        status: 200,
        jsonBody: {
          type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: MessageFlags.EPHEMERAL },
        },
      };
    }

    if (commandName === SMOKE_TEST_LIVE_COMMAND) {
      handleSmokeTestLive(
        { applicationId: interaction.application_id, token: interaction.token },
        context
      ).catch(error => context.error('Background smoke test failed:', error.message));

      context.log('Acknowledged smoke test live command');

      return {
        status: 200,
        jsonBody: {
          type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: MessageFlags.EPHEMERAL },
        },
      };
    }

    if (commandName === DIFF_WITH_DEPLOYED_COMMAND) {
      handleDiffWithDeployed(
        { applicationId: interaction.application_id, token: interaction.token },
        context
      ).catch(error => context.error('Background version check failed:', error.message));

      context.log('Acknowledged diffwithdeployed command');

      return {
        status: 200,
        jsonBody: {
          type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: MessageFlags.EPHEMERAL },
        },
      };
    }

    if (commandName === DIFF_COMMAND) {
      const count = options.find(o => o.name === 'count')?.value ?? 10;
      const branch = options.find(o => o.name === 'branch')?.value ?? 'main';

      handleDiff(
        { applicationId: interaction.application_id, token: interaction.token, count, branch },
        context
      ).catch(error => context.error('Background diff fetch failed:', error.message));

      context.log(`Acknowledged diff command for count=${count}, branch=${branch}`);

      return {
        status: 200,
        jsonBody: {
          type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: MessageFlags.EPHEMERAL },
        },
      };
    }

    if (commandName === OPEN_ISSUES_COMMAND) {
      handleOpenIssues(
        { applicationId: interaction.application_id, token: interaction.token },
        context
      ).catch(error => context.error('Background open issues fetch failed:', error.message));

      context.log('Acknowledged openissues command');

      return {
        status: 200,
        jsonBody: {
          type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: MessageFlags.EPHEMERAL },
        },
      };
    }

    if (commandName === FEATURE_FLAGS_COMMAND) {
      handleFeatureFlags(
        { applicationId: interaction.application_id, token: interaction.token },
        context
      ).catch(error => context.error('Background feature flag fetch failed:', error.message));

      context.log('Acknowledged featureflags command');

      return {
        status: 200,
        jsonBody: {
          type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: MessageFlags.EPHEMERAL },
        },
      };
    }

    if (commandName !== COMMAND_NAME) {
      return {
        status: 200,
        jsonBody: {
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: `Unknown command: \`${commandName}\`.`, flags: MessageFlags.EPHEMERAL },
        },
      };
    }

    const branch = options.find(o => o.name === 'branch')?.value ?? 'main';
    const fastMode = options.find(o => o.name === 'fast_mode')?.value ?? false;
    const recordVideo = options.find(o => o.name === 'record_video')?.value ?? false;

    // Kick off the slow GitHub dispatch without awaiting it, then immediately
    // acknowledge with a private "deferred" response so we beat Discord's 3s
    // deadline even when the dispatch is slow. handleDispatch edits this message
    // with the success/failure result via the interaction follow-up webhook.
    //
    // This is best-effort: on Consumption the instance can be recycled right
    // after the response is sent, in which case the follow-up may not land.
    handleDispatch(
      {
        applicationId: interaction.application_id,
        token: interaction.token,
        branch,
        fastMode,
        recordVideo,
      },
      context
    ).catch(error => context.error('Background dispatch failed:', error.message));

    context.log(`Acknowledged e2e dispatch for branch ${branch} (fast_mode=${fastMode}, record_video=${recordVideo})`);

    return {
      status: 200,
      jsonBody: {
        type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
        data: { flags: MessageFlags.EPHEMERAL },
      },
    };
  }

  return { status: 400, body: 'unhandled interaction type' };
}

app.http('discordInteractions', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'discord/interactions',
  handler: discordInteractions,
});

module.exports = { discordInteractions, COMMAND_NAME, ISSUES_OPENED_COMMAND, ISSUES_CLOSED_COMMAND, DEPLOY_COMMAND, DEPLOY_STORYBOOK_COMMAND, SMOKE_TEST_LIVE_COMMAND, DIFF_WITH_DEPLOYED_COMMAND, DIFF_COMMAND, FEATURE_FLAGS_COMMAND, OPEN_ISSUES_COMMAND };
