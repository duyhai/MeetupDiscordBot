import { ButtonInteraction, CommandInteraction } from 'discord.js';
import { GraphQLError } from 'graphql';
import { ClientError } from 'graphql-request';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MetadataStorage } from 'discordx';

import {
  APPROVE_ANYWAY_ID_PATTERN,
  APPROVE_ID_PATTERN,
} from '../../../src/lib/hosts/requestPost.js';
import { PUBLISH_FAILURES } from '../../../src/lib/hosts/publishRequest.js';
import { SERVER_ROLES } from '../../../src/constants.js';
import { MeetupCreateEventCommands } from '../../../src/commands/meetup/createEvent.js';
import {
  logActivity,
  logAlert,
} from '../../../src/lib/helpers/discordLogger.js';
import {
  GUEST_HOST_EVENT_DESCRIPTION,
  createEventTemplate,
} from '../../../src/templates/createEventTemplate.js';

const meetup = vi.hoisted(() => ({
  getUserMembershipInfo: vi.fn(),
  getUserInfo: vi.fn(),
  getEvent: vi.fn(),
  createEvent: vi.fn(),
  closeEventRsvps: vi.fn(),
  editEvent: vi.fn(),
}));

const fakeCache = vi.hoisted(() => {
  const data = new Map<string, string>();
  return {
    data,
    exclusive_set: (key: string, value: string) => {
      if (data.has(key)) return Promise.resolve(false);
      data.set(key, value);
      return Promise.resolve(true);
    },
    get: (key: string) => Promise.resolve(data.get(key)),
    remove: (key: string) => {
      data.delete(key);
      return Promise.resolve();
    },
  };
});

vi.mock('../../../src/util/cache.js', () => ({
  ApplicationCache: () => Promise.resolve(fakeCache),
}));
vi.mock('../../../src/util/meetup.js', () => ({
  withMeetupClient: (
    _interaction: unknown,
    fn: (client: typeof meetup) => Promise<void>,
  ) => fn(meetup),
}));
// The real discordCommandWrapper runs, so the tests see the exact reply an
// organizer would get; only its staff-channel logging is stubbed.
vi.mock('../../../src/lib/helpers/discordLogger.js', () => ({
  logActivity: vi.fn().mockResolvedValue(undefined),
  logAlert: vi.fn().mockResolvedValue(undefined),
  logModeration: vi.fn().mockResolvedValue(undefined),
}));

// The request buttons' own behaviour is tested in tst/lib/hosts; here only
// which handler each button id reaches.
const requestHandlers = vi.hoisted(() => ({
  handleApprovePress: vi.fn().mockResolvedValue(undefined),
  handleApproveAnywayPress: vi.fn().mockResolvedValue(undefined),
}));
vi.mock(
  '../../../src/lib/hosts/discordRequests.js',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    ...requestHandlers,
  }),
);
const REQUEST_DEPS = vi.hoisted(() => ({
  made: 'for this client',
  resolve: vi.fn(),
  isLeadership: vi.fn(),
  viewerMeetupIds: vi.fn(),
}));
vi.mock('../../../src/web/host/hostServices.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  productionDiscordRequestDeps: () => REQUEST_DEPS,
}));

const TIP = 'Arrive 10 minutes early to greet people. 💡';

function requestContent({
  withTip,
  by = 'member-1',
}: {
  withTip: boolean;
  by?: string;
}) {
  return [
    `❗<@${by}> is requesting the creation of a new Meetup event.❗`,
    `**Meetup User ID**: 238429835`,
    `**Number of hosted events**: 3`,
    `**Event Date**: 2026-11-14`,
    `**Event Title**: Board Games at the Park`,
    ``,
    ...(withTip ? [`💡 **Host Tip**: ${TIP}`] : []),
    `Please reach out to us if you have any questions while setting up your event.`,
    `Organizers, please approve or deny below:`,
  ].join('\n');
}

function approveInteraction(content: string) {
  const messageEdit = vi
    .fn<(options: { content: string }) => Promise<void>>()
    .mockResolvedValue(undefined);
  const interaction = {
    client: {},
    user: {
      id: 'organizer-1',
      username: 'organizer',
      toString: () => '<@organizer-1>',
    },
    customId: 'approve',
    isButton: () => true,
    isChatInputCommand: () => false,
    reply: vi.fn().mockResolvedValue({ delete: vi.fn() }),
    editReply: vi
      .fn<(options: { content: string }) => Promise<void>>()
      .mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    message: {
      id: 'request-message-1',
      content,
      fetch: vi
        .fn()
        .mockResolvedValue({ id: 'request-message-1', edit: messageEdit }),
    },
  };
  return {
    interaction: interaction as unknown as ButtonInteraction,
    raw: interaction,
    messageEdit,
  };
}

function meetupGraphQLError(message: string) {
  return new ClientError(
    {
      status: 200,
      headers: new Headers(),
      body: '',
      errors: [new GraphQLError(message)],
    },
    { query: 'mutation' },
  );
}

describe('approving a guest-host event request', () => {
  const handler = new MeetupCreateEventCommands();

  beforeEach(() => {
    vi.clearAllMocks();
    fakeCache.data.clear();
    meetup.getUserMembershipInfo.mockResolvedValue({
      groupByUrlname: { membershipMetadata: { status: 'LEADER' } },
    });
    // The deleted template: what production has returned since 2026-10-25.
    meetup.getEvent.mockResolvedValue({ event: null });
    meetup.createEvent.mockResolvedValue({
      createEvent: {
        event: { id: '999', eventUrl: 'https://www.meetup.com/x/events/999/' },
      },
    });
    meetup.closeEventRsvps.mockResolvedValue({});
    meetup.editEvent.mockResolvedValue({});
    REQUEST_DEPS.resolve.mockResolvedValue({
      kind: 'host',
      meetupMemberId: '238429835',
      tier: 'regular',
    });
    REQUEST_DEPS.isLeadership.mockResolvedValue(true);
    REQUEST_DEPS.viewerMeetupIds.mockResolvedValue({
      linked: '9001',
      all: new Set(['9001']),
    });
  });

  describe('asks whether the host may host, as Approve on newer posts does', () => {
    const NEUTRAL =
      "This request can't be approved. Nothing was created on Meetup.";
    const press = async () => {
      const made = approveInteraction(requestContent({ withTip: false }));
      await handler.meetupRequestApproveEventHandler(made.interaction);
      return made;
    };
    const refusedWith = async (text: string) => {
      const { raw, messageEdit } = await press();
      expect(REQUEST_DEPS.resolve).toHaveBeenCalledWith({
        meetupMemberId: '238429835',
      });
      expect(meetup.createEvent).not.toHaveBeenCalled();
      // The post everyone in the channel can see stays as it was.
      expect(messageEdit).not.toHaveBeenCalled();
      expect(raw.followUp).toHaveBeenCalledTimes(1);
      expect(raw.followUp).toHaveBeenCalledWith({
        content: text,
        ephemeral: true,
      });
      expect(vi.mocked(logAlert)).not.toHaveBeenCalled();
      expect(vi.mocked(logActivity)).not.toHaveBeenCalled();
      expect(fakeCache.data.size).toBe(0);
    };
    const refused = (reason: string) =>
      REQUEST_DEPS.resolve.mockResolvedValue({ kind: 'refused', reason });

    it('answers a leader the same for someone banned', async () => {
      refused('banned');
      await refusedWith(
        "**Banned.** Their event can't be published while the ban is active, so nothing was approved.",
      );
    });

    it('asks about the Discord account on the post as well', async () => {
      refused('banned');
      const made = approveInteraction(
        requestContent({ withTip: false, by: '111111111111111111' }),
      );
      await handler.meetupRequestApproveEventHandler(made.interaction);
      expect(REQUEST_DEPS.resolve).toHaveBeenCalledWith({
        meetupMemberId: '238429835',
        alsoDiscordId: '111111111111111111',
      });
      expect(meetup.createEvent).not.toHaveBeenCalled();
    });

    it('gives no reason to an organizer outside Leadership, or when that is not known', async () => {
      refused('banned');
      REQUEST_DEPS.isLeadership.mockResolvedValue(false);
      await refusedWith(NEUTRAL);
      vi.clearAllMocks();
      REQUEST_DEPS.isLeadership.mockRejectedValue(new Error('discord down'));
      await refusedWith(NEUTRAL);
    });

    it('gives no reason to a leader whose own request it is, or may be', async () => {
      refused('banned');
      REQUEST_DEPS.viewerMeetupIds.mockResolvedValue({
        linked: '238429835',
        all: new Set(['238429835']),
      });
      await refusedWith(NEUTRAL);
      vi.clearAllMocks();
      REQUEST_DEPS.viewerMeetupIds.mockResolvedValue({
        linked: undefined,
        all: new Set(),
      });
      await refusedWith(NEUTRAL);
    });

    it('refuses the host blacklist too, without a reason', async () => {
      refused('blacklisted');
      await refusedWith(NEUTRAL);
    });

    it('creates nothing when it cannot be checked', async () => {
      REQUEST_DEPS.resolve.mockRejectedValue(new Error('db down'));
      await refusedWith(PUBLISH_FAILURES.tierUnknown);
    });

    it('still approves a first-time host', async () => {
      refused('not-a-host');
      await press();
      expect(meetup.createEvent).toHaveBeenCalledTimes(1);
    });
  });

  it('uses the in-code description when the request has no Host Tip', async () => {
    const { interaction } = approveInteraction(
      requestContent({ withTip: false }),
    );

    await handler.meetupRequestApproveEventHandler(interaction);

    expect(meetup.createEvent).toHaveBeenCalledWith({
      ...createEventTemplate,
      description: GUEST_HOST_EVENT_DESCRIPTION,
      title: '[Guest Host] Board Games at the Park',
      startDateTime: '2026-11-14T19:00',
      eventHosts: [238429835],
    });
  });

  it('puts the Host Tip above the in-code description', async () => {
    const { interaction } = approveInteraction(
      requestContent({ withTip: true }),
    );

    await handler.meetupRequestApproveEventHandler(interaction);

    expect(meetup.createEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        description: `💡 Host Tip: ${TIP}\n\n${GUEST_HOST_EVENT_DESCRIPTION}`,
      }),
    );
  });

  it('never looks up a Meetup template event', async () => {
    const { interaction } = approveInteraction(
      requestContent({ withTip: true }),
    );

    await handler.meetupRequestApproveEventHandler(interaction);

    expect(meetup.getEvent).not.toHaveBeenCalled();
  });

  it('keeps a real description in the code', () => {
    expect(GUEST_HOST_EVENT_DESCRIPTION.trim().length).toBeGreaterThan(0);
    expect(createEventTemplate.description).toBe(GUEST_HOST_EVENT_DESCRIPTION);
  });

  it('closes RSVPs, reapplies the RSVP settings and links the event', async () => {
    const { interaction, raw, messageEdit } = approveInteraction(
      requestContent({ withTip: false }),
    );

    await handler.meetupRequestApproveEventHandler(interaction);

    expect(meetup.closeEventRsvps).toHaveBeenCalledWith({ eventId: '999' });
    expect(meetup.editEvent).toHaveBeenCalledWith({
      eventId: '999',
      rsvpSettings: createEventTemplate.rsvpSettings,
    });
    expect(messageEdit.mock.calls[0][0].content).toContain(
      'Link to event: <https://www.meetup.com/x/events/999/>',
    );
    expect(raw.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: '✅ Event request approved!' }),
    );
  });

  it('tells the organizer plainly when Meetup refuses to create the event', async () => {
    meetup.createEvent.mockRejectedValue(
      new Error('GraphQL Error (Code: 500): {"response":{"errors":[...]}}'),
    );
    const { interaction, raw, messageEdit } = approveInteraction(
      requestContent({ withTip: false }),
    );

    await handler.meetupRequestApproveEventHandler(interaction);

    const reply = raw.editReply.mock.calls.at(-1)?.[0].content;
    expect(reply).toContain('Meetup did not create the event');
    expect(reply).toContain('nothing was created');
    expect(reply).not.toMatch(/TypeError|GraphQL Error|response/);
    expect(messageEdit).not.toHaveBeenCalled();
    expect(meetup.closeEventRsvps).not.toHaveBeenCalled();
    // Staff still get the raw cause in the alert channel.
    expect(vi.mocked(logAlert).mock.calls[0][1].description).toContain(
      'Meetup did not create the event',
    );
    // The lock is released so the request can be approved again.
    expect(fakeCache.data.size).toBe(0);
  });

  it('creates the event without a featured photo when Meetup rejects the photo', async () => {
    meetup.createEvent.mockRejectedValueOnce(
      meetupGraphQLError('Invalid featuredPhotoId: photo not found'),
    );
    const { interaction, raw } = approveInteraction(
      requestContent({ withTip: false }),
    );

    await handler.meetupRequestApproveEventHandler(interaction);

    expect(meetup.createEvent).toHaveBeenCalledTimes(2);
    const retried = meetup.createEvent.mock.calls[1][0] as Record<
      string,
      unknown
    >;
    expect(retried).not.toHaveProperty('featuredPhotoId');
    expect(retried.description).toBe(GUEST_HOST_EVENT_DESCRIPTION);
    expect(raw.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: '✅ Event request approved!' }),
    );
  });

  it('does not retry when Meetup fails for a reason other than the photo', async () => {
    meetup.createEvent.mockRejectedValue(meetupGraphQLError('Rate limited'));
    const { interaction } = approveInteraction(
      requestContent({ withTip: false }),
    );

    await handler.meetupRequestApproveEventHandler(interaction);

    expect(meetup.createEvent).toHaveBeenCalledTimes(1);
  });

  it('tells the organizer plainly when Meetup answers without an event', async () => {
    meetup.createEvent.mockResolvedValue({ createEvent: { event: null } });
    const { interaction, raw } = approveInteraction(
      requestContent({ withTip: false }),
    );

    await handler.meetupRequestApproveEventHandler(interaction);

    const reply = raw.editReply.mock.calls.at(-1)?.[0].content;
    expect(reply).toContain('Meetup did not create the event');
    expect(reply).not.toContain('TypeError');
    expect(reply).not.toMatch(/Cannot (read|destructure)/);
  });

  it('says the event exists when only the RSVP follow-up fails', async () => {
    meetup.closeEventRsvps.mockRejectedValue(new Error('boom'));
    const { interaction, raw } = approveInteraction(
      requestContent({ withTip: false }),
    );

    await handler.meetupRequestApproveEventHandler(interaction);

    const reply = raw.editReply.mock.calls.at(-1)?.[0].content;
    expect(reply).toContain('https://www.meetup.com/x/events/999/');
    expect(reply).toContain('RSVP');
  });

  it('refuses a request message it cannot read instead of creating a broken event', async () => {
    const { interaction, raw } = approveInteraction('something else entirely');

    await handler.meetupRequestApproveEventHandler(interaction);

    expect(meetup.createEvent).not.toHaveBeenCalled();
    const reply = raw.editReply.mock.calls.at(-1)?.[0].content;
    expect(reply).toContain("Couldn't read");
  });
});

function templateInteraction(roleIds: string[]) {
  const interaction = {
    client: {},
    commandName: 'meetup_recreate_event_template',
    isChatInputCommand: () => true,
    isButton: () => false,
    user: {
      id: 'leader-1',
      username: 'leader',
      toString: () => '<@leader-1>',
    },
    guild: {
      members: {
        fetch: vi.fn().mockResolvedValue({
          permissions: { has: () => false },
          roles: { cache: { has: (id: string) => roleIds.includes(id) } },
        }),
      },
    },
    reply: vi.fn().mockResolvedValue({ delete: vi.fn() }),
    editReply: vi
      .fn<(options: { content: string }) => Promise<void>>()
      .mockResolvedValue(undefined),
    followUp: vi
      .fn<(options: { content: string }) => Promise<void>>()
      .mockResolvedValue(undefined),
  };
  return {
    interaction: interaction as unknown as CommandInteraction,
    raw: interaction,
  };
}

describe('/meetup_recreate_event_template', () => {
  const handler = new MeetupCreateEventCommands();

  beforeEach(() => {
    vi.clearAllMocks();
    meetup.getUserMembershipInfo.mockResolvedValue({
      groupByUrlname: { membershipMetadata: { status: 'LEADER' } },
    });
    meetup.getUserInfo.mockResolvedValue({ self: { id: '182828976' } });
    meetup.createEvent.mockResolvedValue({
      createEvent: {
        event: { id: '555', eventUrl: 'https://www.meetup.com/x/events/555/' },
      },
    });
  });

  it('creates an unpublished copy of the guest-host template for hosts to copy', async () => {
    vi.useFakeTimers({
      now: new Date('2026-10-26T12:00:00Z'),
      toFake: ['Date'],
    });
    const { interaction, raw } = templateInteraction([SERVER_ROLES.leadership]);

    await handler.meetupRecreateEventTemplateHandler(interaction);
    vi.useRealTimers();

    expect(meetup.createEvent).toHaveBeenCalledWith({
      ...createEventTemplate,
      title: 'Organizer Event Template',
      description: GUEST_HOST_EVENT_DESCRIPTION,
      publishStatus: 'DRAFT',
      startDateTime: '2027-10-26T19:00',
      eventHosts: [182828976],
    });
    expect(meetup.closeEventRsvps).not.toHaveBeenCalled();
    expect(raw.followUp.mock.calls[0][0].content).toContain(
      'https://www.meetup.com/x/events/555/',
    );
  });

  it('lets moderators run it too', async () => {
    const { interaction } = templateInteraction([SERVER_ROLES.moderator]);

    await handler.meetupRecreateEventTemplateHandler(interaction);

    expect(meetup.createEvent).toHaveBeenCalled();
  });

  it('refuses members outside leadership and moderators', async () => {
    const { interaction, raw } = templateInteraction([SERVER_ROLES.organizer]);

    await handler.meetupRecreateEventTemplateHandler(interaction);

    expect(meetup.createEvent).not.toHaveBeenCalled();
    expect(raw.editReply.mock.calls.at(-1)?.[0].content).toContain(
      'Leadership',
    );
  });

  it('refuses when the Meetup account is not an organizer of the group', async () => {
    meetup.getUserMembershipInfo.mockResolvedValue({
      groupByUrlname: { membershipMetadata: { status: 'MEMBER' } },
    });
    const { interaction } = templateInteraction([SERVER_ROLES.leadership]);

    await handler.meetupRecreateEventTemplateHandler(interaction);

    expect(meetup.createEvent).not.toHaveBeenCalled();
  });

  it('recreates the template without a featured photo when Meetup rejects the photo', async () => {
    meetup.createEvent.mockRejectedValueOnce(
      meetupGraphQLError('Photo 503707686 does not exist'),
    );
    const { interaction } = templateInteraction([SERVER_ROLES.leadership]);

    await handler.meetupRecreateEventTemplateHandler(interaction);

    expect(meetup.createEvent).toHaveBeenCalledTimes(2);
    expect(meetup.createEvent.mock.calls[1][0]).not.toHaveProperty(
      'featuredPhotoId',
    );
  });

  it('tells the leader plainly when Meetup refuses to create it', async () => {
    meetup.createEvent.mockRejectedValue(
      new Error('GraphQL Error (Code: 500)'),
    );
    const { interaction, raw } = templateInteraction([SERVER_ROLES.leadership]);

    await handler.meetupRecreateEventTemplateHandler(interaction);

    const reply = raw.editReply.mock.calls.at(-1)?.[0].content;
    expect(reply).toContain('Meetup did not create the template');
    expect(reply).not.toContain('GraphQL Error');
  });
});

describe('the request buttons reach their handlers', () => {
  const handler = new MeetupCreateEventCommands();
  const buttonIds = () =>
    MetadataStorage.instance.buttonComponents
      .filter((b) => b.classRef === MeetupCreateEventCommands)
      .map((b) => ({ id: b.id, method: b.key }));

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Approve anyway answers to its own id and calls its own handler', async () => {
    expect(buttonIds()).toContainEqual({
      id: APPROVE_ANYWAY_ID_PATTERN,
      method: 'requestApproveAnywayHandler',
    });
    expect(buttonIds()).toContainEqual({
      id: APPROVE_ID_PATTERN,
      method: 'requestApproveHandler',
    });
    const { interaction } = approveInteraction('');
    Object.assign(interaction, { customId: 'request-approve-anyway:17:2' });
    await handler.requestApproveAnywayHandler(interaction);
    expect(requestHandlers.handleApproveAnywayPress).toHaveBeenCalledWith(
      REQUEST_DEPS,
      interaction,
    );
    expect(requestHandlers.handleApprovePress).not.toHaveBeenCalled();
  });

  it('Approve still calls the handler that may warn', async () => {
    const { interaction } = approveInteraction('');
    Object.assign(interaction, { customId: 'request-approve:17' });
    await handler.requestApproveHandler(interaction);
    expect(requestHandlers.handleApprovePress).toHaveBeenCalledWith(
      REQUEST_DEPS,
      interaction,
    );
    expect(requestHandlers.handleApproveAnywayPress).not.toHaveBeenCalled();
  });
});
