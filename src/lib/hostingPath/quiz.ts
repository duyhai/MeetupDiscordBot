/** Stored with each pass. Raise it when the questions change; old passes keep counting. */
export const QUIZ_VERSION = 2;

/** The first `words` in a text (in any case) become a link to `url`. */
export interface TextLink {
  words: string;
  url: string;
}

/** The leadership team's Organizers, as Meetup lists them. */
const ORGANIZERS: TextLink = {
  words: 'the Organizers',
  url: 'https://www.meetup.com/1-5genasians/members/?op=leaders',
};

export interface QuizAnswer {
  text: string;
  /** Shown after a failed try, to someone who chose this answer; the correct one's also after a pass. */
  message: string;
}

export interface QuizQuestion {
  id: string;
  /**
   * The number in the form field's name, not the place it is asked in. Never
   * change or reuse one: a form opened before a deploy still sends the old
   * ones. A new question takes the next number.
   */
  field: number;
  text: string;
  answers: readonly QuizAnswer[];
  /** The index of the correct one in `answers`. The quiz never marks it; the results page shows it after a pass. */
  correct: number;
  /** In each answer's message. */
  link?: TextLink;
}

export interface GuideSection {
  id: string;
  title: string;
  points: readonly (string | { text: string; link: TextLink })[];
  questions: readonly QuizQuestion[];
}

/**
 * The host guide in short, from the wiki's Guide to Hosting
 * (GUEST_HOST_GUIDE_URL), and the quiz. Every correct answer is stated in
 * its own section's points.
 */
export const GUIDE_SECTIONS: readonly GuideSection[] = [
  {
    id: 'hosts',
    title: 'What hosts do',
    points: [
      'Be on time, be yourself, and try to include everyone who came.',
      'If your event is full, point people to the waitlist. ' +
        "Don't raise the limit because someone asks, and don't let people join who are not on the RSVP list.",
      {
        text: 'If someone is making others uncomfortable, try to calm things down if you feel safe doing it, then tell the Organizers.',
        link: ORGANIZERS,
      },
      "Don't post events to sell something or to make money for yourself.",
      "After the event, mark anyone who didn't come as a no-show on Meetup.",
      'Ask people to rate the event on Meetup, and let the Organizers know how it went.',
    ],
    questions: [
      {
        id: 'full-event',
        field: 1,
        text: 'Your event is full and a friend asks you to raise the limit for them. What do you do?',
        answers: [
          {
            text: 'Raise the limit by one',
            message:
              "Not quite. The limit helps you plan, and raising it for a friend isn't fair to people already waiting. " +
              'Point them to the waitlist.',
          },
          {
            text: 'Point them to the waitlist',
            message:
              "Correct. Waitlists move fast, especially close to the event, so it's worth joining.",
          },
          {
            text: 'Tell them to just show up',
            message:
              'Not quite. Anyone who comes without being on the Going list may be removed from the group right away. ' +
              'Point them to the waitlist.',
          },
        ],
        correct: 1,
      },
      {
        id: 'uncomfortable',
        field: 2,
        text: 'Someone at your event is making others uncomfortable. What do you do?',
        answers: [
          {
            text: 'Ignore it unless it happens twice',
            message:
              "Not quite. Don't wait for a second time. Calm things down if you feel safe, then tell the Organizers.",
          },
          {
            text: 'Keep it to yourself so nobody is embarrassed',
            message:
              'Not quite. The Organizers can only help if they know. Calm things down if you feel safe, then tell them.',
          },
          {
            text: 'Calm things down if you feel safe, then tell the Organizers',
            message:
              "Correct. Telling the Organizers means you don't have to handle it alone.",
          },
        ],
        correct: 2,
        link: ORGANIZERS,
      },
      {
        id: 'no-show',
        field: 9,
        text: "Someone RSVP'd yes and didn't come. What do you do?",
        answers: [
          {
            text: 'Nothing, it happens',
            message:
              'Not quite. No-shows take a spot from someone on the waitlist. Mark them on Meetup.',
          },
          {
            text: 'Mark them as a no-show on Meetup',
            message:
              'Correct. The leadership team uses these marks to warn people who keep missing events.',
          },
          {
            text: 'Call them out in the event comments',
            message:
              'Not quite. Keep it private. Mark them on Meetup and the leadership team follows up.',
          },
        ],
        correct: 1,
      },
    ],
  },
  {
    id: 'planning',
    title: 'Planning',
    points: [
      'Suggest an event at least a week before it happens.',
      'Start small. For your first event, pick something small that you know well, or go to a restaurant. ' +
        'Avoid big events and prepaid tickets.',
      'Plan ahead. Make reservations, call the place, and have a backup for bad weather.',
      'Avoid last-minute changes. If something goes wrong, make a new plan quickly and tell everyone who is coming.',
      'If people from outside our group will be there, say so in the event description.',
    ],
    questions: [
      {
        id: 'how-far-ahead',
        field: 3,
        text: 'How far ahead should you suggest an event?',
        answers: [
          {
            text: 'The day before',
            message:
              "Not quite. That's too late for people to plan. Suggest it at least a week before.",
          },
          {
            text: 'At least three months',
            message:
              "Not quite. You don't need that long. At least a week before is enough.",
          },
          {
            text: 'At least a week',
            message:
              'Correct. That gives people time to plan, and gives you time to make reservations.',
          },
        ],
        correct: 2,
      },
      {
        id: 'first-event',
        field: 4,
        text: 'What makes a good first event?',
        answers: [
          {
            text: 'Something small that you know well',
            message:
              'Correct. A restaurant is an easy first choice. Save big events and prepaid tickets for later. ' +
              "If it's a restaurant, make a reservation.",
          },
          {
            text: 'A big event with prepaid tickets',
            message:
              'Not quite. If people back out, you cover the loss. Start with something small that you know well.',
          },
          {
            text: 'A weekend trip',
            message:
              'Not quite. A trip is a lot to plan the first time. Start with something small that you know well.',
          },
        ],
        correct: 0,
      },
    ],
  },
  {
    id: 'welcoming',
    title: 'Welcoming people',
    points: [
      'Look out for new people who are shy or standing alone. Go say hi and bring them into a conversation.',
      'Ask new people about themselves, and introduce them to others who like the same things.',
      "Don't spend the whole time with the people you already know. Make time for everyone.",
      'If many people are new, plan introductions and an icebreaker. Bring name tags if you can.',
    ],
    questions: [
      {
        id: 'standing-alone',
        field: 5,
        text: 'Someone new is standing alone. What do you do?',
        answers: [
          {
            text: 'Wait for them to join in',
            message:
              'Not quite. They may be shy. Go say hi and bring them into a conversation.',
          },
          {
            text: 'Go say hi and bring them into a conversation',
            message:
              'Correct. Ask about them, then introduce them to others who like the same things.',
          },
          {
            text: 'Message them after the event',
            message:
              "Not quite. By then the event is over. Go say hi while you're both there.",
          },
        ],
        correct: 1,
      },
      {
        id: 'close-friends',
        field: 6,
        text: 'Half the people there are your close friends. What should you avoid?',
        answers: [
          {
            text: 'Spending the whole time with them',
            message:
              'Correct. Your friends can help too. Ask them to welcome new people.',
          },
          {
            text: 'Introducing them to new people',
            message:
              "Not quite. That's a good thing to do. Avoid spending the whole time with them.",
          },
          {
            text: 'Asking them to help you',
            message:
              'Not quite. Asking for help is fine. Avoid spending the whole time with them.',
          },
        ],
        correct: 0,
      },
    ],
  },
  {
    id: 'money',
    title: 'Money, cancellations and problems',
    points: [
      'The host covers any loss. If you pay upfront and people back out, the group and the leadership team will not pay you back.',
      'If you can, ask people to buy their own tickets.',
      'Put the cost at the top of the description, and set a cutoff date for cancellations.',
      'Try not to cancel. See if another host can take over, and if not, cancel as early as you can.',
      'If you have to cancel, add CANCELED to the title, post a comment, then cancel the event on Meetup without deleting it. ' +
        "If you delete it, people can't see your updates.",
    ],
    questions: [
      {
        id: 'who-pays',
        field: 7,
        text: 'You paid for tickets upfront and people back out. Who covers the loss?',
        answers: [
          {
            text: 'The group',
            message:
              "Not quite. The group won't pay you back. The host covers any loss, so ask people to buy their own tickets if you can.",
          },
          {
            text: 'The leadership team',
            message:
              "Not quite. The leadership team won't pay you back. " +
              'The host covers any loss, so ask people to buy their own tickets if you can.',
          },
          {
            text: 'You do, as the host',
            message:
              'Correct. If you can, ask people to buy their own tickets, and set a cutoff date for cancellations.',
          },
        ],
        correct: 2,
      },
      {
        id: 'cancelling',
        field: 8,
        text: 'You have to cancel. What do you do on Meetup?',
        answers: [
          {
            text: 'Delete the event',
            message:
              "Not quite. If you delete it, people can't see your updates. Add CANCELED to the title, post a comment, then cancel it.",
          },
          {
            text: 'Add CANCELED to the title, post a comment, then cancel without deleting',
            message:
              'Correct. Before you cancel, see if another host can take over. If not, cancel as early as you can.',
          },
          {
            text: "Leave it up and don't go",
            message:
              'Not quite. People would still show up. Add CANCELED to the title, post a comment, then cancel it.',
          },
        ],
        correct: 1,
      },
    ],
  },
];

export const QUIZ_QUESTIONS: readonly QuizQuestion[] = GUIDE_SECTIONS.flatMap(
  (section) => section.questions,
);

/** The chosen answer's index, or undefined when it is not one of the answers. */
export function chosenAnswer(
  question: QuizQuestion,
  value: string | undefined,
): number | undefined {
  const index = question.answers.findIndex((_, i) => String(i) === value);
  return index === -1 ? undefined : index;
}

/**
 * Answers by question id, each the index as text. All must be right; one
 * that is not an answer at all counts as missing.
 */
export function gradeQuiz(answers: Record<string, string | undefined>): {
  passed: boolean;
  wrong: string[];
  missing: string[];
} {
  const wrong: string[] = [];
  const missing: string[] = [];
  QUIZ_QUESTIONS.forEach((question) => {
    const chosen = chosenAnswer(question, answers[question.id]);
    if (chosen === undefined) {
      missing.push(question.id);
    } else if (chosen !== question.correct) {
      wrong.push(question.id);
    }
  });
  return {
    passed: wrong.length === 0 && missing.length === 0,
    wrong,
    missing,
  };
}
