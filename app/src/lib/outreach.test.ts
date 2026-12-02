import { describe, expect, it } from 'vitest';
import type { Dossier, OutreachEvent } from '../types';
import { buildEventIndex } from './status';
import { account, contact, ev } from './testUtils';
import {
  DAY_MS,
  buildFirstTouchQueue,
  buildFollowUpQueue,
  contactBlockReason,
  filterQueue,
  nextFollowUpStep,
  parseHostingerSentUid,
  replyTarget,
} from './outreach';
import { isDuplicatePageSend } from './events';
import { SIGNOFF, validateDraft, type DraftFact } from './drafting';

const NOW = Date.parse('2026-11-30T00:00:00Z');
const daysAgo = (d: number) => new Date(NOW - d * DAY_MS).toISOString();
const sent = (contactId: string, accountId: string, d: number, extra: Partial<OutreachEvent> = {}) =>
  ev('sent', { channel: 'email', contactId, accountId, date: daysAgo(d), subject: 'Idea for X', ...extra });
const opts = { now: NOW, gap1: 5, gap2: 7 };

describe('follow-up sequence', () => {
  it('picks the next step from what was sent', () => {
    expect(nextFollowUpStep([])).toBeNull();
    expect(nextFollowUpStep([sent('c', 'a', 9)])).toBe('followUp');
    expect(nextFollowUpStep([sent('c', 'a', 9, { subject: 'Re: Idea for X' })])).toBe('followUp2');
    expect(nextFollowUpStep([sent('c', 'a', 9), sent('c', 'a', 3)])).toBe('followUp2');
    expect(nextFollowUpStep([sent('c', 'a', 20), sent('c', 'a', 10), sent('c', 'a', 2)])).toBeNull();
  });

  it('is due only after the configured gap', () => {
    const c = contact('a--c', { email: 'c@a.com' });
    const a = account('a', [c]);
    const notYet = buildEventIndex([a], [sent(c.id, a.id, 4)]);
    expect(buildFollowUpQueue([a], notYet, {}, opts)).toHaveLength(0);
    const due = buildEventIndex([a], [sent(c.id, a.id, 5)]);
    const q = buildFollowUpQueue([a], due, {}, opts);
    expect(q).toHaveLength(1);
    expect(q[0]!.step).toBe('followUp');
    expect(q[0]!.daysSince).toBe(5);
    // follow-up 2 waits gap2 (7) days after follow-up 1
    const fu1 = buildEventIndex([a], [sent(c.id, a.id, 12), sent(c.id, a.id, 6)]);
    expect(buildFollowUpQueue([a], fu1, {}, opts)).toHaveLength(0);
    const fu2 = buildEventIndex([a], [sent(c.id, a.id, 14), sent(c.id, a.id, 7)]);
    expect(buildFollowUpQueue([a], fu2, {}, opts)[0]!.step).toBe('followUp2');
  });

  it('drops contacts whose account replied or met after the first email', () => {
    const c = contact('a--c', { email: 'c@a.com' });
    const a = account('a', [c]);
    const idx = buildEventIndex([a], [sent(c.id, a.id, 10), ev('reply', { accountId: a.id, date: daysAgo(8) })]);
    expect(buildFollowUpQueue([a], idx, {}, opts)).toHaveLength(0);
    const meet = buildEventIndex([a], [sent(c.id, a.id, 10), ev('meeting', { accountId: a.id, date: daysAgo(1) })]);
    expect(buildFollowUpQueue([a], meet, {}, opts)).toHaveLength(0);
  });

  it('never queues bounced, do-not-contact, likely-left or email-less contacts', () => {
    const bounced = contact('a--b', { email: 'b@a.com' });
    const dnc = contact('a--d', { email: 'd@a.com', notes: 'Rejected Vert on LinkedIn. Do not contact.' });
    const left = contact('a--l', { email: 'l@a.com', likelyLeft: true });
    const noEmail = contact('a--n');
    const a = account('a', [bounced, dnc, left, noEmail]);
    const idx = buildEventIndex(
      [a],
      [
        sent(bounced.id, a.id, 10, { snippet: 'Bounced: undeliverable' }),
        sent(dnc.id, a.id, 10),
        sent(left.id, a.id, 10),
      ],
    );
    expect(buildFollowUpQueue([a], idx, {}, opts)).toHaveLength(0);
    expect(contactBlockReason(dnc)).toMatch(/Do not contact/);
    expect(contactBlockReason(left)).toMatch(/left/);
    expect(contactBlockReason(noEmail)).toMatch(/No email/);
    expect(contactBlockReason(bounced, idx.byContact.get(bounced.id))).toMatch(/bounced/);
  });
});

describe('first-touch queue', () => {
  it('only includes never-contacted accounts with an emailable person, preferring the dossier recipient', () => {
    const c1 = contact('a--1', { email: 'one@a.com', isPrimary: true });
    const c2 = contact('a--2', { email: 'two@a.com' });
    const a = account('a', [c1, c2]);
    const b = account('b', [contact('b--1', { email: 'x@b.com' })]);
    const z = account('z', [contact('z--1', { likelyLeft: true, email: 'z@z.com' })]);
    const dossier = { accountId: 'a', drafts: { first: { contactId: 'a--2', subject: 's', body: 'b', claimIds: [] } } } as unknown as Dossier;
    const idx = buildEventIndex([a, b, z], [sent('b--1', 'b', 3)]);
    const q = buildFirstTouchQueue([a, b, z], idx, { a: dossier });
    expect(q.map((i) => i.account.id)).toEqual(['a']);
    expect(q[0]!.contact.id).toBe('a--2');
    expect(q[0]!.dossier).toBe(dossier);
  });

  it('filters by grade and section', () => {
    const mk = (id: string, grade: 'A' | 'B' | 'C' | 'D', type: 'firm' | 'internal') =>
      account(id, [contact(`${id}--c`, { email: `c@${id}.com` })], { grade, type });
    const accts = [mk('a', 'A', 'firm'), mk('b', 'B', 'internal'), mk('c', 'D', 'firm')];
    const q = buildFirstTouchQueue(accts, buildEventIndex(accts, []), {});
    const f = (section: 'all' | 'firm', grades: ('A' | 'B' | 'C' | 'D')[]) =>
      filterQueue(q, { section, grades, city: '', state: '' }).map((i) => i.account.id);
    expect(f('all', [])).toEqual(['a', 'b', 'c']);
    expect(f('all', ['A', 'B'])).toEqual(['a', 'b']);
    expect(f('firm', ['A', 'B'])).toEqual(['a']);
  });
});

describe('threading and dedupe', () => {
  it('replies to the newest Hostinger-sent email', () => {
    expect(parseHostingerSentUid('hostinger:INBOX.Sent:152')).toBe(152);
    expect(parseHostingerSentUid('gmail:abc')).toBeNull();
    expect(parseHostingerSentUid('hostinger:INBOX.Sent:0')).toBeNull();
    const sends = [
      sent('c', 'a', 10, { id: 'hostinger:INBOX.Sent:40' }),
      sent('c', 'a', 3, { id: 'hostinger:INBOX.Sent:90' }),
      sent('c', 'a', 1, { id: 'manual:123', source: 'page-send' }),
    ];
    expect(replyTarget(sends)).toEqual({ uid: 90, folder: 'INBOX.Sent' });
    expect(replyTarget([sent('c', 'a', 1, { id: 'gmail:x' })])).toBeNull();
  });

  it('drops a page-send once the mailbox import has the same email', () => {
    const pageSend = ev('sent', { source: 'page-send', counterpartyEmails: ['Jo@A.com'], subject: ' Re: Idea ', date: daysAgo(1) });
    const imported = ev('sent', { source: 'hostinger', counterpartyEmails: ['jo@a.com'], subject: 're: idea', date: daysAgo(1.5) });
    expect(isDuplicatePageSend(pageSend, [imported])).toBe(true);
    expect(isDuplicatePageSend(pageSend, [{ ...imported, subject: 'Other' }])).toBe(false);
    expect(isDuplicatePageSend(pageSend, [{ ...imported, date: daysAgo(5) }])).toBe(false);
    expect(isDuplicatePageSend({ ...pageSend, source: 'manual' }, [imported])).toBe(false);
  });
});

describe('draft validation', () => {
  const facts = new Map<string, DraftFact>([
    ['C1', { id: 'C1', text: 'Firm has 12 staff', category: 'firm', source: 'site' }],
    ['C2', { id: 'C2', text: 'Jo posted about BAS season', category: 'person', source: 'LinkedIn' }],
  ]);
  const words = (n: number) => Array.from({ length: n }, () => 'word').join(' ');
  const body = (n: number, extra = '') => `Hi Jo,\n\n${words(n)}${extra}\n\n${SIGNOFF}`;
  const jo = contact('a--jo', { name: 'Jo Smith', email: 'jo@a.com' });

  it('accepts a grounded draft', () => {
    expect(validateDraft({ subject: 'S', body: body(70, ' with 12 staff.'), claimIds: ['C1', 'C2'] }, { step: 'first', facts, researched: true, contact: jo })).toEqual([]);
  });

  it('flags each rule', () => {
    const issues = validateDraft(
      { subject: '', body: `Hi Sam,\n\nI hope this finds you well. 99 clients. https://x.com`, claimIds: ['C9'] },
      { step: 'first', facts, researched: true, contact: { ...jo, notes: 'Do not contact' } },
    );
    const text = issues.join('\n');
    for (const re of [/Subject is empty/, /sign-off/, /words/, /fewer than 2/, /unknown fact/, /banned phrase/, /link outside/, /“99”/, /Do not contact/, /Greeting addresses “Sam”/]) {
      expect(text).toMatch(re);
    }
  });
});
