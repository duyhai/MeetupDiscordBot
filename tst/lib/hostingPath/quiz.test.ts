import { describe, expect, it } from 'vitest';

import {
  GUIDE_SECTIONS,
  QUIZ_QUESTIONS,
  gradeQuiz,
  rightTip,
} from '../../../src/lib/hostingPath/quiz.js';

const right = () =>
  Object.fromEntries(QUIZ_QUESTIONS.map((q) => [q.id, String(q.correct)]));

describe('the guide and its questions', () => {
  it('has four sections of 4 to 6 points and two questions', () => {
    expect(GUIDE_SECTIONS.map((s) => s.title)).toEqual([
      'What hosts do',
      'Planning',
      'Welcoming people',
      'Money, cancellations and problems',
    ]);
    for (const { points, questions } of GUIDE_SECTIONS) {
      expect(points.length).toBeGreaterThanOrEqual(4);
      expect(points.length).toBeLessThanOrEqual(6);
      expect(questions).toHaveLength(2);
    }
  });

  it('every question has 3 different answers, a valid correct one and a topic', () => {
    for (const { questions } of GUIDE_SECTIONS) {
      for (const q of questions) {
        expect(new Set(q.answers.map((a) => a.text)).size, q.id).toBe(3);
        expect(q.answers[q.correct], q.id).toBeTruthy();
        expect(q.topic, q.id).toBeTruthy();
      }
    }
  });

  it('ids are unique across sections and questions', () => {
    const ids = [
      ...GUIDE_SECTIONS.map((s) => s.id),
      ...QUIZ_QUESTIONS.map((q) => q.id),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('the correct answers use every place, in no repeating pattern', () => {
    const places = QUIZ_QUESTIONS.map((q) => q.correct);
    expect(new Set(places).size).toBe(3);
    for (let period = 1; period <= places.length / 2; period += 1) {
      const repeats = places
        .slice(period)
        .every((place, i) => place === places[i]);
      expect(repeats, `repeats every ${period}`).toBe(false);
    }
  });

  it('the wrong answers keep their approved wording', () => {
    expect(
      QUIZ_QUESTIONS.map((q) =>
        q.answers
          .filter((_, i) => i !== q.correct)
          .map((a) => a.text)
          .sort(),
      ),
    ).toEqual([
      ['Raise the limit by one', 'Tell them to just show up'],
      [
        'Ignore it unless it happens twice',
        'Keep it to yourself so nobody is embarrassed',
      ],
      ['At least three months', 'The day before'],
      ['A big event with prepaid tickets', 'A weekend trip'],
      ['Message them after the event', 'Wait for them to join in'],
      ['Asking them to help you', 'Introducing them to new people'],
      ['The group', 'The leadership team'],
      ['Delete the event', "Leave it up and don't go"],
    ]);
  });

  // The approved wording: question, then the correct answer.
  it('the approved correct answers are the ones marked correct', () => {
    expect(
      QUIZ_QUESTIONS.map((q) => [q.text, q.answers[q.correct].text]),
    ).toEqual([
      [
        'Your event is full and a friend asks you to raise the limit for them. What do you do?',
        'Point them to the waitlist',
      ],
      [
        'Someone at your event is making others uncomfortable. What do you do?',
        'Calm things down if you feel safe, then tell the Organizers',
      ],
      ['How far ahead should you suggest an event?', 'At least a week'],
      ['What makes a good first event?', 'Something small that you know well'],
      [
        'Someone new is standing alone. What do you do?',
        'Go say hi and bring them into a conversation',
      ],
      [
        'Half the people there are your close friends. What should you avoid?',
        'Spending the whole time with them',
      ],
      [
        'You paid for tickets upfront and people back out. Who covers the loss?',
        'You do, as the host',
      ],
      [
        'You have to cancel. What do you do on Meetup?',
        'Add CANCELED to the title, post a comment, then cancel without deleting',
      ],
    ]);
  });

  it('every message says whether its answer is right, and none is used twice', () => {
    for (const q of QUIZ_QUESTIONS) {
      q.answers.forEach(({ message }, i) => {
        expect(message, q.id).toMatch(
          i === q.correct ? /^Right\. [A-Z]/ : /^Not quite\. [A-Z]/,
        );
      });
    }
    const all = QUIZ_QUESTIONS.flatMap((q) => q.answers.map((a) => a.message));
    expect(new Set(all).size).toBe(24);
  });

  it('messages sit with the answer they are about', () => {
    const messageFor = (text: string) =>
      QUIZ_QUESTIONS.flatMap((q) => [...q.answers]).find((a) => a.text === text)
        ?.message;
    expect(messageFor('Tell them to just show up')).toContain(
      'may be removed from the group',
    );
    expect(messageFor('The day before')).toContain('too late');
    expect(messageFor('At least three months')).toContain('that long');
    expect(messageFor('The leadership team')).toContain('leadership team');
    expect(messageFor('Delete the event')).toContain('If you delete it');
  });

  it('rightTip is the correct answer\'s message without "Right. "', () => {
    expect(rightTip(QUIZ_QUESTIONS[0])).toBe(
      "Waitlists move fast, especially close to the event, so it's worth joining.",
    );
  });
});

describe('gradeQuiz', () => {
  it('all correct passes', () => {
    expect(gradeQuiz(right())).toEqual({
      passed: true,
      wrong: [],
      missing: [],
    });
  });

  it('one wrong does not pass and names it', () => {
    const [q] = QUIZ_QUESTIONS;
    expect(
      gradeQuiz({ ...right(), [q.id]: String((q.correct + 1) % 3) }),
    ).toEqual({ passed: false, wrong: [q.id], missing: [] });
  });

  it.each([undefined, '', '3', '-1', '01', ' 0', 'x', '1.0'])(
    'the answer %j is missing, never a pass',
    (value) => {
      const [, q] = QUIZ_QUESTIONS;
      expect(gradeQuiz({ ...right(), [q.id]: value })).toEqual({
        passed: false,
        wrong: [],
        missing: [q.id],
      });
    },
  );

  it('no answers at all: every question is missing', () => {
    expect(gradeQuiz({}).missing).toHaveLength(8);
    expect(gradeQuiz({}).passed).toBe(false);
  });
});
