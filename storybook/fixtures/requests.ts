/** Made-up co-host requests. This repository is public: no real names. */
export const REQUEST_NOW = new Date('2026-12-01T18:00:00Z');
const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(REQUEST_NOW.getTime() - days * DAY_MS);

export const REQUEST_EVENTS = [
  {
    id: '101',
    title: 'Sample noodle night',
    dateTime: '2026-12-11T18:00:00.000Z',
    eventUrl: 'https://www.meetup.com/g/events/101/',
    type: 'food',
    counted: true,
    hosts: [{ id: '4242', name: 'Dee' }],
    city: 'Sampleville',
  },
];

const base = {
  eventId: '101',
  meetupMemberId: '5001',
  memberName: 'Sample Ann',
  decisionNote: null,
  decidedBy: null,
  failure: null,
  baseline: null,
  leaving: null,
  version: 1,
};

export const REQUESTS = [
  {
    ...base,
    id: '1',
    note: 'I have been to five events and would love to help set up.',
    status: 'pending',
    createdAt: ago(2),
    updatedAt: ago(2),
  },
  {
    ...base,
    id: '2',
    note: null,
    status: 'accepted',
    decidedBy: '4242',
    createdAt: ago(6),
    updatedAt: ago(4),
  },
  {
    ...base,
    id: '3',
    note: 'Happy to greet people at the door.',
    status: 'declined',
    decidedBy: '4242',
    decisionNote: 'We are full for this one. Please ask again next time.',
    createdAt: ago(6),
    updatedAt: ago(5),
  },
];

export const REQUEST_COMMENTS: Record<string, unknown[]> = {
  '1': [
    {
      id: '1',
      requestId: '1',
      authorId: '5001',
      authorName: 'Sample Ann',
      body: 'I can come an hour early.',
      createdAt: ago(1),
    },
  ],
};
