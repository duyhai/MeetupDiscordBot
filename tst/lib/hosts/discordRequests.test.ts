import {
  ButtonInteraction,
  CommandInteraction,
  ModalSubmitInteraction,
} from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

import { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import { MAX_PENDING } from '../../../src/lib/hosts/eventRequest.js';
import {
  DiscordRequestDeps,
  UNLINKED_NUDGE,
  handleApproveAnywayPress,
  handleApprovePress,
  handleDenySubmit,
  handleRequestCommand,
  showDenyModal,
} from '../../../src/lib/hosts/discordRequests.js';
import {
  APPROVE_ANYWAY_ID,
  APPROVE_ANYWAY_ID_PATTERN,
  APPROVE_ID_PATTERN,
  DENY_ID_PATTERN,
} from '../../../src/lib/hosts/requestPost.js';
import { logActivity } from '../../../src/lib/helpers/discordLogger.js';
import { discordCommandWrapper } from '../../../src/util/discord.js';
import { PublishOutcome } from '../../../src/lib/hosts/publishRequest.js';
import { DecisionOutcome } from '../../../src/lib/hosts/requestDecision.js';
import {
  EventRequest,
  NewEventRequest,
} from '../../../src/lib/repositories/postgresEventRequestRepository.js';
import { GUEST_HOST_EVENT_DESCRIPTION } from '../../../src/templates/createEventTemplate.js';
import type { Standing } from '../../../src/lib/hosts/standing.js';
import { eventRequestRow } from '../../web/routes/pageFakes.js';

// The real wrapper runs in one test below; only its staff-channel line is stubbed.
vi.mock(
  '../../../src/lib/helpers/discordLogger.js',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    logActivity: vi.fn().mockResolvedValue(true),
    logAlert: vi.fn().mockResolvedValue(true),
  }),
);

// Tuesday 2026-11-03, 10:00 Pacific.
const NOW = new Date('2026-11-03T18:00:00Z');
const DISCORD = '123456789012345678';
const LEADER = '223456789012345678';
const MEETUP = '4242';
const INTERACTION = '987654321098765432';
const ORIGIN = 'https://meetup-discord-bot.herokuapp.com';
const SENT = { id: '9'.repeat(18), channelId: '8'.repeat(18) };

const HOST: HostResolution = {
  kind: 'host',
  meetupMemberId: MEETUP,
  discordUserId: DISCORD,
  tier: 'regular',
  hostedCount: 3,
};

function memoryStore(seed: EventRequest[] = []) {
  const rows = [...seed];
  return {
    rows,
    create: vi.fn(
      async (input: NewEventRequest, options?: { maxPending?: number }) => {
        await Promise.resolve();
        if (
          options?.maxPending !== undefined &&
          rows.filter(
            (r) =>
              r.meetupMemberId === input.meetupMemberId &&
              r.status === 'pending',
          ).length >= options.maxPending
        ) {
          return 'full' as const;
        }
        if (
          rows.some(
            (r) =>
              r.meetupMemberId === input.meetupMemberId &&
              r.submitToken === input.submitToken,
          )
        ) {
          return undefined;
        }
        const row: EventRequest = {
          ...input,
          id: String(rows.length + 1),
          source: input.source ?? 'web',
          discordPost: null,
          status: 'pending',
          denyReason: null,
          failure: null,
          decidedBy: null,
          decidedAt: null,
          meetupEventId: null,
          eventUrl: null,
          version: 1,
          createdAt: NOW,
          updatedAt: NOW,
        };
        rows.push(row);
        return row;
      },
    ),
    findBySubmitToken: vi.fn(async (member: string, token: string) => {
      await Promise.resolve();
      return rows.find(
        (r) => r.meetupMemberId === member && r.submitToken === token,
      );
    }),
    countPending: vi.fn(async (member: string) => {
      await Promise.resolve();
      return rows.filter(
        (r) => r.meetupMemberId === member && r.status === 'pending',
      ).length;
    }),
    get: vi.fn(async (id: string) => {
      await Promise.resolve();
      return rows.find((r) => r.id === id);
    }),
    setDiscordPost: vi.fn(async (id: string, c: string, m: string) => {
      await Promise.resolve();
      const row = rows.find((r) => r.id === id);
      if (row) {
        row.discordPost = { channelId: c, messageId: m };
      }
      return row;
    }),
  };
}

function setup(
  options: {
    resolution?: HostResolution;
    rows?: EventRequest[];
    decide?: (calls: number) => DecisionOutcome;
    /** The presser is in Leadership; an Error: the check fails; 'never': it hangs. Default: not. */
    leader?: boolean | Error | 'never';
    /** The New host read; an Error: it cannot be read. Default: not new. */
    newHost?: 'new' | 'not-new' | 'off' | Error;
    /** Banned or suspended; an Error: it cannot be read; 'never': it hangs. Default: neither. */
    standing?: Standing | Error | 'never';
    /** The presser's linked Meetup id; null: none; an Error: it cannot be read. */
    linked?: string | null | Error;
    /** Meetup ids the presser sent requests as. */
    sentAs?: string[];
  } = {},
) {
  const store = memoryStore(options.rows);
  let decisions = 0;
  const decide = vi.fn(async (): Promise<DecisionOutcome> => {
    decisions += 1;
    return (
      options.decide?.(decisions) ?? {
        code: 'published',
        request: eventRequestRow({ status: 'published' }),
      }
    );
  });
  const alert = vi.fn().mockResolvedValue(true);
  const mirror = vi.fn(async (_request: EventRequest) => undefined);
  const publish = vi.fn(async (id: string): Promise<PublishOutcome> => ({
    code: 'published',
    request: {
      ...(store.rows.find((r) => r.id === id) ?? eventRequestRow()),
      status: 'published',
      decidedBy: MEETUP,
      eventUrl: 'https://www.meetup.com/x/events/9/',
    },
  }));
  const isLeadership = vi.fn(async (_discordUserId: string) => {
    if (options.leader instanceof Error) {
      throw options.leader;
    }
    if (options.leader === 'never') {
      return new Promise<boolean>(() => undefined);
    }
    return options.leader ?? false;
  });
  const newHost = vi.fn(async (_meetupMemberId: string) => {
    if (options.newHost instanceof Error) {
      throw options.newHost;
    }
    return options.newHost ?? 'not-new';
  });
  const standing = vi.fn(async (_request: unknown) => {
    if (options.standing instanceof Error) {
      throw options.standing;
    }
    if (options.standing === 'never') {
      return new Promise<Standing>(() => undefined);
    }
    return options.standing ?? { banned: false };
  });
  const viewerMeetupIds = vi.fn(async (_discordUserId: string) => {
    const { linked = '9001', sentAs = [] } = options;
    if (linked instanceof Error) {
      throw linked;
    }
    return {
      linked: linked ?? undefined,
      all: new Set(linked === null ? sentAs : [linked, ...sentAs]),
    };
  });
  const deps: DiscordRequestDeps = {
    isLeadership,
    leadershipDeadlineMs: 20,
    newHost,
    standing,
    viewerMeetupIds,
    standingDeadlineMs: 20,
    now: () => NOW,
    resolve: vi.fn(async () => options.resolution ?? HOST),
    store: async () => store,
    pastHostedCount: async () => 3,
    publish,
    decide,
    tip: () => 'Start small',
    alert,
    origin: ORIGIN,
    mirror,
  };
  return {
    deps,
    store,
    decide,
    alert,
    publish,
    mirror,
    isLeadership,
    standing,
    newHost,
  };
}

type Payload = Record<string, unknown>;
const mockFn = <R>(value: R) =>
  vi.fn<(payload: Payload) => Promise<R>>(async () => value);

function commandInteraction() {
  const followUp = mockFn(SENT);
  const editReply = mockFn(undefined);
  const raw = {
    id: INTERACTION,
    user: { id: DISCORD, username: 'dee', toString: () => `<@${DISCORD}>` },
    followUp,
    editReply,
    client: {},
  };
  return {
    interaction: raw as unknown as CommandInteraction,
    followUp,
    editReply,
  };
}

const GOOD = { year: 2026, month: 11, day: 20, title: 'Board game night' };

describe('/meetup_request_event → the shared request row', () => {
  it('creates the row with the website defaults, tagged as a Discord request', async () => {
    const { deps, store } = setup();
    const { interaction, followUp } = commandInteraction();
    await handleRequestCommand(deps, interaction, GOOD);
    const row = store.rows[0];
    expect(row).toMatchObject({
      meetupMemberId: MEETUP,
      discordUserId: DISCORD,
      hostName: 'dee',
      tier: 'regular',
      kind: 'fresh',
      source: 'discord',
      submitToken: INTERACTION,
      title: 'Board game night',
      startLocal: '2026-11-20T19:00',
      duration: 'PT2H',
      rsvpLimit: 12,
      guestLimit: 1,
    });
    expect(row.description.startsWith('💡 Host Tip: Start small 💡\n\n')).toBe(
      true,
    );
    expect(row.description.endsWith(GUEST_HOST_EVENT_DESCRIPTION)).toBe(true);
    // The public post, in this channel, with the request's buttons.
    const payload = followUp.mock.calls[0]?.[0] as unknown as {
      content: string;
      components: { toJSON: () => { components: { custom_id: string }[] } }[];
      allowedMentions: unknown;
    };
    expect(payload.content).toContain('**Event Title**: Board game night');
    expect(payload.content).toContain('**Request**: #1');
    // No raw addresses in the channel: the Dashboard button carries one.
    expect(payload.content).not.toMatch(/https?:\/\//);
    expect(
      payload.components[0].toJSON().components.map((c) => c.custom_id),
    ).toEqual(['request-approve:1', 'request-deny:1', undefined]);
    expect(
      (payload.components[0].toJSON().components[2] as { url?: string }).url,
    ).toBe(`${ORIGIN}/requests/1`);
    expect(payload.allowedMentions).toEqual({ parse: [] });
    expect(row.discordPost).toEqual({
      channelId: SENT.channelId,
      messageId: SENT.id,
    });
  });

  it('uses the hosted count resolveHost already read, so there is no second organizer read', async () => {
    const { deps } = setup();
    const pastHostedCount = vi.fn(async () => 7);
    const { interaction, followUp } = commandInteraction();
    await handleRequestCommand({ ...deps, pastHostedCount }, interaction, GOOD);
    expect(pastHostedCount).not.toHaveBeenCalled();
    expect(
      (followUp.mock.calls[0]?.[0] as { content: string }).content,
    ).toContain('**Number of hosted events**: 3');
  });

  it("a Community Host's publish alerts with host, when and title", async () => {
    const { deps, alert } = setup({
      resolution: { ...HOST, tier: 'promoted' },
    });
    const { interaction } = commandInteraction();
    await handleRequestCommand(deps, interaction, GOOD);
    const text = JSON.stringify(alert.mock.calls[0][0]);
    expect(text).toContain('Community Host published an event');
    expect(text).toContain('Board game night');
    expect(text).toContain('dee');
  });

  it('alerts leadership once, plainly', async () => {
    const { deps, alert } = setup();
    const { interaction } = commandInteraction();
    await handleRequestCommand(deps, interaction, GOOD);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(alert.mock.calls[0][0])).toContain(
      'New host event request',
    );
    expect(JSON.stringify(alert.mock.calls[0][0])).not.toContain('<@');
  });

  it('gives an unlinked member the link button instead of failing', async () => {
    const { deps, store } = setup({
      resolution: { kind: 'refused', reason: 'not-linked' },
    });
    const { interaction, editReply } = commandInteraction();
    await handleRequestCommand(deps, interaction, GOOD);
    expect(store.create).not.toHaveBeenCalled();
    const reply = editReply.mock.calls[0]?.[0] as unknown as {
      content: string;
      components: unknown[];
    };
    expect(reply.content).toBe(UNLINKED_NUDGE);
    // The button is on the reply itself.
    expect(JSON.stringify(reply.components)).toContain('sync_meetup_account');
  });

  it.each(['blacklisted', 'banned'] as const)(
    'refuses a %s member with no row and no nudge',
    async (reason) => {
      const { deps, store } = setup({
        resolution: { kind: 'refused', reason, linked: true },
      });
      const { interaction } = commandInteraction();
      await expect(
        handleRequestCommand(deps, interaction, GOOD),
      ).rejects.toThrow(/cannot request/);
      expect(store.create).not.toHaveBeenCalled();
    },
  );

  it('lets a first-time host (no role, no events) request as a regular host', async () => {
    const { deps, store } = setup({
      resolution: {
        kind: 'member',
        meetupMemberId: MEETUP,
        discordUserId: DISCORD,
      },
    });
    const { interaction } = commandInteraction();
    await handleRequestCommand(deps, interaction, GOOD);
    expect(store.rows[0]).toMatchObject({ tier: 'regular', source: 'discord' });
  });

  it("applies the website's date rules", async () => {
    const { deps, store } = setup();
    const { interaction } = commandInteraction();
    await expect(
      handleRequestCommand(deps, interaction, { ...GOOD, day: 3 }),
    ).rejects.toThrow('Pick a date from tomorrow on.');
    await expect(
      handleRequestCommand(deps, interaction, { ...GOOD, month: 2, day: 30 }),
    ).rejects.toThrow('Pick a date.');
    await expect(
      handleRequestCommand(deps, interaction, { ...GOOD, year: 2028 }),
    ).rejects.toThrow('within the next 365 days');
    expect(store.create).not.toHaveBeenCalled();
  });

  it('counts the cap again under the per-host lock when creating', async () => {
    const { deps, store } = setup();
    // The pre-check saw room; another request landed before the insert.
    store.countPending.mockResolvedValueOnce(0);
    store.create.mockResolvedValueOnce('full');
    const { interaction } = commandInteraction();
    await expect(handleRequestCommand(deps, interaction, GOOD)).rejects.toThrow(
      `${MAX_PENDING} requests waiting`,
    );
    expect(store.create).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'discord' }),
      { maxPending: MAX_PENDING },
    );
  });

  it('stops at the pending cap', async () => {
    const { deps, store } = setup({
      rows: Array.from({ length: MAX_PENDING }, (_, i) =>
        eventRequestRow({
          id: String(i + 1),
          meetupMemberId: MEETUP,
          submitToken: `t${i}`.padEnd(16, 'x'),
        }),
      ),
    });
    const { interaction } = commandInteraction();
    await expect(handleRequestCommand(deps, interaction, GOOD)).rejects.toThrow(
      `${MAX_PENDING} requests waiting`,
    );
    expect(store.create).not.toHaveBeenCalled();
  });

  it('a retried interaction makes one request and points at it', async () => {
    const { deps, store } = setup();
    const first = commandInteraction();
    await handleRequestCommand(deps, first.interaction, GOOD);
    const second = commandInteraction();
    await handleRequestCommand(deps, second.interaction, GOOD);
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(second.followUp).not.toHaveBeenCalled();
    const reply = second.editReply.mock.calls[0]?.[0] as unknown as {
      content: string;
    };
    expect(reply.content).toContain('already');
    expect(reply.content).toContain(`${ORIGIN}/host/requests/1`);
  });

  it("a Community Host's request is published at once and posted without live buttons", async () => {
    const { deps, store, publish } = setup({
      resolution: { ...HOST, tier: 'promoted' },
    });
    const { interaction, followUp } = commandInteraction();
    await handleRequestCommand(deps, interaction, GOOD);
    expect(store.rows[0].tier).toBe('promoted');
    expect(publish).toHaveBeenCalledWith('1', 1, MEETUP);
    const payload = followUp.mock.calls[0]?.[0] as unknown as {
      content: string;
      components: { toJSON: () => { components: { disabled?: boolean }[] } }[];
    };
    expect(payload.content).toContain('✅ Published by dee.');
    // Approve and Deny disabled; the Dashboard link stays live.
    expect(
      payload.components[0].toJSON().components.map((c) => c.disabled ?? false),
    ).toEqual([true, true, false]);
  });
});

function buttonInteraction(customId: string) {
  const followUp = mockFn(undefined);
  const showModal = mockFn(undefined);
  const raw = {
    customId,
    user: { id: LEADER, username: 'lead', toString: () => `<@${LEADER}>` },
    followUp,
    showModal,
    client: {},
  };
  return {
    interaction: raw as unknown as ButtonInteraction,
    followUp,
    showModal,
  };
}

const replyText = (followUp: ReturnType<typeof mockFn<undefined>>) =>
  (followUp.mock.calls.at(-1)?.[0] as { content: string }).content;

describe('Approve button', () => {
  it('decides through the shared service at the version it read', async () => {
    const { deps, decide } = setup({
      rows: [eventRequestRow({ id: '17', version: 2 })],
    });
    const { interaction, followUp } = buttonInteraction('request-approve:17');
    await handleApprovePress(deps, interaction);
    expect(decide).toHaveBeenCalledWith({
      id: '17',
      version: 2,
      actor: LEADER,
      action: 'approve',
    });
    expect(replyText(followUp)).toContain('Approved and published');
    expect(
      (followUp.mock.calls[0]?.[0] as { ephemeral: boolean }).ephemeral,
    ).toBe(true);
  });

  it('a second press on the same version is stale', async () => {
    const { deps, decide } = setup({
      rows: [eventRequestRow({ id: '17' })],
      decide: (n) => {
        if (n === 1) {
          return { code: 'published', request: eventRequestRow() };
        }
        return { code: 'stale' };
      },
    });
    const first = buttonInteraction('request-approve:17');
    const second = buttonInteraction('request-approve:17');
    await handleApprovePress(deps, first.interaction);
    await handleApprovePress(deps, second.interaction);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(replyText(second.followUp)).toContain(
      'Someone just acted on this request',
    );
  });

  it('a stale press still brings the post up to date', async () => {
    const decidedRow = eventRequestRow({
      id: '17',
      status: 'denied',
      version: 2,
      decidedBy: LEADER,
      denyReason: 'No',
    });
    const { deps, mirror } = setup({
      rows: [decidedRow],
      decide: () => ({ code: 'stale' }),
    });
    await handleApprovePress(
      deps,
      buttonInteraction('request-approve:17').interaction,
    );
    expect(mirror).toHaveBeenCalledTimes(1);
    expect(mirror.mock.calls[0]?.[0]).toMatchObject({
      id: '17',
      status: 'denied',
    });
  });

  it('a store blip after a stale reply does not fail the press', async () => {
    const { deps, store, mirror } = setup({
      rows: [eventRequestRow({ id: '17' })],
      decide: () => ({ code: 'stale' }),
    });
    store.get.mockResolvedValueOnce(eventRequestRow({ id: '17' }));
    store.get.mockRejectedValueOnce(new Error('db down'));
    const { interaction, followUp } = buttonInteraction('request-approve:17');
    await expect(
      handleApprovePress(deps, interaction),
    ).resolves.toBeUndefined();
    expect(replyText(followUp)).toContain('Someone just acted');
    expect(mirror).not.toHaveBeenCalled();
  });

  it('refuses to approve a request whose start has passed, without touching it', async () => {
    const { deps, decide } = setup({
      rows: [eventRequestRow({ id: '17', startLocal: '2026-11-01T19:00' })],
    });
    const { interaction, followUp } = buttonInteraction('request-approve:17');
    await handleApprovePress(deps, interaction);
    expect(decide).not.toHaveBeenCalled();
    expect(replyText(followUp)).toContain('start time has passed');
  });

  it('points a deny of a request whose event exists at the website', async () => {
    const { deps } = setup({
      rows: [eventRequestRow({ id: '17' })],
      decide: () => ({ code: 'deny-event-exists' }),
    });
    const { interaction, followUp } = buttonInteraction('request-approve:17');
    await handleApprovePress(deps, interaction);
    expect(replyText(followUp)).toContain(`${ORIGIN}/dashboard/hosts/requests`);
    expect(replyText(followUp)).not.toMatch(/^.*Retry to finish/);
  });

  it('tells a non-leader plainly', async () => {
    const { deps } = setup({
      rows: [eventRequestRow({ id: '17' })],
      decide: () => ({ code: 'not-leadership' }),
    });
    const { interaction, followUp } = buttonInteraction('request-approve:17');
    await handleApprovePress(deps, interaction);
    expect(replyText(followUp)).toContain('Only the 1.5 Leadership Team');
  });

  it('refuses an unknown request or a foreign custom id', async () => {
    const { deps, decide } = setup({ rows: [] });
    await expect(
      handleApprovePress(
        deps,
        buttonInteraction('request-approve:17').interaction,
      ),
    ).rejects.toThrow(/no longer exists/);
    await expect(
      handleApprovePress(deps, buttonInteraction('approve').interaction),
    ).rejects.toThrow();
    expect(decide).not.toHaveBeenCalled();
  });

  it('points at the website when the publish failed', async () => {
    const { deps } = setup({
      rows: [eventRequestRow({ id: '17' })],
      decide: () => ({
        code: 'failed',
        request: eventRequestRow({ status: 'failed' }),
      }),
    });
    const { interaction, followUp } = buttonInteraction('request-approve:17');
    await handleApprovePress(deps, interaction);
    expect(replyText(followUp)).toContain(`${ORIGIN}/dashboard/hosts/requests`);
  });
});

describe('Approve on a new host', () => {
  type Warning = {
    content: string;
    ephemeral: boolean;
    allowedMentions: unknown;
    components: {
      toJSON: () => {
        components: { custom_id?: string; url?: string; label: string }[];
      };
    }[];
  };
  const NEW =
    '**This is a new host.** Read what their co-hosts said before you approve.';
  const UNREAD =
    "We can't check whether this is a new host right now. Look at the request before you approve.";
  const press = async (options: Parameters<typeof setup>[0]) => {
    const made = setup({
      rows: [eventRequestRow({ id: '17', version: 2 })],
      ...options,
    });
    const { interaction, followUp } = buttonInteraction('request-approve:17');
    await handleApprovePress(made.deps, interaction);
    const sent = followUp.mock.calls.map((c) => c[0] as unknown as Warning);
    return { ...made, followUp, sent };
  };

  it('gives Approve anyway an id no other request button answers to', () => {
    const anyway = APPROVE_ANYWAY_ID('17', 2);
    expect(anyway).toBe('request-approve-anyway:17:2');
    expect(APPROVE_ANYWAY_ID_PATTERN.test(anyway)).toBe(true);
    expect(APPROVE_ID_PATTERN.test(anyway)).toBe(false);
    expect(DENY_ID_PATTERN.test(anyway)).toBe(false);
    expect(APPROVE_ANYWAY_ID_PATTERN.test('request-approve:17')).toBe(false);
    expect(APPROVE_ANYWAY_ID_PATTERN.test(`${anyway}0000000000`)).toBe(false);
  });

  it('warns a leader and decides nothing', async () => {
    const { decide, sent, newHost, mirror } = await press({
      leader: true,
      newHost: 'new',
    });
    expect(decide).not.toHaveBeenCalled();
    expect(mirror).not.toHaveBeenCalled();
    expect(newHost).toHaveBeenCalledWith('4242');
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toBe(NEW);
    expect(sent[0].ephemeral).toBe(true);
    expect(sent[0].allowedMentions).toEqual({ parse: [] });
    expect(sent[0].components[0].toJSON().components).toMatchObject([
      { label: 'Open the request', url: `${ORIGIN}/requests/17` },
      { label: 'Approve anyway', custom_id: 'request-approve-anyway:17:2' },
    ]);
  });

  it('approves with the version the warning was made for', async () => {
    const { deps, decide } = setup({
      rows: [eventRequestRow({ id: '17', version: 2 })],
      leader: true,
      newHost: 'new',
    });
    const { interaction, followUp } = buttonInteraction(
      'request-approve-anyway:17:2',
    );
    await handleApproveAnywayPress(deps, interaction);
    expect(decide).toHaveBeenCalledWith({
      id: '17',
      version: 2,
      actor: LEADER,
      action: 'approve',
    });
    expect(replyText(followUp)).toContain('Approved and published');
    expect(followUp).toHaveBeenCalledTimes(1);
  });

  it('a request changed since the warning gets the usual stale text', async () => {
    // The real service compares versions; this one answers as it would.
    const { deps, decide, mirror, newHost } = setup({
      rows: [eventRequestRow({ id: '17', version: 3 })],
      leader: true,
      newHost: 'new',
      decide: () => ({ code: 'stale' }),
    });
    const { interaction, followUp } = buttonInteraction(
      'request-approve-anyway:17:2',
    );
    await handleApproveAnywayPress(deps, interaction);
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({ id: '17', version: 2 }),
    );
    expect(replyText(followUp)).toBe(
      'Someone just acted on this request. Nothing was changed.',
    );
    expect(mirror).toHaveBeenCalledTimes(1);
    // No second warning.
    expect(newHost).not.toHaveBeenCalled();
  });

  it('Approve anyway still refuses a start that has passed, and a foreign id', async () => {
    const { deps, decide } = setup({
      rows: [eventRequestRow({ id: '17', startLocal: '2026-11-01T19:00' })],
      leader: true,
    });
    const { interaction, followUp } = buttonInteraction(
      'request-approve-anyway:17:1',
    );
    await handleApproveAnywayPress(deps, interaction);
    expect(replyText(followUp)).toContain('start time has passed');
    await expect(
      handleApproveAnywayPress(
        deps,
        buttonInteraction('request-approve-anyway:17:x').interaction,
      ),
    ).rejects.toThrow('This button does not belong to a request.');
    await expect(
      handleApproveAnywayPress(
        deps,
        buttonInteraction('request-approve-anyway:99:1').interaction,
      ),
    ).rejects.toThrow(/no longer exists/);
    expect(decide).not.toHaveBeenCalled();
  });

  it('never tells someone outside Leadership that this is a new host', async () => {
    const { decide, sent, newHost } = await press({
      leader: false,
      newHost: 'new',
      decide: () => ({ code: 'not-leadership' }),
    });
    // Not even read; the shared service refuses them as before.
    expect(newHost).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toContain('Only the 1.5 Leadership Team');
    expect(JSON.stringify(sent)).not.toMatch(/new host/i);
    expect(sent[0].components).toBeUndefined();
  });

  it.each([
    ['fails', new Error('discord down')],
    ['never answers', 'never' as const],
  ])(
    'stops, and approves nothing, when the Leadership check %s',
    async (_what, leader) => {
      // The service's own check could succeed a moment later: a leader
      // would approve a new host with no warning. So it is never reached.
      const { decide, sent, newHost, mirror } = await press({
        leader,
        newHost: 'new',
      });
      expect(decide).not.toHaveBeenCalled();
      expect(newHost).not.toHaveBeenCalled();
      expect(mirror).not.toHaveBeenCalled();
      expect(sent).toHaveLength(1);
      expect(sent[0].content).toBe(
        'Discord could not be reached to check your role. Nothing was changed; try again in a minute.',
      );
      expect(sent[0].ephemeral).toBe(true);
      expect(sent[0].components).toBeUndefined();
      expect(JSON.stringify(sent)).not.toMatch(/new host/i);
    },
  );

  it('writes no activity line for a warning; a failed Leadership check keeps the usual one', async () => {
    const wrapped = async (leader: true | Error) => {
      vi.mocked(logActivity).mockClear();
      const { deps } = setup({
        rows: [eventRequestRow({ id: '17' })],
        leader,
        newHost: 'new',
      });
      const { interaction } = buttonInteraction('request-approve:17');
      Object.assign(interaction, {
        reply: vi.fn().mockResolvedValue({ delete: vi.fn() }),
        editReply: vi.fn().mockResolvedValue(undefined),
        isButton: () => true,
        isChatInputCommand: () => false,
      });
      await discordCommandWrapper(interaction, () =>
        handleApprovePress(deps, interaction),
      );
      return vi.mocked(logActivity).mock.calls.length;
    };
    expect(await wrapped(true)).toBe(0);
    // The control: this harness does see a line when one is written.
    expect(await wrapped(new Error('discord down'))).toBe(1);
  });

  it.each([
    ['someone who is not a new host', 'not-new' as const, {}],
    ['the feature being off', 'off' as const, {}],
    ['a Community Host', 'new' as const, { tier: 'promoted' as const }],
  ])('approves at once for %s', async (_what, newHost, row) => {
    const { decide, sent } = await press({
      rows: [eventRequestRow({ id: '17', version: 2, ...row })],
      leader: true,
      newHost,
    });
    expect(decide).toHaveBeenCalledWith({
      id: '17',
      version: 2,
      actor: LEADER,
      action: 'approve',
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toContain('Approved and published');
  });

  it('does not read the record for a Community Host or a request that is not waiting', async () => {
    const promoted = await press({
      rows: [eventRequestRow({ id: '17', tier: 'promoted' })],
      leader: true,
      newHost: 'new',
    });
    expect(promoted.newHost).not.toHaveBeenCalled();
    const decided = await press({
      rows: [eventRequestRow({ id: '17', status: 'denied' })],
      leader: true,
      newHost: 'new',
      decide: () => ({ code: 'stale' }),
    });
    expect(decided.newHost).not.toHaveBeenCalled();
    expect(decided.decide).toHaveBeenCalledTimes(1);
    const passed = await press({
      rows: [eventRequestRow({ id: '17', startLocal: '2026-11-01T19:00' })],
      leader: true,
      newHost: 'new',
    });
    expect(passed.newHost).not.toHaveBeenCalled();
    expect(passed.sent[0].content).toContain('start time has passed');
  });

  it('warns when the record cannot be read', async () => {
    const { decide, sent } = await press({
      leader: true,
      newHost: new Error('snapshot too old'),
    });
    expect(decide).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toBe(UNREAD);
    expect(sent[0].ephemeral).toBe(true);
    expect(sent[0].components[0].toJSON().components).toMatchObject([
      { url: `${ORIGIN}/requests/17` },
      { custom_id: 'request-approve-anyway:17:2' },
    ]);
  });

  describe('from someone banned or suspended', () => {
    const LOOK = 'Look at the request before you approve.';
    const REFUSED =
      "Their event can't be published while the ban is active, so nothing was approved.";
    const until = { banned: false, suspendedUntil: '2027-01-12' };

    it.each<[string, Standing | Error | 'never', string]>([
      ['suspended', until, `**Suspended until Jan 12, 2027.** ${LOOK}`],
      [
        'not known, the read failed',
        new Error('db down'),
        `We can't check whether this person is banned or suspended right now. ${LOOK}`,
      ],
      [
        'not known, the read hangs',
        'never',
        `We can't check whether this person is banned or suspended right now. ${LOOK}`,
      ],
    ])(
      'warns a leader privately, and decides nothing: %s',
      async (_what, standing, text) => {
        const { decide, sent, mirror, ...made } = await press({
          rows: [
            eventRequestRow({
              id: '17',
              version: 2,
              discordUserId: '323456789012345678',
            }),
          ],
          leader: true,
          standing,
        });
        expect(made.standing).toHaveBeenCalledWith(
          expect.objectContaining({
            meetupMemberId: '4242',
            discordUserId: '323456789012345678',
          }),
        );
        expect(decide).not.toHaveBeenCalled();
        // The post everyone in the channel can see stays as it was.
        expect(mirror).not.toHaveBeenCalled();
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
          content: text,
          ephemeral: true,
          allowedMentions: { parse: [] },
        });
        expect(sent[0].components[0].toJSON().components).toMatchObject([
          { label: 'Open the request', url: `${ORIGIN}/requests/17` },
          { label: 'Approve anyway', custom_id: 'request-approve-anyway:17:2' },
        ]);
      },
    );

    // Publishing refuses someone banned, so nothing may say it could go on.
    it.each<[string, Standing, 'new' | 'not-new', string]>([
      ['banned', { banned: true }, 'not-new', `**Banned.** ${REFUSED}`],
      [
        'banned and suspended',
        { ...until, banned: true },
        'not-new',
        `**Banned. Suspended until Jan 12, 2027.** ${REFUSED}`,
      ],
      ['banned, a new host', { banned: true }, 'new', `**Banned.** ${REFUSED}`],
    ])(
      'does not offer Approve anyway to someone %s',
      async (_what, standing, newHost, text) => {
        const { decide, sent, mirror } = await press({
          leader: true,
          newHost,
          standing,
        });
        expect(decide).not.toHaveBeenCalled();
        expect(mirror).not.toHaveBeenCalled();
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
          content: text,
          ephemeral: true,
          allowedMentions: { parse: [] },
        });
        expect(sent[0].components[0].toJSON().components).toMatchObject([
          { label: 'Open the request', url: `${ORIGIN}/requests/17` },
        ]);
        expect(sent[0].components[0].toJSON().components).toHaveLength(1);
      },
    );

    it('answers an earlier Approve anyway the same once they are banned', async () => {
      const again = async (standing: Standing | Error) => {
        const { deps, decide } = setup({
          rows: [eventRequestRow({ id: '17', version: 2 })],
          leader: true,
          standing,
        });
        const { interaction, followUp } = buttonInteraction(
          'request-approve-anyway:17:2',
        );
        await handleApproveAnywayPress(deps, interaction);
        return { decide, text: replyText(followUp) };
      };
      const banned = await again({ banned: true });
      expect(banned.decide).not.toHaveBeenCalled();
      expect(banned.text).toBe(`**Banned.** ${REFUSED}`);
      // Anything else was already warned about: it goes on.
      expect((await again(until)).decide).toHaveBeenCalledTimes(1);
      expect((await again(new Error('down'))).decide).toHaveBeenCalledTimes(1);
    });

    it('says both when they are suspended and a new host', async () => {
      const { sent } = await press({
        leader: true,
        newHost: 'new',
        standing: until,
      });
      expect(sent[0].content).toBe(
        `**Suspended until Jan 12, 2027.** ${LOOK}\n${NEW}`,
      );
    });

    it('is asked for a Community Host as well', async () => {
      const { decide, sent } = await press({
        rows: [eventRequestRow({ id: '17', version: 2, tier: 'promoted' })],
        leader: true,
        standing: { banned: true },
      });
      expect(decide).not.toHaveBeenCalled();
      expect(sent[0].content).toBe(`**Banned.** ${REFUSED}`);
    });

    it('is never told or even read for anyone outside Leadership', async () => {
      const { sent, standing } = await press({
        leader: false,
        standing: { banned: true },
        decide: () => ({ code: 'not-leadership' }),
      });
      expect(standing).not.toHaveBeenCalled();
      expect(JSON.stringify(sent)).not.toMatch(/banned|suspended/i);
    });

    const fromMeetup = eventRequestRow({
      id: '17',
      version: 2,
      discordUserId: null,
      meetupMemberId: '4242',
    });

    it.each<[string, EventRequest, Parameters<typeof setup>[0]]>([
      [
        'sent with this Discord account',
        { ...fromMeetup, discordUserId: LEADER },
        {},
      ],
      [
        'sent from a Meetup sign-in, their account linked',
        fromMeetup,
        { linked: '4242' },
      ],
      [
        'sent as a Meetup account they used before',
        fromMeetup,
        { linked: '9001', sentAs: ['4242'] },
      ],
    ])(
      'is not told to a leader about their own request: %s',
      async (_what, row, viewer) => {
        const { sent, standing, decide } = await press({
          rows: [row],
          leader: true,
          standing: { ...until, banned: true },
          ...viewer,
        });
        expect(standing).not.toHaveBeenCalled();
        expect(decide).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(sent)).not.toMatch(/banned|suspended/i);
      },
    );

    it.each<[string, Standing]>([
      ['banned', { banned: true }],
      ['neither', { banned: false }],
    ])(
      'asks a leader with no linked account to link it when the request may be their own, the same whether they are (%s)',
      async (_what, answer) => {
        const { sent, standing, decide } = await press({
          rows: [fromMeetup],
          leader: true,
          standing: answer,
          linked: null,
        });
        expect(standing).not.toHaveBeenCalled();
        expect(decide).not.toHaveBeenCalled();
        expect(sent[0].content).toBe(
          `Link your Meetup account to see whether this person is banned or suspended, then press Approve again. ${LOOK}`,
        );
        // To link, right here; and still a look first, or going on.
        const rows = sent[0].components.map((row) => row.toJSON().components);
        expect(rows).toMatchObject([
          [
            { label: 'Open the request' },
            { custom_id: 'request-approve-anyway:17:2' },
          ],
          [{ custom_id: 'sync_meetup_account', label: 'Link Meetup Account' }],
        ]);
      },
    );

    it('still tells a leader with no linked account about a request that names someone else', async () => {
      const { sent } = await press({
        rows: [{ ...fromMeetup, discordUserId: DISCORD }],
        leader: true,
        standing: { banned: true },
        linked: null,
      });
      expect(sent[0].content).toBe(`**Banned.** ${REFUSED}`);
      expect(sent[0].components).toHaveLength(1);
    });

    it('says it cannot be checked when it is not known whose request it is', async () => {
      const { sent, standing } = await press({
        rows: [fromMeetup],
        leader: true,
        standing: { banned: true },
        linked: new Error('db down'),
      });
      expect(standing).not.toHaveBeenCalled();
      expect(sent[0].content).toContain("We can't check whether this person");
    });
  });

  it('leaves Deny as it is', async () => {
    const { deps, decide, newHost, isLeadership } = setup({
      rows: [eventRequestRow({ id: '17', version: 3 })],
      leader: true,
      newHost: 'new',
      decide: () => ({
        code: 'denied',
        request: eventRequestRow({ status: 'denied' }),
      }),
    });
    const followUp = mockFn(undefined);
    const interaction = {
      customId: 'request-deny:17',
      user: { id: LEADER, username: 'lead', toString: () => `<@${LEADER}>` },
      fields: { getTextInputValue: () => 'Too soon' },
      followUp,
      client: {},
    } as unknown as ModalSubmitInteraction;
    await handleDenySubmit(deps, interaction);
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'deny', version: 3 }),
    );
    expect(replyText(followUp)).toContain('Denied');
    expect(newHost).not.toHaveBeenCalled();
    expect(isLeadership).not.toHaveBeenCalled();
  });

  it('puts nothing about a new host on the public post', async () => {
    const { deps, newHost } = setup({ leader: true, newHost: 'new' });
    const { interaction, followUp } = commandInteraction();
    await handleRequestCommand(deps, interaction, GOOD);
    const post = followUp.mock.calls[0]?.[0] as unknown as {
      content: string;
      components: { toJSON: () => unknown }[];
    };
    expect(newHost).not.toHaveBeenCalled();
    expect(post.content).not.toMatch(/new host/i);
    const buttons = JSON.stringify(post.components.map((c) => c.toJSON()));
    expect(buttons).not.toMatch(/new host|anyway/i);
  });
});

describe('Deny button and modal', () => {
  it('opens a reason modal named after the request', async () => {
    const { interaction, showModal } = buttonInteraction('request-deny:17');
    await showDenyModal(interaction);
    const modal = (
      showModal.mock.calls[0]?.[0] as unknown as { toJSON: () => unknown }
    ).toJSON() as {
      custom_id: string;
      components: { components: { custom_id: string; max_length: number }[] }[];
    };
    expect(modal.custom_id).toBe('request-deny:17');
    expect(modal.components[0].components[0]).toMatchObject({
      custom_id: 'reason',
      max_length: 500,
    });
  });

  it('denies through the shared service with the typed reason', async () => {
    const { deps, decide } = setup({
      rows: [eventRequestRow({ id: '17', version: 3 })],
      decide: () => ({
        code: 'denied',
        request: eventRequestRow({ status: 'denied' }),
      }),
    });
    const followUp = mockFn(undefined);
    const interaction = {
      customId: 'request-deny:17',
      user: { id: LEADER, username: 'lead', toString: () => `<@${LEADER}>` },
      fields: {
        getTextInputValue: (id: string) => {
          return id === 'reason' ? 'Too soon' : '';
        },
      },
      followUp,
      client: {},
    } as unknown as ModalSubmitInteraction;
    await handleDenySubmit(deps, interaction);
    expect(decide).toHaveBeenCalledWith({
      id: '17',
      version: 3,
      actor: LEADER,
      action: 'deny',
      reason: 'Too soon',
    });
    expect(replyText(followUp)).toContain('Denied');
  });
});
