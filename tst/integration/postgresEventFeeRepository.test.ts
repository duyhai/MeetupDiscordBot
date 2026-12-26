import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  FeeOwnerError,
  HandleChanges,
  HandlesChangedError,
  NewEventFee,
  PaidHow,
  PostgresEventFeeRepository,
  Tick,
  ensureEventFeeSchema,
} from '../../src/lib/repositories/postgresEventFeeRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const HOST = '4242';
const OTHER_HOST = '4243';
const ANN = '5001';
const BEN = '5002';
const DAY = 24 * 60 * 60 * 1000;

const fee = (over: Partial<NewEventFee> = {}): NewEventFee => ({
  meetupEventId: '312000001',
  hostMemberId: HOST,
  amountCents: 1500,
  covers: 'Hot pot and drinks',
  payByDays: 2,
  refundLine: 'until-pay-by',
  methods: ['venmo', 'zelle'],
  eventStart: new Date('2026-12-11T18:00:00Z'),
  ...over,
});

/** A code source that hands out the given codes in order. */
const codes = (...list: string[]) => {
  let at = 0;
  return () => {
    const next = list[Math.min(at, list.length - 1)];
    at += 1;
    return next;
  };
};

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresEventFeeRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresEventFeeRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('event_fees');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 3,
      });
      await ensureEventFeeSchema(pool);
      // Twice: the schema can be ensured again.
      await ensureEventFeeSchema(pool);
    });

    beforeEach(async () => {
      await pool.query(
        'TRUNCATE host_pay_handles, event_fee_payments, event_fee_events, event_fees RESTART IDENTITY CASCADE',
      );
      repo = new PostgresEventFeeRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    const actions = async () =>
      (
        await pool.query<{ action: string }>(
          'SELECT action FROM event_fee_events ORDER BY id',
        )
      ).rows.map((row) => row.action);

    it('a table from before the refund date gets its columns, and an up-to-date one is not locked', async () => {
      await pool.query(
        `ALTER TABLE event_fee_payments DROP COLUMN refunded_at, DROP COLUMN earlier,
           DROP COLUMN not_received_at, DROP COLUMN said_method, DROP COLUMN version;
         ALTER TABLE event_fees DROP COLUMN off_home_at`,
      );
      // And a trail from before "not received" and "paid how".
      await pool.query(
        `ALTER TABLE event_fee_events DROP CONSTRAINT event_fee_events_action_check;
         ALTER TABLE event_fee_events ADD CONSTRAINT event_fee_events_action_check
           CHECK (action IN ('set', 'open', 'handles_delete'))`,
      );
      // Two processes starting together.
      await Promise.all([
        ensureEventFeeSchema(pool),
        ensureEventFeeSchema(pool),
      ]);
      await pool.query(
        `INSERT INTO event_fee_events (action, actor)
         VALUES ('not_received', 'x'), ('paid_how', 'x')`,
      );
      await expect(
        pool.query(
          `INSERT INTO event_fee_events (action, actor) VALUES ('other', 'x')`,
        ),
      ).rejects.toThrow('event_fee_events_action_check');
      const made = await repo.setFee(fee(), HOST);
      expect(await repo.openPayment(made.id, ANN, 1)).toMatchObject({
        refundedAt: null,
        version: 0,
      });
      // A reader holds the table; a second start must not wait for it.
      const reader = await pool.connect();
      try {
        await reader.query('BEGIN');
        await reader.query('SELECT 1 FROM event_fees');
        await reader.query('SELECT 1 FROM event_fee_payments');
        await reader.query('SELECT 1 FROM event_fee_events');
        const started = ensureEventFeeSchema(pool).then(() => 'done');
        const slow = new Promise((resolve) => {
          setTimeout(() => resolve('waited'), 3000);
        });
        expect(await Promise.race([started, slow])).toBe('done');
      } finally {
        await reader.query('ROLLBACK');
        reader.release();
      }
    });

    it('handles round-trip and delete', async () => {
      expect(await repo.handlesOf(HOST)).toEqual({});
      await repo.saveHandles(HOST, {
        venmo: 'sample-dee',
        zelle: 'dee@sample.example',
      });
      expect(await repo.handlesOf(HOST)).toEqual({
        venmo: 'sample-dee',
        zelle: 'dee@sample.example',
      });
      // Saving again adds or replaces what is given and blanks nothing.
      await repo.saveHandles(HOST, { paypal: 'sampledee', venmo: 'dee-two' });
      expect(await repo.handlesOf(HOST)).toEqual({
        venmo: 'dee-two',
        paypal: 'sampledee',
        zelle: 'dee@sample.example',
      });
      await repo.saveHandles(HOST, {});
      expect(await repo.handlesOf(HOST)).toEqual({
        venmo: 'dee-two',
        paypal: 'sampledee',
        zelle: 'dee@sample.example',
      });
      // Nothing to save makes no row.
      await repo.saveHandles(OTHER_HOST, {});
      expect(
        (await pool.query('SELECT 1 FROM host_pay_handles')).rowCount,
      ).toBe(1);
      expect(await repo.handlesOf(OTHER_HOST)).toEqual({});
      await repo.deleteHandles(HOST);
      expect(await repo.handlesOf(HOST)).toEqual({});
      expect(await actions()).toEqual(['handles_delete']);
      // Nothing to delete: nothing recorded.
      await repo.deleteHandles(HOST);
      expect(await actions()).toEqual(['handles_delete']);
    });

    it('a handle of the wrong shape is refused, by the code and by the table', async () => {
      await expect(
        repo.saveHandles(HOST, { venmo: 'x"><script>' }),
      ).rejects.toThrow(RangeError);
      await expect(
        repo.saveHandles(HOST, { venmo: '@sample-dee' }),
      ).rejects.toThrow(RangeError);
      await expect(
        pool.query(
          `INSERT INTO host_pay_handles (host_member_id, venmo) VALUES ($1, $2)`,
          [HOST, 'a b'],
        ),
      ).rejects.toThrow(/check/);
    });

    it('setFee creates with a slug, then changes in place', async () => {
      const made = await repo.setFee(fee(), HOST);
      expect(made).toMatchObject({
        meetupEventId: '312000001',
        hostMemberId: HOST,
        trackerMemberId: null,
        amountCents: 1500,
        covers: 'Hot pot and drinks',
        payByDays: 2,
        refundLine: 'until-pay-by',
        methods: ['venmo', 'zelle'],
        state: 'active',
      });
      expect(made.slug).toMatch(/^[abcdefghjkmnpqrstuvwxyz2-9]{6}$/);
      expect(made.eventStart.toISOString()).toBe('2026-12-11T18:00:00.000Z');

      const changed = await repo.setFee(
        fee({ amountCents: 2000, methods: ['paypal'] }),
        HOST,
      );
      expect(changed.id).toBe(made.id);
      expect(changed.slug).toBe(made.slug);
      expect(changed.amountCents).toBe(2000);
      expect(changed.methods).toEqual(['paypal']);
      expect(await actions()).toEqual(['set', 'change']);
      expect(await repo.feeForEvent('312000001')).toEqual(changed);
      expect(await repo.feeBySlug(made.slug)).toEqual(changed);
      expect(await repo.feesOfHost(HOST)).toEqual([changed]);
      expect(await repo.feesOfHost(OTHER_HOST)).toEqual([]);
      expect(
        await repo.feesForEvents(['312000001', '312000009', "x' OR 1=1"]),
      ).toEqual([changed]);
      expect(await repo.feesForEvents([])).toEqual([]);
      expect(await repo.feeBySlug('zzzzzz')).toBeUndefined();
      expect(await repo.feeBySlug("x' OR 1=1")).toBeUndefined();
    });

    it('saving a second fee does not strip a handle the first one shows', async () => {
      await repo.setFee(fee({ methods: ['venmo', 'zelle'] }), HOST, {
        venmo: { to: 'sample-dee' },
        zelle: { to: 'dee@sample.example' },
      });
      // The second event takes PayPal only.
      await repo.setFee(
        fee({ meetupEventId: '312000002', methods: ['paypal'] }),
        HOST,
        { paypal: { to: 'sampledee' } },
      );
      expect(await repo.handlesOf(HOST)).toEqual({
        venmo: 'sample-dee',
        paypal: 'sampledee',
        zelle: 'dee@sample.example',
      });
    });

    describe('changing own details (My payment details)', () => {
      const trail = async () =>
        (
          await pool.query<{ action: string; detail: string | null }>(
            'SELECT action, detail FROM event_fee_events ORDER BY id',
          )
        ).rows;
      const rows = async () =>
        (await pool.query('SELECT 1 FROM host_pay_handles')).rowCount;

      it('corrects one, adds one and deletes one, and leaves the rest', async () => {
        await repo.saveHandles(HOST, {
          venmo: 'sample-dee',
          paypal: 'sampledee',
          zelle: 'dee@sample.example',
        });
        await repo.saveHandles(OTHER_HOST, { venmo: 'sample-kit' });
        expect(
          await repo.changeHandles(HOST, {
            venmo: { from: 'sample-dee', to: 'sample-dee-2' },
            zelle: { from: 'dee@sample.example' },
            cashapp: { to: 'sampledee' },
          }),
        ).toBe('saved');
        expect(await repo.handlesOf(HOST)).toEqual({
          venmo: 'sample-dee-2',
          paypal: 'sampledee',
          cashapp: 'sampledee',
        });
        expect(await repo.handlesOf(OTHER_HOST)).toEqual({
          venmo: 'sample-kit',
        });
        // The trail names the way to pay, never the detail itself.
        expect(await trail()).toEqual([
          { action: 'handles_delete', detail: 'zelle' },
        ]);
      });

      it('the last one deleted leaves no row behind', async () => {
        await repo.saveHandles(HOST, { venmo: 'sample-dee' });
        expect(
          await repo.changeHandles(HOST, { venmo: { from: 'sample-dee' } }),
        ).toBe('saved');
        expect(await rows()).toBe(0);
      });

      it('a first one needs no row; nothing to change makes none', async () => {
        expect(await repo.changeHandles(HOST, {})).toBe('saved');
        expect(await rows()).toBe(0);
        expect(
          await repo.changeHandles(HOST, { venmo: { to: 'sample-dee' } }),
        ).toBe('saved');
        expect(await repo.handlesOf(HOST)).toEqual({ venmo: 'sample-dee' });
      });

      it('an old page changes nothing, and the same press twice is fine', async () => {
        await repo.saveHandles(HOST, { venmo: 'sample-dee' });
        const change = { venmo: { from: 'sample-dee', to: 'sample-two' } };
        expect(await repo.changeHandles(HOST, change)).toBe('saved');
        expect(await repo.changeHandles(HOST, change)).toBe('saved');
        expect(
          await repo.changeHandles(HOST, {
            venmo: { from: 'sample-dee', to: 'sample-three' },
            paypal: { to: 'sampledee' },
          }),
        ).toBe('changed');
        expect(await repo.handlesOf(HOST)).toEqual({ venmo: 'sample-two' });
        // Deleted in the other tab: the old page does not bring it back.
        await repo.deleteHandles(HOST);
        expect(
          await repo.changeHandles(HOST, {
            venmo: { from: 'sample-two', to: 'sample-three' },
          }),
        ).toBe('changed');
        expect(await rows()).toBe(0);
      });

      it('two tabs at the same moment: one is saved, the other is told', async () => {
        await repo.saveHandles(HOST, { venmo: 'sample-dee' });
        const answers = await Promise.all(
          ['sample-one', 'sample-two'].map((to) =>
            repo.changeHandles(HOST, { venmo: { from: 'sample-dee', to } }),
          ),
        );
        expect([...answers].sort()).toEqual(['changed', 'saved']);
        const first = await Promise.all(
          ['sample-one', 'sample-two'].map((to) =>
            repo.changeHandles(OTHER_HOST, { venmo: { to } }),
          ),
        );
        expect([...first].sort()).toEqual(['changed', 'saved']);
      });

      it('refuses what is not in its stored form', async () => {
        await expect(
          repo.changeHandles(HOST, { venmo: { to: '@sample-dee' } }),
        ).rejects.toThrow(RangeError);
        await expect(repo.changeHandles('x', {})).rejects.toThrow(RangeError);
        expect(await rows()).toBe(0);
      });
    });

    it('a fee and its handles are saved together or not at all', async () => {
      await repo.saveHandles(HOST, { zelle: 'dee@sample.example' });
      // A handle the store refuses: the fee is not left behind without it.
      await expect(
        repo.setFee(fee(), HOST, { venmo: { to: 'x"><script>' } }),
      ).rejects.toThrow(RangeError);
      expect(await repo.feeForEvent('312000001')).toBeUndefined();
      expect(await actions()).toEqual([]);
      expect(await repo.handlesOf(HOST)).toEqual({
        zelle: 'dee@sample.example',
      });
      // A fee the store refuses: the handles sent with it are not saved.
      await repo.setFee(fee(), HOST);
      await expect(
        repo.setFee(fee({ hostMemberId: OTHER_HOST }), OTHER_HOST, {
          venmo: { to: 'other-host' },
        }),
      ).rejects.toThrow(FeeOwnerError);
      expect(await repo.handlesOf(OTHER_HOST)).toEqual({});
      // And both together when both are good.
      await repo.setFee(fee({ amountCents: 2000 }), HOST, {
        venmo: { to: 'sample-dee' },
      });
      expect((await repo.feeForEvent('312000001'))?.amountCents).toBe(2000);
      expect(await repo.handlesOf(HOST)).toEqual({
        venmo: 'sample-dee',
        zelle: 'dee@sample.example',
      });
    });

    it('a fee write that fails after the handle write leaves no handle behind', async () => {
      // The handles are written first, inside the transaction. Each of
      // these fails at the fee write that follows.
      await repo.setFee(fee(), HOST);
      // 1. Another host's fee: refused after their handles were written.
      await expect(
        repo.setFee(fee({ hostMemberId: OTHER_HOST }), OTHER_HOST, {
          venmo: { to: 'other-host' },
          zelle: { to: 'other@sample.example' },
        }),
      ).rejects.toThrow(FeeOwnerError);
      expect(await repo.handlesOf(OTHER_HOST)).toEqual({});
      expect(
        (await pool.query('SELECT 1 FROM host_pay_handles')).rowCount,
      ).toBe(0);
      // 2. Terms the table refuses (its own check, past the form's).
      await expect(
        repo.setFee(fee({ meetupEventId: '312000009', amountCents: 0 }), HOST, {
          venmo: { to: 'sample-dee' },
        }),
      ).rejects.toThrow();
      expect(await repo.handlesOf(HOST)).toEqual({});
      expect(await repo.feeForEvent('312000009')).toBeUndefined();
      // 3. A host who already has handles keeps exactly those.
      await repo.saveHandles(HOST, { paypal: 'sampledee' });
      await expect(
        repo.setFee(fee({ meetupEventId: '312000009', amountCents: 0 }), HOST, {
          venmo: { to: 'sample-dee' },
          paypal: { from: 'sampledee', to: 'changed' },
        }),
      ).rejects.toThrow();
      expect(await repo.handlesOf(HOST)).toEqual({ paypal: 'sampledee' });
    });

    describe('a fee form older than the saved details', () => {
      const seen = { venmo: { from: 'sample-dee', to: 'sample-dee' } };
      const refused = async (changes: HandleChanges) => {
        await expect(
          repo.setFee(fee({ amountCents: 2000 }), HOST, changes),
        ).rejects.toThrow(HandlesChangedError);
      };

      it('does not bring back a deleted one, nor leave a fee behind', async () => {
        await repo.saveHandles(HOST, { venmo: 'sample-dee' });
        await repo.deleteHandles(HOST);
        await refused(seen);
        expect(await repo.handlesOf(HOST)).toEqual({});
        expect(await repo.feeForEvent('312000001')).toBeUndefined();
        expect(
          (await pool.query('SELECT 1 FROM host_pay_handles')).rowCount,
        ).toBe(0);
        expect(await actions()).toEqual(['handles_delete']);
      });

      it('does not overwrite a corrected one, nor change the fee, nor save the rest', async () => {
        await repo.setFee(fee(), HOST, { venmo: { to: 'sample-dee' } });
        await repo.changeHandles(HOST, {
          venmo: { from: 'sample-dee', to: 'sample-right' },
        });
        await refused({ ...seen, zelle: { to: 'dee@sample.example' } });
        await refused({ venmo: { from: 'sample-dee', to: 'sample-other' } });
        expect(await repo.handlesOf(HOST)).toEqual({ venmo: 'sample-right' });
        expect((await repo.feeForEvent('312000001'))?.amountCents).toBe(1500);
        expect(await actions()).toEqual(['set']);
      });

      it('names which ones, and a detail that is already as wanted is fine', async () => {
        await repo.saveHandles(HOST, { venmo: 'sample-dee' });
        await expect(
          repo.setFee(fee(), HOST, {
            venmo: { to: 'sample-dee' },
            zelle: { from: 'old@sample.example', to: 'dee@sample.example' },
          }),
        ).rejects.toMatchObject({ methods: ['zelle'] });
        await repo.setFee(fee(), HOST, { venmo: { to: 'sample-dee' } });
        expect(await actions()).toEqual(['set']);
      });

      it('at the same moment as a deletion: whichever is first, it stays deleted', async () => {
        for (let round = 0; round < 5; round += 1) {
          /* eslint-disable no-await-in-loop */
          await repo.saveHandles(HOST, { venmo: 'sample-dee' });
          await Promise.allSettled([
            repo.setFee(fee(), HOST, seen),
            repo.deleteHandles(HOST),
          ]);
          expect(await repo.handlesOf(HOST)).toEqual({});
          /* eslint-enable no-await-in-loop */
        }
      });
    });

    it('two hosts saving the first fee for one event at once: one owns it, the other is refused', async () => {
      for (let round = 0; round < 5; round += 1) {
        const meetupEventId = String(312000100 + round);
        // eslint-disable-next-line no-await-in-loop
        const results = await Promise.allSettled([
          repo.setFee(fee({ meetupEventId }), HOST, {
            venmo: { to: 'sample-dee' },
          }),
          repo.setFee(
            fee({ meetupEventId, hostMemberId: OTHER_HOST, amountCents: 900 }),
            OTHER_HOST,
            { venmo: { to: 'other-host' } },
          ),
        ]);
        const won: unknown[] = [];
        const lost: unknown[] = [];
        for (const result of results) {
          if (result.status === 'fulfilled') {
            won.push(result.value);
          } else {
            lost.push(result.reason);
          }
        }
        expect(won).toHaveLength(1);
        expect(lost).toHaveLength(1);
        expect(lost[0]).toBeInstanceOf(FeeOwnerError);
        // eslint-disable-next-line no-await-in-loop
        expect(await repo.feeForEvent(meetupEventId)).toEqual(won[0]);
        // eslint-disable-next-line no-await-in-loop
        const rows = await pool.query(
          'SELECT 1 FROM event_fees WHERE meetup_event_id = $1',
          [meetupEventId],
        );
        expect(rows.rowCount).toBe(1);
      }
      // One 'set' per event, by whoever won it.
      expect(await actions()).toEqual(['set', 'set', 'set', 'set', 'set']);
    });

    it('the same host saving the first fee twice at once makes one fee', async () => {
      const [a, b] = await Promise.all([
        repo.setFee(fee(), HOST),
        repo.setFee(fee({ amountCents: 2000 }), HOST),
      ]);
      expect(a.id).toBe(b.id);
      expect(a.slug).toBe(b.slug);
      expect((await actions()).sort()).toEqual(['change', 'set']);
    });

    it('the stored start can follow an event that moved', async () => {
      const made = await repo.setFee(fee(), HOST);
      const moved = new Date('2026-12-18T18:00:00Z');
      expect(await repo.refreshEventStart(made.id, made.eventStart)).toBe(
        false,
      );
      expect(await repo.refreshEventStart(made.id, moved)).toBe(true);
      expect((await repo.feeForEvent('312000001'))?.eventStart).toEqual(moved);
      expect(await repo.refreshEventStart('999999', moved)).toBe(false);
      await expect(
        repo.refreshEventStart(made.id, new Date('nope')),
      ).rejects.toThrow(RangeError);
      // Not a change of terms: nothing is added to the trail.
      expect(await actions()).toEqual(['set']);
    });

    it('fees to settle: active ones, and removed ones somebody paid for', async () => {
      const set = (meetupEventId: string, over: Partial<NewEventFee> = {}) =>
        repo.setFee(fee({ meetupEventId, ...over }), over.hostMemberId ?? HOST);
      const active = await set('1');
      const paid = await set('2');
      const opened = await set('3');
      await set('4', { hostMemberId: OTHER_HOST });
      await repo.openPayment(paid.id, ANN, 1);
      await repo.sayPaid(paid.id, ANN, 'venmo', 1, 1500);
      await repo.openPayment(opened.id, ANN, 1);
      await repo.removeFee(paid.id, HOST);
      await repo.removeFee(opened.id, HOST);
      expect((await repo.feesToSettle(HOST)).map((f) => f.id)).toEqual([
        active.id,
        paid.id,
      ]);
      await expect(repo.feesToSettle('x')).rejects.toThrow(RangeError);
    });

    it('taking a fee off Home: by its host alone, never moved back or past now', async () => {
      const made = await repo.setFee(fee(), HOST);
      expect(made.offHomeAt).toBeNull();
      const seen = new Date(Date.now() - 60_000);
      const stored = async () =>
        (await repo.feeForEvent('312000001'))?.offHomeAt?.getTime() ?? 0;
      expect(await repo.takeOffHome(made.id, OTHER_HOST, seen)).toBe(false);
      expect(await stored()).toBe(0);
      expect(await repo.takeOffHome(made.id, HOST, seen)).toBe(true);
      expect(await stored()).toBe(seen.getTime());
      // An older page pressed later.
      await repo.takeOffHome(made.id, HOST, new Date(seen.getTime() - DAY));
      expect(await stored()).toBe(seen.getTime());
      await repo.takeOffHome(made.id, HOST, new Date(Date.now() + DAY));
      expect(await stored()).toBeLessThanOrEqual(Date.now() + 5_000);
      await expect(
        repo.takeOffHome(made.id, HOST, new Date('nope')),
      ).rejects.toThrow(RangeError);
      // Not a change of money or terms: nothing is added to the trail.
      expect(await actions()).toEqual(['set']);
      // Set anew, for an event that is on again: it starts afresh.
      expect((await repo.setFee(fee(), HOST)).offHomeAt).toBeNull();
    });

    it('another host cannot take over a fee', async () => {
      const made = await repo.setFee(fee(), HOST);
      await expect(
        repo.setFee(
          fee({ hostMemberId: OTHER_HOST, amountCents: 100 }),
          OTHER_HOST,
        ),
      ).rejects.toThrow(FeeOwnerError);
      expect(await repo.feeForEvent('312000001')).toEqual(made);
      expect(await actions()).toEqual(['set']);
    });

    it('a slug that is taken is drawn again', async () => {
      const slugs = codes('k3x9mm', 'k3x9mm', 'p7w2bb');
      const drawing = new PostgresEventFeeRepository(pool, { newSlug: slugs });
      const first = await drawing.setFee(fee(), HOST);
      const second = await drawing.setFee(
        fee({ meetupEventId: '312000002' }),
        HOST,
      );
      expect([first.slug, second.slug]).toEqual(['k3x9mm', 'p7w2bb']);
    });

    it('removing keeps the row and the address; setting again brings it back', async () => {
      const made = await repo.setFee(fee(), HOST);
      // Not theirs to remove.
      expect(await repo.removeFee(made.id, OTHER_HOST)).toBe(false);
      expect(await repo.removeFee(made.id, HOST)).toBe(true);
      expect(await repo.removeFee(made.id, HOST)).toBe(false);
      expect((await repo.feeBySlug(made.slug))?.state).toBe('removed');
      // Still listed for its event: the slot stays its host's.
      expect(await repo.feesForEvents(['312000001'])).toMatchObject([
        { id: made.id, state: 'removed', hostMemberId: HOST },
      ]);
      expect(await repo.feesOfHost(HOST)).toEqual([]);
      const again = await repo.setFee(fee(), HOST);
      expect(again).toMatchObject({
        id: made.id,
        slug: made.slug,
        state: 'active',
      });
      expect(await actions()).toEqual(['set', 'remove', 'set']);
    });

    it('openPayment gives one code per attendee and keeps it', async () => {
      const made = await repo.setFee(fee(), HOST);
      const first = await repo.openPayment(made.id, ANN, 1);
      expect(first).toMatchObject({
        feeId: made.id,
        meetupMemberId: ANN,
        state: 'unpaid',
        method: null,
        people: 1,
        amountCents: null,
        saidAt: null,
        settledAt: null,
      });
      expect(first.code).toMatch(/^[BCDFGHJKMNPQRSTVWXYZ2-9]{4}$/);
      expect(first.openedAt).toBeInstanceOf(Date);
      const second = await repo.openPayment(made.id, ANN, 1);
      expect(second.code).toBe(first.code);
      expect((await actions()).filter((a) => a === 'open')).toHaveLength(1);
      // A guest added since: the count follows, the code stays.
      const third = await repo.openPayment(made.id, ANN, 2);
      expect(third).toMatchObject({ code: first.code, people: 2 });
      expect(await repo.paymentsOf(made.id)).toEqual([third]);
      expect((await actions()).filter((a) => a === 'open')).toHaveLength(1);
    });

    it('two openings at once make one row and one code', async () => {
      const made = await repo.setFee(fee(), HOST);
      const rows = await Promise.all(
        Array.from({ length: 6 }, () => repo.openPayment(made.id, ANN, 1)),
      );
      expect(new Set(rows.map((row) => row.code)).size).toBe(1);
      expect(await repo.paymentsOf(made.id)).toHaveLength(1);
      expect((await actions()).filter((a) => a === 'open')).toHaveLength(1);
    });

    it('codes are unique across events', async () => {
      const drawing = new PostgresEventFeeRepository(pool, {
        newPayCode: codes('K7Q2', 'K7Q2', 'B9HS'),
      });
      const one = await drawing.setFee(fee(), HOST);
      const two = await drawing.setFee(
        fee({ meetupEventId: '312000002' }),
        HOST,
      );
      expect((await drawing.openPayment(one.id, ANN, 1)).code).toBe('K7Q2');
      expect((await drawing.openPayment(two.id, BEN, 1)).code).toBe('B9HS');
    });

    it('ten collisions in a row fail loudly', async () => {
      const drawing = new PostgresEventFeeRepository(pool, {
        newPayCode: codes('K7Q2'),
      });
      const made = await drawing.setFee(fee(), HOST);
      await drawing.openPayment(made.id, ANN, 1);
      await expect(drawing.openPayment(made.id, BEN, 1)).rejects.toThrow(
        /code/,
      );
      expect(await repo.paymentsOf(made.id)).toHaveLength(1);
    });

    it('an attendee says they paid, and takes it back, each with a trail row', async () => {
      const made = await repo.setFee(fee(), HOST);
      expect(await repo.paymentOf(made.id, ANN)).toBeUndefined();
      // No row yet: nothing to say.
      expect(await repo.sayPaid(made.id, ANN, 'venmo', 1, 1500)).toBe('none');
      const opened = await repo.openPayment(made.id, ANN, 1);
      expect(await repo.unsay(made.id, ANN)).toBe('already');
      expect(await repo.sayPaid(made.id, ANN, 'venmo', 1, 1500)).toBe('said');
      const said = await repo.paymentOf(made.id, ANN);
      expect(said).toMatchObject({
        code: opened.code,
        state: 'says_paid',
        method: 'venmo',
        settledAt: null,
      });
      expect(said?.saidAt).toBeInstanceOf(Date);
      // Twice is once.
      expect(await repo.sayPaid(made.id, ANN, 'zelle', 1, 1500)).toBe(
        'already',
      );
      expect((await repo.paymentOf(made.id, ANN))?.method).toBe('venmo');
      expect(await repo.unsay(made.id, ANN)).toBe('unsaid');
      expect(await repo.paymentOf(made.id, ANN)).toMatchObject({
        state: 'unpaid',
        method: null,
        saidAt: null,
      });
      expect((await actions()).slice(1)).toEqual(['open', 'say_paid', 'unsay']);
      const trail = await repo.auditOf(made.id);
      expect(trail.find((row) => row.action === 'say_paid')).toMatchObject({
        actor: ANN,
        meetupMemberId: ANN,
        detail: 'venmo, 1500 cents',
      });
      // Nobody else's row moves.
      expect(await repo.sayPaid(made.id, BEN, 'venmo', 1, 1500)).toBe('none');
    });

    it("a row the host has settled is not the attendee's to change", async () => {
      const made = await repo.setFee(fee(), HOST);
      await repo.openPayment(made.id, ANN, 1);
      await repo.sayPaid(made.id, ANN, 'venmo', 1, 1500);
      await pool.query(
        `UPDATE event_fee_payments SET state = 'paid', settled_at = now()
          WHERE fee_id = $1 AND meetup_member_id = $2`,
        [made.id, ANN],
      );
      expect(await repo.unsay(made.id, ANN)).toBe('settled');
      expect(await repo.sayPaid(made.id, ANN, 'paypal', 1, 1500)).toBe(
        'settled',
      );
      expect(await repo.paymentOf(made.id, ANN)).toMatchObject({
        state: 'paid',
        method: 'venmo',
      });
      expect((await actions()).filter((a) => a === 'unsay')).toEqual([]);
    });

    it('the fee changed since they looked: nothing is said, and the trail stays as it was', async () => {
      const made = await repo.setFee(fee({ amountCents: 2500 }), HOST);
      await repo.openPayment(made.id, ANN, 1);
      await repo.setFee(fee({ amountCents: 3000 }), HOST);
      const before = await actions();
      expect(await repo.sayPaid(made.id, ANN, 'venmo', 1, 2500)).toBe(
        'changed',
      );
      expect(await repo.paymentOf(made.id, ANN)).toMatchObject({
        state: 'unpaid',
        method: null,
        amountCents: null,
        saidAt: null,
      });
      expect(await actions()).toEqual(before);
      expect(await repo.sayPaid(made.id, ANN, 'venmo', 1, 3000)).toBe('said');
      // Said already: the amount no longer matters.
      expect(await repo.sayPaid(made.id, ANN, 'venmo', 1, 2500)).toBe(
        'already',
      );
      await expect(
        repo.sayPaid(made.id, ANN, 'venmo', 1, 25.5),
      ).rejects.toThrow(RangeError);
    });

    it('nothing is said on a removed fee, or with a made-up way to pay', async () => {
      const made = await repo.setFee(fee(), HOST);
      await repo.openPayment(made.id, ANN, 1);
      await expect(
        repo.sayPaid(made.id, ANN, 'cash' as never, 1, 1500),
      ).rejects.toThrow(RangeError);
      await repo.removeFee(made.id, HOST);
      expect(await repo.sayPaid(made.id, ANN, 'venmo', 1, 1500)).toBe('none');
      expect(await repo.unsay(made.id, ANN)).toBe('none');
      expect((await repo.paymentOf(made.id, ANN))?.state).toBe('unpaid');
    });

    it('no payment row for a fee that is removed or unknown', async () => {
      const made = await repo.setFee(fee(), HOST);
      await repo.removeFee(made.id, HOST);
      await expect(repo.openPayment(made.id, ANN, 1)).rejects.toThrow();
      await expect(repo.openPayment('999999', ANN, 1)).rejects.toThrow();
      expect(await repo.paymentsOf(made.id)).toEqual([]);
    });

    it('the audit table refuses UPDATE and DELETE', async () => {
      await repo.setFee(fee(), HOST);
      await expect(
        pool.query('UPDATE event_fee_events SET actor = $1', ['x']),
      ).rejects.toThrow(/append-only/);
      await expect(pool.query('DELETE FROM event_fee_events')).rejects.toThrow(
        /append-only/,
      );
    });

    it('the audit never holds a handle', async () => {
      await repo.saveHandles(HOST, {
        venmo: 'sample-dee',
        paypal: 'sampledee',
        zelle: 'dee@sample.example',
        cashapp: 'samplecash',
      });
      const made = await repo.setFee(fee(), HOST);
      await repo.setFee(fee({ amountCents: 2500 }), HOST);
      await repo.openPayment(made.id, ANN, 1);
      await repo.deleteHandles(HOST);
      const trail = await repo.auditOf(made.id);
      expect(trail.map((row) => row.action)).toEqual(['set', 'change', 'open']);
      expect(trail.map((row) => row.actor)).toEqual([HOST, HOST, ANN]);
      expect(trail[2].meetupMemberId).toBe(ANN);
      const all = await pool.query<{ detail: string | null }>(
        'SELECT detail FROM event_fee_events',
      );
      expect(all.rows).toHaveLength(4);
      for (const { detail } of all.rows) {
        expect(detail ?? '').not.toMatch(
          /sample-?dee|samplecash|sample\.example/,
        );
      }
    });

    it('purge removes fees whose event is over 90 days past, with their payments, and audit rows over 365 days old', async () => {
      const now = new Date('2027-06-01T00:00:00Z');
      const old = await repo.setFee(
        fee({ eventStart: new Date(now.getTime() - 91 * DAY) }),
        HOST,
      );
      const recent = await repo.setFee(
        fee({
          meetupEventId: '312000002',
          eventStart: new Date(now.getTime() - 89 * DAY),
        }),
        HOST,
      );
      await repo.openPayment(old.id, ANN, 1);
      await repo.openPayment(recent.id, ANN, 1);
      await pool.query(
        `INSERT INTO event_fee_events (fee_id, action, actor, at)
         VALUES ($1, 'set', $2, $3), ($1, 'change', $2, $4)`,
        [
          old.id,
          HOST,
          new Date(now.getTime() - 366 * DAY),
          new Date(now.getTime() - 364 * DAY),
        ],
      );
      const before = (await pool.query('SELECT 1 FROM event_fee_events'))
        .rowCount;

      expect(await repo.purge(now)).toEqual({ fees: 1, auditRows: 1 });

      expect(await repo.feeBySlug(old.slug)).toBeUndefined();
      expect(await repo.paymentsOf(old.id)).toEqual([]);
      expect(await repo.feeBySlug(recent.slug)).toBeDefined();
      expect(await repo.paymentsOf(recent.id)).toHaveLength(1);
      expect(
        (await pool.query('SELECT 1 FROM event_fee_events')).rowCount,
      ).toBe((before ?? 0) - 1);
      // Again: nothing left to remove, and the table is locked again.
      expect(await repo.purge(now)).toEqual({ fees: 0, auditRows: 0 });
      await expect(pool.query('DELETE FROM event_fee_events')).rejects.toThrow(
        /append-only/,
      );
    });

    it('a malformed id is refused before any query', async () => {
      const dead = new PostgresEventFeeRepository({
        query: () => {
          throw new Error('queried');
        },
        connect: () => {
          throw new Error('connected');
        },
      } as unknown as pg.Pool);
      const bad = "1' OR '1'='1";
      await expect(dead.handlesOf(bad)).rejects.toThrow(RangeError);
      await expect(dead.saveHandles(bad, {})).rejects.toThrow(RangeError);
      await expect(dead.deleteHandles(bad)).rejects.toThrow(RangeError);
      await expect(dead.feesOfHost(bad)).rejects.toThrow(RangeError);
      await expect(
        dead.setFee(fee({ hostMemberId: bad }), HOST),
      ).rejects.toThrow(RangeError);
      await expect(dead.setFee(fee(), bad)).rejects.toThrow(RangeError);
      await expect(
        dead.setFee(fee({ meetupEventId: 'abc' }), HOST),
      ).rejects.toThrow(RangeError);
      await expect(dead.openPayment('1', bad, 1)).rejects.toThrow(RangeError);
      await expect(dead.openPayment('x', ANN, 1)).rejects.toThrow(RangeError);
      await expect(dead.openPayment('1', ANN, 12)).rejects.toThrow(RangeError);
      await expect(dead.openPayment('1', ANN, 0)).rejects.toThrow(RangeError);
      await expect(dead.feeForEvent('abc')).resolves.toBeUndefined();
      await expect(dead.feeBySlug('NOPE')).resolves.toBeUndefined();
    });

    it('the tables refuse values the code would never write', async () => {
      const made = await repo.setFee(fee(), HOST);
      const refuses = (sql: string, params: unknown[]) =>
        expect(pool.query(sql, params)).rejects.toThrow(/check|violates/);
      await refuses('UPDATE event_fees SET amount_cents = 99 WHERE id = $1', [
        made.id,
      ]);
      await refuses(
        'UPDATE event_fees SET amount_cents = 20001 WHERE id = $1',
        [made.id],
      );
      await refuses('UPDATE event_fees SET pay_by_days = 4 WHERE id = $1', [
        made.id,
      ]);
      await refuses(`UPDATE event_fees SET covers = '' WHERE id = $1`, [
        made.id,
      ]);
      await refuses(`UPDATE event_fees SET methods = '{}' WHERE id = $1`, [
        made.id,
      ]);
      await refuses(`UPDATE event_fees SET methods = '{bank}' WHERE id = $1`, [
        made.id,
      ]);
      await refuses(
        'UPDATE event_fees SET tracker_member_id = host_member_id WHERE id = $1',
        [made.id],
      );
      await refuses(
        `INSERT INTO event_fee_payments (fee_id, meetup_member_id, code, people) VALUES ($1, $2, 'AAAA', 1)`,
        [made.id, ANN],
      );
      await refuses(
        `INSERT INTO event_fee_payments (fee_id, meetup_member_id, code, people) VALUES ($1, $2, 'K7Q2', 12)`,
        [made.id, ANN],
      );
      await refuses(
        `INSERT INTO event_fee_events (fee_id, action, actor, detail) VALUES ($1, 'set', $2, $3)`,
        [made.id, HOST, 'x'.repeat(201)],
      );
    });

    describe('a press on the paid list', () => {
      const versionOf = async (feeId: string, id = ANN) =>
        (await repo.paymentOf(feeId, id))?.version ?? 0;
      /** The row without its version, which only ever goes up. */
      const contentOf = async (feeId: string) => {
        const row = await repo.paymentOf(feeId, ANN);
        return row && { ...row, version: undefined };
      };
      /** By someone looking at the row as it is now, unless said otherwise. */
      const press = async (
        feeId: string,
        action: Tick['action'],
        expected: Tick['expect'],
        over: Partial<Tick> = {},
      ) =>
        repo.tick({
          version: await versionOf(feeId, over.meetupMemberId),
          feeId,
          meetupMemberId: ANN,
          actor: HOST,
          action,
          expect: expected,
          people: 1,
          amountCents: 1500 * (over.people ?? 1),
          ...over,
        });
      /** A fee Ann has opened and says she paid by Venmo. */
      const said = async (people = 1) => {
        const { id } = await repo.setFee(fee(), HOST);
        await repo.openPayment(id, ANN, people);
        await repo.sayPaid(id, ANN, 'venmo', people, 1500 * people);
        return id;
      };
      const trail = async (feeId: string) =>
        (await repo.auditOf(feeId)).map(
          (row) =>
            `${row.action} ${row.actor} ${row.meetupMemberId ?? '-'} ${row.detail ?? '-'}`,
        );

      it('confirm records who, when and how much; undo goes back to what they said', async () => {
        const id = await said(2);
        expect(await press(id, 'confirm', 'says_paid', { people: 2 })).toBe(
          true,
        );
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'paid',
          method: 'venmo',
          people: 2,
          amountCents: 3000,
          settledAt: expect.any(Date) as Date,
        });
        expect((await trail(id)).at(-1)).toBe(
          `confirm ${HOST} ${ANN} 3000 cents`,
        );
        expect(await press(id, 'undo', 'paid', { people: 2 })).toBe(true);
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'says_paid',
          method: 'venmo',
          people: 2,
          amountCents: 3000,
          settledAt: null,
        });
        expect((await trail(id)).at(-1)).toBe(
          `undo ${HOST} ${ANN} from paid, 3000 cents`,
        );
      });

      it('mark paid for someone who opened the page; undo makes them unpaid', async () => {
        const { id } = await repo.setFee(fee(), HOST);
        await repo.openPayment(id, ANN, 1);
        expect(await press(id, 'mark-paid', 'unpaid')).toBe(true);
        expect(await press(id, 'undo', 'paid')).toBe(true);
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'unpaid',
          method: null,
          amountCents: null,
        });
      });

      it('mark paid for someone who never opened the page makes their row, with a free code', async () => {
        const { id } = await repo.setFee(fee(), HOST);
        const drawn = new PostgresEventFeeRepository(pool, {
          newPayCode: codes('K7Q2', 'K7Q2', 'B9HS'),
        });
        await drawn.openPayment(id, BEN, 1);
        expect(
          await drawn.tick({
            feeId: id,
            meetupMemberId: ANN,
            actor: HOST,
            action: 'mark-paid',
            expect: 'unpaid',
            people: 2,
            amountCents: 3000,
            version: 0,
          }),
        ).toBe(true);
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'paid',
          code: 'B9HS',
          people: 2,
          amountCents: 3000,
          openedAt: null,
        });
        expect((await trail(id)).at(-1)).toBe(
          `mark_paid ${HOST} ${ANN} 3000 cents`,
        );
        // Their first visit is recorded, once, and keeps the row as it is.
        await repo.openPayment(id, ANN, 1);
        const again = await repo.openPayment(id, ANN, 1);
        expect(again).toMatchObject({
          state: 'paid',
          code: 'B9HS',
          people: 2,
          openedAt: expect.any(Date) as Date,
        });
        expect(
          (await trail(id)).filter((line) => line.startsWith(`open ${ANN}`)),
        ).toHaveLength(1);
      });

      it('refund, and undoing it, go between refunded and paid and keep the amount', async () => {
        const id = await said(2);
        await press(id, 'confirm', 'says_paid', { people: 2 });
        const paid = await contentOf(id);
        expect(paid?.refundedAt).toBeNull();
        expect(await press(id, 'refund', 'paid', { people: 2 })).toBe(true);
        // The day of the payment stays; the refund has its own.
        expect(await contentOf(id)).toEqual({
          ...paid,
          state: 'refunded',
          refundedAt: expect.any(Date) as Date,
        });
        expect(await press(id, 'undo', 'refunded', { people: 2 })).toBe(true);
        expect(await contentOf(id)).toEqual(paid);
        expect((await trail(id)).slice(-2)).toEqual([
          `refund ${HOST} ${ANN} 3000 cents`,
          `undo ${HOST} ${ANN} from refunded, 3000 cents`,
        ]);
      });

      it('a row in another state than the presser saw is left alone, with no trail', async () => {
        const id = await said();
        const before = await trail(id);
        expect(await press(id, 'mark-paid', 'unpaid')).toBe(false);
        expect(await press(id, 'undo', 'paid')).toBe(false);
        expect(await press(id, 'refund', 'paid')).toBe(false);
        // Not a state that action can act on at all.
        expect(await press(id, 'refund', 'says_paid')).toBe(false);
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'says_paid',
        });
        expect(await trail(id)).toEqual(before);
      });

      it('two presses at once: one counts, one trail row', async () => {
        const id = await said();
        const both = await Promise.all([
          press(id, 'confirm', 'says_paid'),
          press(id, 'confirm', 'says_paid'),
        ]);
        expect(both.sort()).toEqual([false, true]);
        const made = await Promise.all([
          press(id, 'mark-paid', 'unpaid', { meetupMemberId: BEN }),
          press(id, 'mark-paid', 'unpaid', { meetupMemberId: BEN }),
        ]);
        expect(made.sort()).toEqual([false, true]);
        expect(await actions()).toEqual([
          'set',
          'open',
          'say_paid',
          'confirm',
          'mark_paid',
        ]);
      });

      it("nobody but the fee's own host changes anything", async () => {
        const id = await said();
        expect(
          await press(id, 'confirm', 'says_paid', { actor: OTHER_HOST }),
        ).toBe(false);
        expect(
          await press(id, 'mark-paid', 'unpaid', {
            actor: OTHER_HOST,
            meetupMemberId: BEN,
          }),
        ).toBe(false);
        expect(await repo.paymentsOf(id)).toHaveLength(1);
        expect(await actions()).toEqual(['set', 'open', 'say_paid']);
      });

      it('what was recorded survives a later change of the fee', async () => {
        const id = await said(2);
        await press(id, 'confirm', 'says_paid', { people: 2 });
        await repo.setFee(fee({ amountCents: 2000 }), HOST);
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          amountCents: 3000,
        });
      });

      it('saying "I paid" records what was owed then; a dearer fee or a guest added later does not change it', async () => {
        const id = await said();
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'says_paid',
          people: 1,
          amountCents: 1500,
        });
        await repo.setFee(fee({ amountCents: 2000 }), HOST);
        expect(await repo.openPayment(id, ANN, 2)).toMatchObject({
          people: 1,
          amountCents: 1500,
        });
        // The amount the host did not see is refused, and nothing is recorded.
        const before = await trail(id);
        expect(
          await press(id, 'confirm', 'says_paid', { amountCents: 2000 }),
        ).toBe(false);
        expect(await trail(id)).toEqual(before);
        expect(await press(id, 'confirm', 'says_paid')).toBe(true);
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'paid',
          amountCents: 1500,
        });
        expect((await trail(id)).at(-1)).toBe(
          `confirm ${HOST} ${ANN} 1500 cents`,
        );
        // Taking it back forgets the amount: they owe today's again.
        await press(id, 'undo', 'paid');
        await repo.unsay(id, ANN);
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'unpaid',
          amountCents: null,
        });
      });

      it('marking paid with an amount that is no longer the fee does nothing, row or no row', async () => {
        const { id } = await repo.setFee(fee(), HOST);
        await repo.openPayment(id, ANN, 1);
        await repo.setFee(fee({ amountCents: 2000 }), HOST);
        expect(await press(id, 'mark-paid', 'unpaid')).toBe(false);
        expect(
          await press(id, 'mark-paid', 'unpaid', { meetupMemberId: BEN }),
        ).toBe(false);
        expect(await repo.paymentsOf(id)).toHaveLength(1);
        expect(
          await press(id, 'mark-paid', 'unpaid', { amountCents: 2000 }),
        ).toBe(true);
      });

      it('"I never got this": says paid goes back to unpaid, with its own trail line', async () => {
        const id = await said(2);
        const two = { people: 2 };
        // Both at once: one counts.
        const both = await Promise.all([
          press(id, 'not-received', 'says_paid', two),
          press(id, 'not-received', 'says_paid', two),
        ]);
        expect(both.sort()).toEqual([false, true]);
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'unpaid',
          method: null,
          amountCents: null,
          saidAt: null,
          notReceivedAt: expect.any(Date) as Date,
        });
        expect((await trail(id)).slice(-2)).toEqual([
          `say_paid ${ANN} ${ANN} venmo, 3000 cents`,
          `not_received ${HOST} ${ANN} 3000 cents`,
        ]);
        // Marked paid by mistake and undone: still not received.
        await press(id, 'mark-paid', 'unpaid', two);
        await press(id, 'undo', 'paid', two);
        expect((await repo.paymentOf(id, ANN))?.notReceivedAt).not.toBeNull();
        // Until they say they paid again.
        await repo.sayPaid(id, ANN, 'zelle', 2, 3000);
        expect((await repo.paymentOf(id, ANN))?.notReceivedAt).toBeNull();
      });

      it('confirm and "I never got this" at once: one counts', async () => {
        const id = await said();
        const both = await Promise.all([
          press(id, 'confirm', 'says_paid'),
          press(id, 'not-received', 'says_paid'),
        ]);
        expect(both.filter(Boolean)).toHaveLength(1);
        expect(await trail(id)).toHaveLength(4);
      });

      it('"I never got this" after a refund goes back to the refund', async () => {
        const id = await said();
        await press(id, 'confirm', 'says_paid');
        await press(id, 'refund', 'paid');
        const refunded = await contentOf(id);
        await repo.sayPaid(id, ANN, 'zelle', 1, 1500);
        expect((await repo.paymentOf(id, ANN))?.refundedBefore).toBe(true);
        await press(id, 'not-received', 'says_paid');
        expect(await contentOf(id)).toEqual({
          ...refunded,
          notReceivedAt: expect.any(Date) as Date,
        });
      });

      const how = async (feeId: string, over: Partial<PaidHow> = {}) =>
        repo.setPaidHow({
          version: await versionOf(feeId),
          feeId,
          meetupMemberId: ANN,
          actor: HOST,
          method: 'cash',
          seen: null,
          people: 1,
          amountCents: 1500,
          ...over,
        });

      it('paid how: saved with its own trail line, once for the same answer, and undone with the payment', async () => {
        const { id } = await repo.setFee(fee(), HOST);
        await press(id, 'mark-paid', 'unpaid');
        expect(await Promise.all([how(id), how(id)])).toEqual([true, true]);
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'paid',
          method: 'cash',
        });
        expect((await trail(id)).slice(-2)).toEqual([
          `mark_paid ${HOST} ${ANN} 1500 cents`,
          `paid_how ${HOST} ${ANN} not said to cash`,
        ]);
        // An older page, another answer: the newer one stays.
        expect(await how(id, { method: 'zelle' })).toBe(false);
        expect(await how(id, { method: 'zelle', seen: 'cash' })).toBe(true);
        expect((await trail(id)).at(-1)).toBe(
          `paid_how ${HOST} ${ANN} cash to zelle`,
        );
        await press(id, 'undo', 'paid');
        expect((await repo.paymentOf(id, ANN))?.method).toBeNull();
      });

      it('"I never got this" acts on "says paid" alone, never on a paid row', async () => {
        const id = await said();
        await press(id, 'confirm', 'says_paid');
        const before = await trail(id);
        expect(await press(id, 'not-received', 'paid')).toBe(false);
        expect((await repo.paymentOf(id, ANN))?.state).toBe('paid');
        expect(await trail(id)).toEqual(before);
      });

      it('said paid, not received, said paid again: a press from before does nothing', async () => {
        const id = await said();
        const old = { version: await versionOf(id) };
        expect(await press(id, 'not-received', 'says_paid', old)).toBe(true);
        expect(await repo.sayPaid(id, ANN, 'venmo', 1, 1500)).toBe('said');
        const row = await repo.paymentOf(id, ANN);
        const before = await trail(id);
        expect(await press(id, 'not-received', 'says_paid', old)).toBe(false);
        expect(await press(id, 'confirm', 'says_paid', old)).toBe(false);
        expect(await repo.paymentOf(id, ANN)).toEqual(row);
        // Taken back by the person and said again: another claim too.
        await repo.unsay(id, ANN);
        await repo.sayPaid(id, ANN, 'venmo', 1, 1500);
        const since = { version: row?.version };
        expect(await press(id, 'not-received', 'says_paid', since)).toBe(false);
        expect((await trail(id)).slice(0, before.length)).toEqual(before);
        expect(await trail(id)).toHaveLength(before.length + 2);
        expect(await press(id, 'not-received', 'says_paid')).toBe(true);
      });

      it('paid, taken back and paid again for the same amount: a press from before does nothing', async () => {
        const { id } = await repo.setFee(fee(), HOST);
        const none = { version: 0 };
        // No row yet, then one made by the press.
        expect(await press(id, 'mark-paid', 'unpaid', none)).toBe(true);
        const old = { version: await versionOf(id) };
        expect(await press(id, 'undo', 'paid', old)).toBe(true);
        expect(await press(id, 'mark-paid', 'unpaid', none)).toBe(false);
        expect(await press(id, 'mark-paid', 'unpaid')).toBe(true);
        const before = await trail(id);
        expect(await press(id, 'undo', 'paid', old)).toBe(false);
        expect(await press(id, 'refund', 'paid', old)).toBe(false);
        expect(await how(id, old)).toBe(false);
        expect(await trail(id)).toEqual(before);
        // A refund undone is another change; so is a refund made again.
        const paid = { version: await versionOf(id) };
        await press(id, 'refund', 'paid');
        const refunded = { version: await versionOf(id) };
        await press(id, 'undo', 'refunded');
        expect(await press(id, 'refund', 'paid', paid)).toBe(false);
        await press(id, 'refund', 'paid');
        expect(await press(id, 'undo', 'refunded', refunded)).toBe(false);
      });

      it('marking somebody paid who has no row yet makes one at version 1, not 0', async () => {
        const { id } = await repo.setFee(fee(), HOST);
        expect(await repo.paymentOf(id, ANN)).toBeUndefined();
        expect(await press(id, 'mark-paid', 'unpaid', { version: 0 })).toBe(
          true,
        );
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'paid',
          version: 1,
        });
        // So a second press from the page that showed no row does nothing.
        expect(await press(id, 'undo', 'paid', { version: 0 })).toBe(false);
      });

      it('each change by the person counts as one too: said, taken back, said again', async () => {
        const id = await said();
        expect(await versionOf(id)).toBe(1);
        // Saying it twice changes nothing.
        expect(await repo.sayPaid(id, ANN, 'venmo', 1, 1500)).toBe('already');
        expect(await versionOf(id)).toBe(1);
        await repo.unsay(id, ANN);
        expect(await versionOf(id)).toBe(2);
        await repo.sayPaid(id, ANN, 'venmo', 1, 1500);
        expect(await versionOf(id)).toBe(3);
      });

      it('opening the page and answering "Paid how?" leave the version as it is', async () => {
        const { id } = await repo.setFee(fee(), HOST);
        await repo.openPayment(id, ANN, 1);
        expect(await press(id, 'mark-paid', 'unpaid', { version: 0 })).toBe(
          true,
        );
        const paid = { version: await versionOf(id) };
        expect(await how(id, paid)).toBe(true);
        expect(await how(id, paid)).toBe(true);
        expect(await press(id, 'undo', 'paid', paid)).toBe(true);
      });

      it('two different answers at once: one counts', async () => {
        const { id } = await repo.setFee(fee(), HOST);
        await press(id, 'mark-paid', 'unpaid');
        const both = await Promise.all([how(id), how(id, { method: 'venmo' })]);
        expect(both.filter(Boolean)).toHaveLength(1);
        expect(await trail(id)).toHaveLength(3);
      });

      it('paid how, for someone who said how: Undo gives back their own words, also after a refund', async () => {
        const id = await said();
        await press(id, 'confirm', 'says_paid');
        await how(id, { seen: 'venmo' });
        await how(id, { method: 'zelle', seen: 'cash' });
        await press(id, 'refund', 'paid');
        const refunded = await contentOf(id);
        expect(refunded?.method).toBe('zelle');
        await press(id, 'mark-paid', 'refunded');
        await how(id);
        await press(id, 'undo', 'paid');
        expect(await contentOf(id)).toEqual(refunded);
        await press(id, 'undo', 'refunded');
        await press(id, 'undo', 'paid');
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'says_paid',
          method: 'venmo',
        });
      });

      it('paid how: only on a paid row, by its host, with a way this fee takes', async () => {
        const id = await said();
        expect(await how(id, { seen: 'venmo' })).toBe(false);
        await press(id, 'confirm', 'says_paid');
        const seen = 'venmo';
        expect(await how(id, { seen, actor: OTHER_HOST })).toBe(false);
        expect(await how(id, { seen, method: 'paypal' })).toBe(false);
        expect(await how(id, { seen, amountCents: 2000 })).toBe(false);
        expect(await how(id, { seen, people: 2 })).toBe(false);
        expect((await repo.paymentOf(id, ANN))?.method).toBe('venmo');
        await press(id, 'refund', 'paid');
        expect(await how(id, { seen })).toBe(false);
        await expect(
          how(id, { method: 'cheque' as PaidHow['method'] }),
        ).rejects.toThrow(RangeError);
      });

      it('refunded, then paid again: the new amount and day; undo goes back to the refund as it was', async () => {
        const id = await said();
        await press(id, 'confirm', 'says_paid');
        await press(id, 'refund', 'paid');
        const refunded = await contentOf(id);
        await repo.setFee(fee({ amountCents: 2000 }), HOST);
        const again = { people: 2, amountCents: 4000 };
        expect(await press(id, 'mark-paid', 'refunded', again)).toBe(true);
        const paid = await contentOf(id);
        expect(paid).toMatchObject({
          state: 'paid',
          code: refunded?.code,
          method: null,
          people: 2,
          amountCents: 4000,
          saidAt: null,
          refundedAt: null,
        });
        expect(paid?.settledAt?.getTime()).toBeGreaterThan(
          refunded?.settledAt?.getTime() ?? Infinity,
        );
        // The first payment and its refund are still in the trail.
        expect((await trail(id)).slice(-4)).toEqual([
          `confirm ${HOST} ${ANN} 1500 cents`,
          `refund ${HOST} ${ANN} 1500 cents`,
          `change ${HOST} - $20, due 2 days before, until-pay-by, venmo+zelle`,
          `mark_paid ${HOST} ${ANN} 4000 cents`,
        ]);
        expect(await press(id, 'undo', 'paid', again)).toBe(true);
        expect(await contentOf(id)).toEqual(refunded);
      });

      it('refunded, then they say they paid again, take it back, say it again and are confirmed', async () => {
        const id = await said();
        await press(id, 'confirm', 'says_paid');
        await press(id, 'refund', 'paid');
        const refunded = await contentOf(id);
        expect(await repo.sayPaid(id, ANN, 'zelle', 2, 3000)).toBe('said');
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'says_paid',
          method: 'zelle',
          people: 2,
          amountCents: 3000,
          settledAt: null,
          refundedAt: null,
        });
        expect(await repo.unsay(id, ANN)).toBe('unsaid');
        expect(await contentOf(id)).toEqual(refunded);
        await repo.sayPaid(id, ANN, 'zelle', 2, 3000);
        const two = { people: 2 };
        expect(await press(id, 'confirm', 'says_paid', two)).toBe(true);
        expect(await press(id, 'refund', 'paid', two)).toBe(true);
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'refunded',
          method: 'zelle',
          amountCents: 3000,
        });
      });

      it('refunded and the fee changed: saying they paid the old amount is "changed", not "settled"', async () => {
        const id = await said();
        await press(id, 'confirm', 'says_paid');
        await press(id, 'refund', 'paid');
        const refunded = await contentOf(id);
        await repo.setFee(fee({ amountCents: 2000 }), HOST);
        expect(await repo.sayPaid(id, ANN, 'zelle', 1, 1500)).toBe('changed');
        expect(await contentOf(id)).toEqual(refunded);
      });

      it('two refunds and a third payment: undoing step by step gives back each one as it was', async () => {
        const id = await said();
        await press(id, 'confirm', 'says_paid');
        const steps = [await contentOf(id)];
        await press(id, 'refund', 'paid');
        steps.push(await contentOf(id));
        await repo.setFee(fee({ amountCents: 2000 }), HOST);
        const second = { amountCents: 2000 };
        expect(await press(id, 'mark-paid', 'refunded', second)).toBe(true);
        steps.push(await contentOf(id));
        await press(id, 'refund', 'paid', second);
        steps.push(await contentOf(id));
        await repo.setFee(fee({ amountCents: 2500 }), HOST);
        expect(await repo.sayPaid(id, ANN, 'zelle', 1, 2500)).toBe('said');
        expect(await repo.unsay(id, ANN)).toBe('unsaid');
        expect(await contentOf(id)).toEqual(steps[3]);
        const third = { amountCents: 2500 };
        expect(await press(id, 'mark-paid', 'refunded', third)).toBe(true);

        expect(await press(id, 'undo', 'paid', third)).toBe(true);
        expect(await contentOf(id)).toEqual(steps[3]);
        expect(await press(id, 'undo', 'refunded', second)).toBe(true);
        expect(await contentOf(id)).toEqual(steps[2]);
        expect(await press(id, 'undo', 'paid', second)).toBe(true);
        expect(await contentOf(id)).toEqual(steps[1]);
        expect(await press(id, 'undo', 'refunded')).toBe(true);
        expect(await contentOf(id)).toEqual(steps[0]);
        expect(await press(id, 'undo', 'paid')).toBe(true);
        expect(await press(id, 'undo', 'says_paid')).toBe(false);
        expect(await press(id, 'not-received', 'says_paid')).toBe(true);
        // Nothing is left behind of either refund.
        expect(await repo.paymentOf(id, ANN)).toMatchObject({
          state: 'unpaid',
          amountCents: null,
          refundedAt: null,
        });
        const { rows } = await pool.query(
          'SELECT earlier FROM event_fee_payments WHERE fee_id = $1',
          [id],
        );
        expect(rows).toEqual([{ earlier: null }]);
      });

      it('a removed fee can be settled, but nobody new is added', async () => {
        const id = await said();
        await repo.removeFee(id, HOST);
        expect(await press(id, 'confirm', 'says_paid')).toBe(true);
        expect(await press(id, 'refund', 'paid')).toBe(true);
        expect(
          await press(id, 'mark-paid', 'unpaid', { meetupMemberId: BEN }),
        ).toBe(false);
      });
    });
  },
);
