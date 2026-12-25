import { GatewayIntentBits, Interaction, Message, Partials } from 'discord.js';
import { Client } from 'discordx';
import { Logger } from 'tslog';

import './buttonMenu';
import './contextMenu';
import './commands';
import app, { setOAuthAlertClient } from './app.js';
import Configuration from './configuration.js';
import { startRedisWatch } from './lib/cache/redisWatch.js';
import { startIdentityDigestScheduler } from './lib/helpers/identity/digest.js';
import { registerMemberLeaveListener } from './lib/helpers/memberLeave.js';
import { startEventAuditScheduler } from './lib/eventAudit/job.js';
import {
  productionSnapshotDeps,
  startGroupSnapshotScheduler,
} from './lib/snapshot/job.js';
import { DOUBT_SCHEDULE, runDoubtTick } from './lib/checkin/doubtTick.js';
import { startFeePurge } from './lib/fees/feePurge.js';
import { startDailyPost } from './lib/hostingPath/dailyPost.js';
import { startAnnounceScheduler } from './lib/hosts/announceTick.js';
import { PostgresEventFeeRepository } from './lib/repositories/postgresEventFeeRepository.js';
import { startFeedbackScheduler } from './lib/hostingPath/feedbackTick.js';
import {
  FINISH_SCHEDULE,
  runFinishTick,
} from './lib/hostingPath/finishTick.js';
import { startPathScheduler } from './lib/hostingPath/pathTick.js';
import {
  OUTCOME_SCHEDULE,
  runOutcomeTick,
} from './lib/hostingPath/outcomeTick.js';
import {
  REMINDER_SCHEDULE,
  runReminderTick,
} from './lib/hostingPath/reminderTick.js';
import {
  OPENING_SCHEDULE,
  runOpeningTick,
} from './lib/hosts/checkinOpeningTick.js';
import { startReportBuildScheduler } from './lib/reports/buildJob.js';
import {
  productionBackfillDeps,
  startWrappedBackfillScheduler,
} from './lib/wrapped/backfill.js';
import {
  cohostFinderChannelId,
  productionAnnounceTickDeps,
  productionFeedbackTickDeps,
} from './web/host/hostServices.js';
import { productionDailyPostDeps } from './web/host/dailyPostDeps.js';
import { productionOpeningTickDeps } from './web/host/openingMessageDeps.js';
import { ApplicationCache } from './util/cache.js';
import { setDashboardClient } from './web/dashboardDeps.js';
import {
  productionDoubtTickDeps,
  productionFinishTickDeps,
  productionReminderTickDeps,
  setHostClient,
  productionOutcomeTickDeps,
} from './web/host/hostDeps.js';

const logger = new Logger({ name: 'MeetupBot' });

/// ////////////////////////////////////////////////////////////////
//                         EXPRESS SERVER                         //
/// ////////////////////////////////////////////////////////////////

const PORT = process.env.PORT || 5000;

/// ////////////////////////////////////////////////////////////////
//                          DISCORD CLIENT                       //
/// ////////////////////////////////////////////////////////////////

const client = new Client({
  simpleCommand: {
    prefix: '!',
  },
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildVoiceStates,
  ],
  // Without this, discord.js only emits guildMemberRemove for members it
  // happens to have cached, and most of the server never is. The listener
  // below needs to hear about everyone who leaves.
  partials: [Partials.GuildMember],
  // If you only want to use global commands only, comment this line
  botGuilds: [(botClient) => botClient.guilds.cache.map((guild) => guild.id)],
});

// discord.js >=14.16 types listeners as returning `void` (not Awaitable<void>);
// async handlers are still the standard discordx pattern, so suppress the rule.
// eslint-disable-next-line @typescript-eslint/no-misused-promises
client.once('clientReady', async () => {
  // make sure all guilds are in cache
  await client.guilds.fetch();

  // init all application commands
  await client.initApplicationCommands();

  startRedisWatch(client, ApplicationCache);
  startIdentityDigestScheduler(client);
  startReportBuildScheduler(client);
  startEventAuditScheduler(client);
  startAnnounceScheduler(client, () =>
    productionAnnounceTickDeps(() => client),
  );
  startFeedbackScheduler(client, () =>
    productionFeedbackTickDeps(() => client),
  );
  startDailyPost(client, cohostFinderChannelId(process.env), (channelId) =>
    productionDailyPostDeps(() => client, channelId),
  );
  startWrappedBackfillScheduler(client, () =>
    productionBackfillDeps(() => client),
  );
  startGroupSnapshotScheduler(client, () =>
    productionSnapshotDeps(() => client),
  );
  startFeePurge(() => PostgresEventFeeRepository.instance());
  // The express OAuth routes run outside discordCommandWrapper, so without a
  // client their failures reach nobody. Hand it over now that we can post.
  setOAuthAlertClient(client);
  setDashboardClient(client);
  setHostClient(client);
  // After it: its messages go out on that client. Failures stay in the log.
  startPathScheduler(
    client,
    OUTCOME_SCHEDULE,
    () => runOutcomeTick(productionOutcomeTickDeps()),
    {},
    () => false,
  );
  // After setHostClient: its messages go out on that client.
  startPathScheduler(client, REMINDER_SCHEDULE, () =>
    runReminderTick(productionReminderTickDeps()),
  );
  startPathScheduler(client, FINISH_SCHEDULE, () =>
    runFinishTick(productionFinishTickDeps()),
  );
  startPathScheduler(client, DOUBT_SCHEDULE, () =>
    runDoubtTick(productionDoubtTickDeps()),
  );
  // Made once: it keeps the list of upcoming events between ticks.
  const openingDeps = productionOpeningTickDeps(() => client);
  startPathScheduler(client, OPENING_SCHEDULE, () =>
    runOpeningTick(openingDeps),
  );

  logger.info('Bot started');
});

// eslint-disable-next-line @typescript-eslint/no-misused-promises
client.on('interactionCreate', async (interaction: Interaction) => {
  await client.executeInteraction(interaction);
});

// eslint-disable-next-line @typescript-eslint/no-misused-promises
client.on('messageCreate', async (message: Message) => {
  await client.executeCommand(message);
});

// Clears a departing member's saved Meetup connection. Unrelated to identity
// monitoring, whose gateway listeners were removed in favour of the sweep.
registerMemberLeaveListener(client);

async function run() {
  const token = Configuration.discord.apiKey;
  await client.login(token);
}

/// ////////////////////////////////////////////////////////////////
//                             RUN STUFF                         //
/// ////////////////////////////////////////////////////////////////

run().catch((error) => logger.error(JSON.stringify(error)));
app.listen(PORT, () => logger.info(`Server started on port ${PORT}!`));
