/** Stored with each pass. Raise it when the questions change; old passes keep counting. */
export const QUIZ_VERSION = 1;

export interface QuizQuestion {
  /** The form field's name. */
  id: string;
  text: string;
  answers: readonly string[];
  /** The index of the correct one in `answers`. Never sent to the page. */
  correct: number;
  /** Shown under a wrong answer: the guide point that answers it. */
  why: string;
}

export interface GuideSection {
  id: string;
  title: string;
  points: readonly string[];
  questions: readonly [QuizQuestion, QuizQuestion];
}

// The points that answer a question, each used twice: in its section's list
// and as the question's `why`.
const WAITLIST =
  'If your event is full, point people to the waitlist. ' +
  "Don't raise the limit because someone asks, and don't let people join who are not on the RSVP list.";
const UNCOMFORTABLE =
  'If someone is making others uncomfortable, try to calm things down if you feel safe doing it, then tell the Organizers.';
const A_WEEK = 'Suggest an event at least a week before it happens.';
const START_SMALL =
  'Start small. For your first event, pick something small that you know well, or go to a restaurant. ' +
  'Avoid big events and prepaid tickets.';
const SAY_HI =
  'Look out for new people who are shy or standing alone. Go say hi and bring them into a conversation.';
const NO_CLIQUE =
  "Don't spend the whole time with the people you already know. Make time for everyone.";
const YOUR_LOSS =
  'The host covers any loss. If you pay upfront and people back out, the group and the leadership team will not pay you back.';
const HOW_TO_CANCEL =
  'If you have to cancel, add CANCELED to the title, post a comment, then cancel the event on Meetup without deleting it. ' +
  "If you delete it, people can't see your updates.";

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
      WAITLIST,
      UNCOMFORTABLE,
      "Don't post events to sell something or to make money for yourself.",
      'Ask people to rate the event on Meetup, and let the Organizers know how it went.',
    ],
    questions: [
      {
        id: 'full-event',
        text: 'Your event is full and a friend asks you to raise the limit for them. What do you do?',
        answers: [
          'Raise the limit by one',
          'Point them to the waitlist',
          'Tell them to just show up',
        ],
        correct: 1,
        why: WAITLIST,
      },
      {
        id: 'uncomfortable',
        text: 'Someone at your event is making others uncomfortable. What do you do?',
        answers: [
          'Ignore it unless it happens twice',
          'Keep it to yourself so nobody is embarrassed',
          'Calm things down if you feel safe, then tell the Organizers',
        ],
        correct: 2,
        why: UNCOMFORTABLE,
      },
    ],
  },
  {
    id: 'planning',
    title: 'Planning',
    points: [
      A_WEEK,
      START_SMALL,
      'Plan ahead. Make reservations, call the place, and have a backup for bad weather.',
      'Avoid last-minute changes. If something goes wrong, make a new plan quickly and tell everyone who is coming.',
      'If people from outside our group will be there, say so in the event description.',
    ],
    questions: [
      {
        id: 'how-far-ahead',
        text: 'How far ahead should you suggest an event?',
        answers: ['At least a week', 'The day before', 'At least three months'],
        correct: 0,
        why: A_WEEK,
      },
      {
        id: 'first-event',
        text: 'What makes a good first event?',
        answers: [
          'A big event with prepaid tickets',
          'Something small that you know well',
          'A weekend trip',
        ],
        correct: 1,
        why: START_SMALL,
      },
    ],
  },
  {
    id: 'welcoming',
    title: 'Welcoming people',
    points: [
      SAY_HI,
      'Ask new people about themselves, and introduce them to others who like the same things.',
      NO_CLIQUE,
      'If many people are new, plan introductions and an icebreaker. Bring name tags if you can.',
    ],
    questions: [
      {
        id: 'standing-alone',
        text: 'Someone new is standing alone. What do you do?',
        answers: [
          'Wait for them to join in',
          'Message them after the event',
          'Go say hi and bring them into a conversation',
        ],
        correct: 2,
        why: SAY_HI,
      },
      {
        id: 'close-friends',
        text: 'Half the people there are your close friends. What should you avoid?',
        answers: [
          'Spending the whole time with them',
          'Introducing them to new people',
          'Asking them to help you',
        ],
        correct: 0,
        why: NO_CLIQUE,
      },
    ],
  },
  {
    id: 'money',
    title: 'Money, cancellations and problems',
    points: [
      YOUR_LOSS,
      'If you can, ask people to buy their own tickets.',
      'Put the cost at the top of the description, and set a cutoff date for cancellations.',
      'Try not to cancel. See if another host can take over, and if not, cancel as early as you can.',
      HOW_TO_CANCEL,
    ],
    questions: [
      {
        id: 'who-pays',
        text: 'You paid for tickets upfront and people back out. Who covers the loss?',
        answers: ['The group', 'You do, as the host', 'The leadership team'],
        correct: 1,
        why: YOUR_LOSS,
      },
      {
        id: 'cancelling',
        text: 'You have to cancel. What do you do on Meetup?',
        answers: [
          'Delete the event',
          "Leave it up and don't go",
          'Add CANCELED to the title, post a comment, then cancel without deleting',
        ],
        correct: 2,
        why: HOW_TO_CANCEL,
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
