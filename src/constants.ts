import { httpsOriginOr } from './util/appOrigin.js';

export const SERVER_ROLES = {
  bots: '931394368949067796',
  guest_host: '912473798085836821',
  ladies_lounge: '935435362984161292',
  gents_lounge: '1336180499231670374',
  // 1.5 Leadership Team: admitted to the staff dashboard with moderators.
  leadership: '1347289004932075521',
  moderator: '912474048775221270',
  onboarding: '932906028725571594',
  organizer: '912474170594582568',
};
export type ServerRoles = keyof typeof SERVER_ROLES;

export const GUEST_HOST_BLACKLIST: string[] = [
  '888634122925383681', // clem3ma
  '208794541422149634', // zenix0
];

/**
 * Meetup member ids refused as hosts on the host dashboard. Both lists are
 * checked on both sign-in paths, but GUEST_HOST_BLACKLIST only reaches a
 * Meetup sign-in through the member's current Discord link, which an unlink
 * or a re-link removes. So every person on GUEST_HOST_BLACKLIST must also
 * have their Meetup member id here.
 */
export const GUEST_HOST_MEETUP_BLACKLIST: string[] = [
  '182787593', // clem3ma
  '474916426', // zenix0
];

/** Title prefix of a regular host's event (approved by leadership). */
export const GUEST_HOST_PREFIX = '[Guest Host] ';

/**
 * Title prefix of a promoted host's event (published without approval).
 * Hai, 2026-11-02, "for now": one constant so renaming is a one-line change.
 * Not the Community Ambassador role; promoted hosts are not organizers.
 */
export const COMMUNITY_HOST_PREFIX = '[Community Host] ';

export const REWARD_ROLES: Record<
  'hosting' | 'attendance' | 'discord',
  Record<500 | 100 | 50 | 20 | 5 | 1, string>
> = {
  hosting: {
    500: '1089710397298331648',
    100: '1089710357360164894',
    50: '1089710295234134136',
    20: '1089710257607024780',
    5: '1089710221242421328',
    1: '1089710066380324974',
  },
  attendance: {
    500: '1089709985145036901',
    100: '1089709897807052874',
    50: '1089709848763043952',
    20: '1089709798632734740',
    5: '1089709738796789870',
    1: '1089709549302317076',
  },
  discord: {
    500: '1089710715134287923',
    100: '1089710681659555911',
    50: '1089710646335119450',
    20: '1089710611383996426',
    5: '1089710562834915381',
    1: '1089710477656981564',
  },
};
export type RewardRoles = keyof typeof REWARD_ROLES;
export type RewardRoleLevels = keyof (typeof REWARD_ROLES)[RewardRoles];

export const BOT_COMMANDS_CHANNEL_ID = '915035889174990899';
export const LGBTQ_CHANNEL_ID = '935434313183404062';

// Meetup bot log channels (created by scripts/createLogChannels.ts)
export const BOT_ACTIVITY_LOG_CHANNEL_ID = '1537755629849149442';
export const BOT_ALERTS_CHANNEL_ID = '1537755631602237473';
// Staff-only channel for no-show reports, suspension records, and voids:
// member names and disciplinary details stay out of the general bot log.
// The monthly hosting stats run is logged here too, beside the no-show ones.
export const MODERATION_LOG_CHANNEL_ID = '932897527940931594';

// OAuth landing page destinations
export const GUILD_ID = '912461362289061939';
export const WELCOME_CHANNEL_ID = '1180262246685868303'; // 👋🏼welcome-to-the-server
export const GET_VERIFIED_CHANNEL_ID = '1091256923703222293'; // ✅get-verified-for-full-access

// Embed accent colors, centralized as the seed of a future branding profile.
export const EMBED_COLORS = {
  activity: 0x2ecc71, // green
  alert: 0xe74c3c, // red
  info: 0x3498db, // blue
};

export const INTEREST_JOIN_MESSAGE_ID = '935078311351177256';
export const DISCUSSION_JOIN_MESSAGE_ID = '935080771536953394';

export type MeetupScope =
  | 'ageless'
  | 'basic'
  | 'event_management'
  | 'group_edit'
  | 'group_content_edit'
  | 'group_join'
  | 'messaging'
  | 'profile_edit'
  | 'reporting'
  | 'rsvp';

export const BASIC_MEETUP_AUTH_SCOPES: MeetupScope[] = ['basic'];
export const ELEVATED_MEETUP_AUTH_SCOPES: MeetupScope[] = [
  'basic',
  'event_management',
];

/** The Heroku address the bot was served at before 1.5genasians.org. */
export const LEGACY_APP_ORIGIN = 'https://meetup-discord-bot.herokuapp.com';
/** The main public address. "1." is part of the host: always write it with https://. */
export const DEFAULT_PUBLIC_APP_ORIGIN = 'https://1.5genasians.org';

// The deployed bot's main public origin: links in Discord, the Discord OAuth
// callbacks and the POST Origin check. Set PUBLIC_APP_ORIGIN to roll back to
// the herokuapp address without a deploy.
export const PUBLIC_APP_ORIGIN = httpsOriginOr(
  process.env.PUBLIC_APP_ORIGIN,
  DEFAULT_PUBLIC_APP_ORIGIN,
);

// Where Meetup sends members back: the /redirect trampoline and the callback
// it wraps. Meetup has this redirect URI registered and it must not change
// unless the Meetup client is changed with it, so it stays on the herokuapp
// address (exempt from the move to PUBLIC_APP_ORIGIN) until
// MEETUP_REDIRECT_ORIGIN says otherwise. The trampoline always lives on a
// deployed origin, even for the local dev bot: Meetup does not accept
// localhost redirect URIs, so dev OAuth bounces through production back to
// localhost.
export const MEETUP_REDIRECT_ORIGIN = httpsOriginOr(
  process.env.MEETUP_REDIRECT_ORIGIN,
  LEGACY_APP_ORIGIN,
);

/**
 * Every origin the deployed app answers on: POSTs and the trampoline accept
 * each. 1.5genasians.org and the herokuapp address are always in, whatever
 * PUBLIC_APP_ORIGIN says, so a rollback keeps both working.
 */
export const APP_ORIGINS: readonly string[] = [
  ...new Set([
    PUBLIC_APP_ORIGIN,
    DEFAULT_PUBLIC_APP_ORIGIN,
    LEGACY_APP_ORIGIN,
    MEETUP_REDIRECT_ORIGIN,
  ]),
];

export const BASE_DISCORD_BOT_URL = process.env.TS_NODE_DEBUG
  ? `http://localhost:${process.env.PORT || 5000}`
  : PUBLIC_APP_ORIGIN;

/** The origin /connect/meetup/callback is registered on: localhost for the dev bot. */
export const MEETUP_CALLBACK_BASE_URL = process.env.TS_NODE_DEBUG
  ? BASE_DISCORD_BOT_URL
  : MEETUP_REDIRECT_ORIGIN;

export const debugRedirect = (url: string) => {
  const encodedUrl = Buffer.from(url).toString('base64');
  return `${MEETUP_REDIRECT_ORIGIN}/redirect/${encodedUrl}`;
};

export const generateOAuthUrl = (
  name: 'meetup' | 'discord',
  customParams?: Record<string, string>,
) => {
  const url = new URL(`${BASE_DISCORD_BOT_URL}/connect/${name}`);
  if (customParams) {
    Object.entries(customParams).forEach(([key, value]) => {
      url.searchParams.append(key, value);
    });
  }
  if (process.env.TS_NODE_DEBUG) {
    return debugRedirect(url.toString());
  }
  return url.toString();
};

// Linked from the no-show warning and suspension messages staff copy into DMs.
// The policy page is a public Notion page (no login); the appeal form is a public Google Form.
export const NO_SHOW_POLICY_URL =
  'https://15genasian.notion.site/1b1176bcb5de453687cd7aa5c0cd239b';
export const NO_SHOW_APPEAL_URL = 'https://forms.gle/tPiPYQ2DpAVZPL1T9';
// Public Notion pages the guest-host event template links to (the targets of
// the group's old bit.ly/15genasians-* links, resolved 2026-12-15).
export const COMMUNITY_WIKI_URL =
  'https://15genasian.notion.site/1-5-Community-Wiki-e9fc71cb71324c00a4115f595d16b7a9';
export const COMMUNITY_RULES_URL =
  'https://15genasian.notion.site/Community-Rules-b2ae9756fac6452480473b4736c559fd';
export const GUEST_HOST_GUIDE_URL =
  'https://15genasian.notion.site/Guide-to-Hosting-00727b5297f94894bbf9f6f5142872d3';

/**
 * Public short links on the bot's own domain (GET only, no query passed on).
 * Messages use these instead of a link shortener: Meetup flags the group's
 * bit.ly links as spam.
 */
export const SHORT_LINKS: Readonly<Record<string, string>> = {
  '/noshow': NO_SHOW_POLICY_URL,
  '/appeal': NO_SHOW_APPEAL_URL,
  '/wiki': COMMUNITY_WIKI_URL,
  '/rules': COMMUNITY_RULES_URL,
  // Not '/host': that is the host area (HOST_BASE).
  '/guest-host': GUEST_HOST_GUIDE_URL,
};
/** What the no-show messages link to: the full https:// address, so Meetup keeps the "1.". */
export const NO_SHOW_POLICY_LINK = `${PUBLIC_APP_ORIGIN}/noshow`;
export const NO_SHOW_APPEAL_LINK = `${PUBLIC_APP_ORIGIN}/appeal`;
