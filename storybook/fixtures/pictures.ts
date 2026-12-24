/**
 * Event pictures for the stories, drawn here: no photo of anything. The page
 * takes only an address on Meetup's picture host, so an event has a made-up
 * one, and render.ts puts the drawing itself in its place: a preview asks
 * nobody for a picture.
 */
const drawn = (shapes: string) =>
  `data:image/svg+xml;base64,${Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90">${shapes}</svg>`,
  ).toString('base64')}`;
export const NOODLES = 'https://secure.meetupstatic.com/sample/noodles.svg';
export const GAMES = 'https://secure.meetupstatic.com/sample/games.svg';

/** Each made-up address and its drawing. */
export const DRAWN_PICTURES: Record<string, string> = {
  [NOODLES]: drawn(
    '<rect width="160" height="90" fill="#7a4d2b"/>' +
      '<circle cx="52" cy="44" r="27" fill="#f4efe6"/><circle cx="52" cy="44" r="22" fill="#c7772a"/>' +
      '<path d="M38 42q14-13 28 0q-14 14-28 0" fill="none" stroke="#f3dfa0" stroke-width="3"/>' +
      '<circle cx="114" cy="56" r="22" fill="#f4efe6"/><circle cx="114" cy="56" r="18" fill="#a8431f"/>' +
      '<path d="M12 84l50-14M15 87l50-14" stroke="#2b1a10" stroke-width="2"/>',
  ),
  [GAMES]: drawn(
    '<rect width="160" height="90" fill="#1f4a4a"/>' +
      '<rect x="30" y="14" width="62" height="62" rx="4" fill="#ead9b5"/>' +
      '<path d="M30 45h62M61 14v62" stroke="#8a6a3a" stroke-width="2"/>' +
      '<circle cx="46" cy="30" r="8" fill="#b23a2a"/><circle cx="76" cy="61" r="8" fill="#26455f"/>' +
      '<rect x="108" y="34" width="26" height="26" rx="5" fill="#f7f3ea"/>' +
      '<path d="M115 41v.01M127 53v.01M121 47v.01" stroke="#222" stroke-width="5" stroke-linecap="round"/>',
  ),
};
