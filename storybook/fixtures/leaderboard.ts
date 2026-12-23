/**
 * A made-up group for the leaderboard story: 64 hosts, named "Sample X",
 * with event counts that fall away from first place. No real names or counts.
 */
const NAMES = [
  'Dee',
  'Raj',
  'Lin',
  'Tom',
  'Mai',
  'Ken',
  'Ana',
  'Bao',
  'Joy',
  'Sam',
  'Vy',
  'Leo',
  'Kim',
  'Ian',
  'Thu',
  'Max',
];
export const LEADERBOARD_HOSTS = 64;
/** The viewer: far enough down that the short list has to skip to them. */
export const LEADERBOARD_SELF = '1023';
export const LEADERBOARD_NOW = new Date('2026-11-17T18:00:00Z');

const idOf = (place: number) => String(1000 + place);

export const leaderboardNames = (): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: LEADERBOARD_HOSTS }, (_, i) => {
      const place = i + 1;
      const round = Math.floor(i / NAMES.length);
      const name = `Sample ${NAMES[i % NAMES.length]}${round === 0 ? '' : ` ${String.fromCharCode(64 + round)}.`}`;
      return [idOf(place), name];
    }),
  );

/** One event per host per slot, spread over the months up to this one. */
export function leaderboardEvents() {
  const months = [
    '2026-06',
    '2026-07',
    '2026-08',
    '2026-09',
    '2026-10',
    '2026-11',
  ];
  let seq = 0;
  return Array.from({ length: LEADERBOARD_HOSTS }, (_, i) => {
    const place = i + 1;
    const count = Math.max(1, Math.round(60 / (place + 1)));
    return Array.from({ length: count }, (_e, n) => {
      seq += 1;
      const month = months[(n + place) % months.length];
      // Nothing after the 16th, so no event is in the future on LEADERBOARD_NOW.
      const day = String(1 + ((n * 3 + place) % 15)).padStart(2, '0');
      return {
        id: String(seq),
        title: 'Sample event',
        status: 'PAST',
        hostIds: [idOf(place)],
        day: `${month}-${day}`,
      };
    });
  }).flat();
}
