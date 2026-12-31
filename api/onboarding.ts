import type { VercelRequest, VercelResponse } from '@vercel/node';
import { randomBytes } from 'node:crypto';
import { Resend } from 'resend';
import { countOf, ipOf, qotion, tooMany, type Row } from './_qotion.js';

/**
 * /api/onboarding — the record behind jtylerray.com/client-onboarding.
 *
 *   POST {action:"start", firstName, lastName, email, phone, company, website}
 *        → creates a record, emails the client their private link, tells Tyler
 *   GET  ?id=…                → the record
 *   PUT  {id, answers, summary, progress, base, tab, n} → autosave
 *   POST {action:"submit", …the same}
 *        → marks it sent and mails Tyler the access list, red items first
 *
 * WHERE THINGS LIVE
 *  - Qotion is the record, in two databases on the "Leads and clients" page.
 *    "Onboarding" is the one Tyler reads: a row per client, updated while they
 *    work, with the full answers added to the page on every send.
 *    "Onboarding link data" is the one this function reads: the saved record
 *    as JSON, found by the link's id. They are separate so nothing Tyler types
 *    or tidies in the first can break a client's link. QOTION_API_TOKEN;
 *    without it nothing can be saved, and every call fails.
 *  - The Google Sheet, if set up, is a second view: one row per client, upserted by id on
 *    start, on submit, and at most every five minutes while they work.
 *    ONBOARDING_SHEET_WEBHOOK_URL, script in Resources/onboarding-sheet.gs.
 *  - Resend sends the emails (RESEND_API_KEY, ONBOARDING_FROM or RESEND_FROM,
 *    NOTIFY_EMAIL). The sender must be on a verified domain: the client gets an email too,
 *    and Resend's sandbox sender only delivers to the account owner.
 *  - GHL_ONBOARDING_WEBHOOK_URL, if set, gets the same payload on start and
 *    submit, so a GHL workflow can text Tyler. Unset, it is skipped.
 *
 * Two devices can have the same link open. Every save says which version it
 * started from (base), which page sent it (tab) and in what order (n). A save
 * built on an older version than the record gets a 409 with the record, and
 * the page merges and saves again, so neither device wipes the other's work.
 *
 * The id is 128 random bits and is the only key to a record. Records never
 * hold passwords; the page tells clients not to type them, and nothing here
 * asks for one.
 *
 * The summary (what is green and what is red) is computed by the page from
 * the same catalog it draws, and sent with each save. This function only
 * stores and forwards it, escaped. A client misreporting their own checklist
 * gains nothing, and keeping one copy of the rules means the screen and the
 * email cannot disagree.
 */

/* ONBOARDING_FROM lets client mail come from a different address than the
   hiring mail (RESEND_FROM). Its domain must be verified in Resend. */
const FROM =
  process.env.ONBOARDING_FROM || process.env.RESEND_FROM || 'Onboarding <onboarding@resend.dev>';
const TO = process.env.NOTIFY_EMAIL || 'jt@jtylerray.com';
const PHONE = '+1 480-516-3213';

const MAX_BODY = 64 * 1024;
/** new onboardings an hour: from one address, to one email, and in all */
const PER_IP = 10;
const PER_EMAIL = 3;
const PER_HOUR = 50;
/** made-up links tried from one address in an hour */
const MISSES = 30;
const SHEET_EVERY_MS = 5 * 60 * 1000;

type Flag = 'green' | 'red' | 'amber' | 'todo';
type Item = {
  section: string;
  tool: string;
  role: string;
  flag: Flag;
  answer: string;
  reason?: string;
  note?: string;
};
type Client = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  company: string;
  website: string;
};
type OnboardingRecord = {
  id: string;
  client: Client;
  answers: unknown;
  summary: Item[];
  createdAt: string;
  updatedAt: string;
  submittedAt?: string;
  /** "12 of 17", counted by the page across all three parts */
  progress: string;
  /** goes up by one on every save */
  rev: number;
  /** the page that saved last, and its own count, to spot one arriving late */
  tab: string;
  n: number;
};
/** what the outside copies last heard, kept apart from the answers */
type Outside = { boardId?: string; boardUrl?: string; shown?: string; sheetSyncedAt?: string };
/** a record and the Qotion row it was read from */
type Saved = { row: string; rec: OnboardingRecord; out: Outside; sentRev: number };

/* ── qotion ──────────────────────────────────────────────────────────── */

const BOARD_DB = '01a2cc87-57ac-77a8-a4c2-03e917d05cba';
const DATA_DB = '01a2cc88-003d-70a0-9ab8-45a4ceb51a71';

/** a Qotion text field holds 10,000 characters, so a record is spread over these */
const PARTS = ['Saved 1', 'Saved 2', 'Saved 3', 'Saved 4', 'Saved 5', 'Saved 6', 'Saved 7'];
const PART_MAX = 10_000;

/** thrown for things the client should be told; anything else is ours to log */
class Told extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** submittedAt is left out: it has its own field, so an autosave that was
 *  already under way when they hit Send can't write over it */
function toParts(rec: OnboardingRecord): Record<string, string | null> {
  const { submittedAt: _s, summary: _m, ...rest } = rec;
  const json = JSON.stringify(rest);
  const out: Record<string, string | null> = {};
  let at = 0;
  for (const name of PARTS) {
    let end = Math.min(at + PART_MAX, json.length);
    // don't cut an emoji in half
    if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1])) end--;
    out[name] = json.slice(at, end) || null;
    at = end;
  }
  if (at < json.length) throw new Told(413, "That's more text than this form can hold. Shorten a long answer");
  return out;
}

async function load(id: string): Promise<Saved | null> {
  const { rows } = await qotion<{ rows: Row[] }>('query_database', {
    database_id: DATA_DB,
    limit: 5,
    filter: { operator: 'and', filters: [{ property: 'Link key', operator: 'string_is', value: id }] },
  });
  // Qotion's match ignores upper and lower case; the id does not
  const row = rows.find((x) => x.properties['Link key'] === id);
  if (!row) return null;
  const rec = JSON.parse(PARTS.map((n) => row.properties[n] ?? '').join('')) as OnboardingRecord;
  const sent = row.properties['Sent on'];
  return {
    row: row.id,
    rec: { ...rec, id, summary: [], submittedAt: typeof sent === 'string' ? sent : undefined },
    out: JSON.parse(String(row.properties['Row state'] ?? '{}')) as Outside,
    sentRev: Number(row.properties['Sent version'] ?? 0),
  };
}

const create = (rec: OnboardingRecord) =>
  qotion<{ pages: { id: string }[] }>('create_pages', {
    parent: { database_id: DATA_DB },
    pages: [
      {
        title: rec.client.company,
        idempotency_key: `onb-data-${rec.id}`,
        properties: { 'Link key': rec.id, ...toParts(rec) },
      },
    ],
  });

const store = ({ row, rec }: Saved) => qotion('update_page', { page_id: row, properties: toParts(rec) });
const storeOutside = ({ row, out }: Saved) =>
  qotion('update_page', { page_id: row, properties: { 'Row state': JSON.stringify(out) } });

/** What the page gets: enough to draw the form and to save on top of it. */
const forPage = ({ rec, sentRev }: Saved) => ({
  id: rec.id,
  client: rec.client,
  answers: rec.answers,
  createdAt: rec.createdAt,
  updatedAt: rec.updatedAt,
  submittedAt: rec.submittedAt,
  rev: rec.rev,
  changed: Boolean(rec.submittedAt) && rec.rev > sentRev,
});

type Verdict = 'ok' | 'late' | 'conflict';

/** Puts a page's answers on the record, if they belong there. */
function apply(saved: Saved, b: Record<string, unknown>): Verdict {
  const { rec } = saved;
  const tab = str(b.tab, 40);
  const n = Number(b.n) || 0;
  const same = tab !== '' && tab === rec.tab;
  if (same && n <= rec.n) return 'late';
  if (!same && Number(b.base) !== rec.rev) return 'conflict';
  rec.answers = b.answers ?? rec.answers;
  rec.summary = cleanSummary(b.summary);
  rec.progress = str(b.progress, 20);
  rec.updatedAt = new Date().toISOString();
  rec.rev += 1;
  rec.tab = tab;
  rec.n = n;
  return 'ok';
}

/* the row Tyler reads */

const NOT_PICKED = 'Not picked yet';

/** Sent is here too, so a send that missed the row is put right by the next save. */
function boardProps(rec: OnboardingRecord): Record<string, string | null> {
  const needs = rec.summary
    .filter((i) => i.flag === 'red' || (i.flag === 'todo' && i.tool !== NOT_PICKED))
    .map((i) => (i.flag === 'red' ? i.tool : `${i.tool} (not answered yet)`));
  return {
    Progress: rec.progress || null,
    'Still needs access': needs.join(', ').slice(0, 5000) || null,
    ...(rec.submittedAt ? { Status: 'Sent', 'Sent on': rec.submittedAt } : {}),
  };
}

/** The key makes this safe to repeat: the second call returns the first row. */
async function boardRow(rec: OnboardingRecord, link: string): Promise<{ id: string; url: string }> {
  const c = rec.client;
  const made = await qotion<{ pages: { id: string; url: string }[] }>('create_pages', {
    parent: { database_id: BOARD_DB },
    pages: [
      {
        title: c.company,
        idempotency_key: `onb-board-${rec.id}`,
        properties: {
          Status: 'In progress',
          Contact: fullName(c),
          Email: c.email,
          Phone: c.phone,
          Website: c.website,
          'Their checklist': link,
        },
      },
    ],
  });
  return made.pages[0];
}

/** The row's id is remembered, because Qotion ties the key above to the API
 *  token: with a new token the same key would make a second row. */
async function findBoard(saved: Saved, link: string): Promise<string> {
  if (!saved.out.boardId) {
    const row = await boardRow(saved.rec, link);
    saved.out.boardId = row.id;
    saved.out.boardUrl = row.url;
  }
  return saved.out.boardId;
}

/** Text a client typed, made safe to put in a page: it can't become a heading,
 *  a list, an image or a labelled link. A plain web address stays clickable.
 *  The characters are the ones Qotion's Markdown reader unescapes. "<b" is
 *  swapped for a look-alike because Qotion looks for image tags before that. */
const plain = (s: string) =>
  s
    .split(/\r?\n/)
    .map((l) =>
      l.trim().replace(/<(?=[a-z/!])/gi, '‹').replace(/(https?:\/\/[^\s<>[\]]+)|[\\`*_{}[\]()<>#+\-.!|~]/g, (m, url) => (url ? m : `\\${m}`))
    )
    .filter(Boolean)
    .join('\n\n');

/** everything they sent, added under whatever is already on the page */
function boardPage(rec: OnboardingRecord, again: boolean): string {
  const when = new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'America/Phoenix',
  }).format(new Date(rec.submittedAt!));
  const word: Record<Flag, string> = { red: 'Needs access', todo: 'Not answered', amber: 'Check this', green: 'Done' };
  const order: Flag[] = ['red', 'todo', 'amber', 'green'];
  const b = business(rec.answers);
  return [
    `## ${again ? 'Update sent' : 'Sent'} ${when}`,
    '### Access',
    ...order.flatMap((f) => {
      const items = rec.summary.filter((i) => i.flag === f);
      if (!items.length) return [];
      return [
        `**${word[f]}**`,
        items
          .map((i) => {
            const note = i.note ? `. Note: ${i.note.replace(/\s+/g, ' ')}` : '';
            return `- ${plain(`${i.section}, ${i.tool}: ${i.reason || i.answer}${note}`)}`;
          })
          .join('\n'),
      ];
    }),
    ...(
      [
        ['Lead sources', b.leads],
        ['How calls get booked', b.setting],
        ['After booking, up to the close', b.booked],
        ['Offers', b.offers],
        ['What they deliver', b.fulfillment],
      ] as const
    ).flatMap(([h, v]) => [`### ${h}`, plain(v) || 'Left blank']),
  ].join('\n\n');
}

/* ── input ───────────────────────────────────────────────────────────── */

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{20,40}$/.test(id);

function cleanSummary(v: unknown): Item[] {
  if (!Array.isArray(v)) return [];
  const flags: Flag[] = ['green', 'red', 'amber', 'todo'];
  return v.slice(0, 80).map((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    return {
      section: str(o.section, 60),
      tool: str(o.tool, 80),
      role: str(o.role, 80),
      flag: flags.includes(o.flag as Flag) ? (o.flag as Flag) : 'todo',
      answer: str(o.answer, 120),
      reason: str(o.reason, 120) || undefined,
      note: str(o.note, MAX_BODY) || undefined,
    };
  });
}

function parseBody(req: VercelRequest): Record<string, unknown> {
  const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  if (JSON.stringify(b).length > MAX_BODY) {
    throw new Told(413, "That's more text than this form can hold. Shorten a long answer");
  }
  return b as Record<string, unknown>;
}

/* ── part 2, read defensively ────────────────────────────────────────── */

/**
 * Part 2 arrives inside `answers`, which this function otherwise treats as
 * opaque. These read it as text for the email and the Sheet, tolerating any
 * shape: a field that is missing or the wrong type becomes an empty string.
 */
type BizText = { leads: string; setting: string; booked: string; offers: string; fulfillment: string };

function business(answers: unknown): BizText {
  const b = ((answers as { business?: unknown } | null)?.business ?? {}) as Record<string, unknown>;
  const t = (v: unknown, max = MAX_BODY) => str(v, max);
  const sources = Array.isArray(b.leadSources) ? b.leadSources.map((x) => t(x, 60)).filter(Boolean) : [];
  const other = t(b.leadOther, 200);
  const leads = sources.map((x) => (x === 'Other' && other ? `Other: ${other}` : x)).join(', ');
  const offers = (Array.isArray(b.offers) ? b.offers : [])
    .slice(0, 20)
    .map((o, i) => {
      const r = (o ?? {}) as Record<string, unknown>;
      return [
        `${i + 1}. ${t(r.name, 200) || 'Unnamed offer'}`,
        `   Price: ${t(r.price, 200)}`,
        `   Payment: ${t(r.payment, 400)}`,
        `   Length: ${t(r.length, 200)}`,
        `   For: ${t(r.audience)}`,
        `   Deliverables: ${t(r.deliverables)}`,
      ].join('\n');
    })
    .join('\n\n');
  return { leads, setting: t(b.setting), booked: t(b.booked), offers, fulfillment: t(b.fulfillment) };
}

function businessHtml(answers: unknown): string {
  const b = business(answers);
  const row = (label: string, v: string) =>
    `<h3 style="font-family:sans-serif;font-size:15px;margin:18px 0 4px">${label}</h3>` +
    `<div style="font-family:sans-serif;font-size:14px;white-space:pre-wrap">${esc(v || '—')}</div>`;
  return (
    `<h2 style="font-family:sans-serif;margin-top:28px">Their business</h2>` +
    row('Lead sources', b.leads) +
    row('How calls get booked', b.setting) +
    row('After booking, up to the close', b.booked) +
    row('Offers', b.offers) +
    row('Fulfillment', b.fulfillment)
  );
}

/* ── outputs ─────────────────────────────────────────────────────────── */

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Sheets reads = + - @ as a formula; see the same guard in api/apply.ts */
function sheetSafe(v: unknown): string {
  const s = (v ?? '').toString().trim();
  if (s.startsWith('+')) return s.replace(/^\+\s*/, '');
  return /^[=\-@]/.test(s) ? ` ${s}` : s;
}

function baseUrl(req: VercelRequest): string {
  const host = (req.headers['x-forwarded-host'] || req.headers.host || 'jtylerray.com').toString();
  const proto = host.startsWith('localhost') ? 'http' : 'https';
  return `${proto}://${host}`;
}
const linkFor = (req: VercelRequest, id: string) =>
  `${baseUrl(req)}/client-onboarding?c=${encodeURIComponent(id)}`;

const fullName = (c: Client) => `${c.firstName} ${c.lastName}`.trim();
const reds = (rec: OnboardingRecord) => rec.summary.filter((i) => i.flag === 'red');

function payload(rec: OnboardingRecord, link: string, event: string) {
  const red = reds(rec);
  const biz = business(rec.answers);
  return {
    event,
    id: rec.id,
    link,
    ...rec.client,
    name: fullName(rec.client),
    status: rec.submittedAt ? 'Submitted' : 'In progress',
    progress: rec.progress,
    redCount: red.length,
    red: red.map((i) => `${i.tool}: ${i.reason}`).join('\n'),
    items: rec.summary
      .map((i) => `[${i.flag.toUpperCase()}] ${i.section} / ${i.tool}: ${i.answer}${i.note ? ` (note: ${i.note})` : ''}`)
      .join('\n'),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    submittedAt: rec.submittedAt || '',
    leadSources: biz.leads,
    setting: biz.setting,
    booked: biz.booked,
    offers: biz.offers,
    fulfillment: biz.fulfillment,
  };
}

/** a Sheets cell holds 50,000 characters */
const cell = (s: string) => (s.length > 49_000 ? `${s.slice(0, 49_000)}\n(cut here, the rest is in Qotion)` : s);

async function toSheet(rec: OnboardingRecord, link: string, event: string): Promise<boolean> {
  const url = process.env.ONBOARDING_SHEET_WEBHOOK_URL;
  if (!url) return false;
  try {
    const p = payload(rec, link, event);
    const cells = Object.fromEntries(
      Object.entries(p).map(([k, v]) => [k, typeof v === 'string' ? sheetSafe(cell(v)) : v])
    );
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cells),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function toGhl(rec: OnboardingRecord, link: string, event: string): Promise<void> {
  const url = process.env.GHL_ONBOARDING_WEBHOOK_URL;
  if (!url) return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload(rec, link, event)),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    /* a missed text is not worth failing the client's save over */
  }
}

async function mail(to: string, subject: string, html: string, replyTo?: string): Promise<boolean> {
  if (!process.env.RESEND_API_KEY) return false;
  try {
    const { error } = await Promise.race([
      new Resend(process.env.RESEND_API_KEY).emails.send({
        from: FROM,
        to,
        subject,
        html,
        ...(replyTo ? { replyTo } : {}),
      }),
      new Promise<never>((_, no) => setTimeout(() => no(new Error('Resend took too long')), 10_000)),
    ]);
    return !error;
  } catch {
    return false;
  }
}

const FLAG_COLOR: Record<Flag, string> = {
  red: '#b3261e',
  green: '#2e7d4f',
  amber: '#a37400',
  todo: '#777',
};

function summaryTable(items: Item[]): string {
  const order: Flag[] = ['red', 'todo', 'amber', 'green'];
  const sorted = [...items].sort((a, b) => order.indexOf(a.flag) - order.indexOf(b.flag));
  const td = 'border:1px solid #ddd;padding:6px;vertical-align:top';
  const rows = sorted
    .map(
      (i) =>
        `<tr><td style="${td};color:${FLAG_COLOR[i.flag]};font-weight:bold">${i.flag.toUpperCase()}</td>` +
        `<td style="${td}">${esc(i.section)}</td>` +
        `<td style="${td}"><strong>${esc(i.tool)}</strong>${i.role ? `<br><span style="color:#666">${esc(i.role)}</span>` : ''}</td>` +
        `<td style="${td}">${esc(i.reason || i.answer)}</td>` +
        `<td style="${td};white-space:pre-wrap">${esc(i.note || '')}</td></tr>`
    )
    .join('');
  return (
    `<table style="border-collapse:collapse;font-family:sans-serif;font-size:14px">` +
    `<tr><th style="${td}">State</th><th style="${td}">Section</th><th style="${td}">Tool</th><th style="${td}">Answer</th><th style="${td}">Notes</th></tr>` +
    `${rows}</table>`
  );
}

function clientBlock(c: Client): string {
  return (
    `<p style="font-family:sans-serif;font-size:14px">` +
    `${esc(fullName(c))} · ${esc(c.company)} · ${esc(c.website)}<br>` +
    `<a href="mailto:${esc(c.email)}">${esc(c.email)}</a> · ${esc(c.phone)}</p>`
  );
}

/* ── handlers ────────────────────────────────────────────────────────── */

async function start(req: VercelRequest, res: VercelResponse, b: Record<string, unknown>) {
  // honeypot: answer like a success so a bot has nothing to tune against
  if (str(b.fax)) return res.status(200).json({ ok: true, id: randomBytes(16).toString('base64url') });

  const client: Client = {
    firstName: str(b.firstName, 80),
    lastName: str(b.lastName, 80),
    email: str(b.email, 200),
    phone: str(b.phone, 40),
    company: str(b.company, 120),
    website: str(b.website, 200),
  };
  const missing = Object.entries(client).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) return res.status(400).json({ ok: false, error: `Missing: ${missing.join(', ')}` });
  if (!/^[^@\s<>"',;]+@[^@\s<>"',;]+\.[^@\s<>"',;]+$/.test(client.email)) {
    return res.status(400).json({ ok: false, error: 'That email address looks wrong' });
  }

  // starting sends an email to whatever address was typed, so it is limited to
  // keep the form from being used to spam people
  const recent = await qotion<{ rows: Row[] }>('query_database', {
    database_id: BOARD_DB,
    limit: PER_HOUR,
    sorts: [{ property: 'Started', direction: 'descending' }],
  });
  const lastHour = recent.rows.filter((x) => Date.now() - Date.parse(String(x.properties.Started)) < 3_600_000);
  const sameEmail = lastHour.filter((x) => String(x.properties.Email).toLowerCase() === client.email.toLowerCase());
  if (sameEmail.length >= PER_EMAIL) {
    throw new Told(429, 'That email was already sent a link. Check your inbox and spam folder');
  }
  if (lastHour.length >= PER_HOUR || tooMany(`onb:${ipOf(req.headers)}`, PER_IP)) {
    throw new Told(429, 'Too many new onboardings right now. Try again in an hour');
  }

  const now = new Date().toISOString();
  const rec: OnboardingRecord = {
    id: randomBytes(16).toString('base64url'),
    client,
    answers: null,
    summary: [],
    createdAt: now,
    updatedAt: now,
    progress: '',
    rev: 0,
    tab: '',
    n: 0,
  };
  const made = await create(rec);
  const saved: Saved = { row: made.pages[0].id, rec, out: { sheetSyncedAt: now }, sentRev: 0 };

  const link = linkFor(req, rec.id);
  try {
    await findBoard(saved, link);
    await storeOutside(saved);
  } catch (err) {
    // the first autosave makes the row if this didn't
    console.error('[onboarding] board', err);
  }
  await Promise.all([
    mail(
      client.email,
      'Your onboarding link',
      `<div style="font-family:sans-serif;font-size:15px;line-height:1.6">` +
        `<p>Hi ${esc(client.firstName)},</p>` +
        `<p>Here's your private onboarding link. It saves as you go, so you can close it and come back any time:</p>` +
        `<p><a href="${esc(link)}">${esc(link)}</a></p>` +
        `<p>Anyone with the link can see your checklist, so keep it to yourself. Never send me a password by email or text. The page shows you how to share the one login I need.</p>` +
        `<p>Stuck on anything? Text me at ${PHONE}.</p>` +
        `<p>Tyler</p></div>`,
      TO
    ),
    mail(
      TO,
      `Onboarding started: ${fullName(client)} (${client.company})`,
      clientBlock(client) +
        `<p style="font-family:sans-serif"><a href="${esc(link)}">Open their checklist</a>` +
        (saved.out.boardUrl ? ` · <a href="${esc(saved.out.boardUrl)}">Open in Qotion</a>` : '') +
        `</p>`,
      client.email
    ),
    toSheet(rec, link, 'start'),
    toGhl(rec, link, 'start'),
  ]);

  return res.status(200).json({ ok: true, id: rec.id });
}

/** Loads a link's record. Guessing links costs Qotion calls everyone shares,
 *  so an address that keeps missing is turned away before the lookup. */
async function find(req: VercelRequest, id: unknown): Promise<Saved> {
  if (!validId(id)) throw new Told(400, "This link isn't complete");
  const who = `onb-miss:${ipOf(req.headers)}`;
  if (countOf(who) >= MISSES) throw new Told(429, 'Too many tries. Wait an hour');
  const saved = await load(id);
  if (saved) return saved;
  tooMany(who, MISSES);
  throw new Told(404, 'This onboarding link was not found');
}

async function save(req: VercelRequest, res: VercelResponse, b: Record<string, unknown>) {
  const saved = await find(req, b.id);
  const { rec, out } = saved;
  const verdict = apply(saved, b);
  if (verdict === 'conflict') return res.status(409).json({ ok: false, error: 'Changed elsewhere', record: forPage(saved) });
  if (verdict === 'late') return res.status(200).json({ ok: true, late: true, rev: rec.rev });
  // their answers first; everything after this is a copy for Tyler
  await store(saved);

  const link = linkFor(req, rec.id);
  const was = JSON.stringify(out);
  // written when what the row says would change
  const props = boardProps(rec);
  const shown = JSON.stringify(props);
  if (shown !== out.shown) {
    try {
      await qotion('update_page', { page_id: await findBoard(saved, link), properties: props });
      out.shown = shown;
    } catch (err) {
      console.error('[onboarding] board', err);
    }
  }
  // Apps Script takes a second or two per call, so the sheet is now and then
  const due = !out.sheetSyncedAt || Date.now() - Date.parse(out.sheetSyncedAt) > SHEET_EVERY_MS;
  if (due && (await toSheet(rec, link, 'progress'))) out.sheetSyncedAt = rec.updatedAt;
  if (JSON.stringify(out) !== was) {
    await storeOutside(saved).catch((err) => console.error('[onboarding] row state', err));
  }

  return res.status(200).json({ ok: true, rev: rec.rev });
}

/** Adds a send to Tyler's page. A call that times out may still have landed,
 *  so look before calling it a failure, or a retry would add it all twice. */
async function post(saved: Saved, link: string, again: boolean): Promise<void> {
  const markdown = boardPage(saved.rec, again);
  const page_id = await findBoard(saved, link);
  const props = boardProps(saved.rec);
  try {
    await qotion('update_page', { page_id, properties: props, content: { mode: 'append', markdown } });
  } catch (err) {
    const page = await qotion<{ markdown?: string; properties?: Record<string, unknown> }>('fetch', { id: page_id });
    const landed =
      page.properties?.['Sent on'] === saved.rec.submittedAt && (page.markdown ?? '').includes(markdown.split('\n')[0]);
    if (!landed) throw err;
  }
  saved.out.shown = JSON.stringify(props);
}

async function submit(req: VercelRequest, res: VercelResponse, b: Record<string, unknown>) {
  const saved = await find(req, b.id);
  const { rec, out } = saved;
  const again = Boolean(rec.submittedAt);
  if (apply(saved, b) !== 'ok') {
    return res.status(409).json({ ok: false, error: 'Changed elsewhere', record: forPage(saved) });
  }
  await store(saved);

  const now = rec.updatedAt;
  rec.submittedAt = now;
  const link = linkFor(req, rec.id);
  let boardError = '';
  try {
    await post(saved, link, again);
  } catch (err) {
    boardError = err instanceof Error ? err.message : String(err);
    console.error('[onboarding] board', boardError);
  }

  const red = reds(rec);
  const c = rec.client;
  const subject =
    `${again ? 'Onboarding updated' : 'Onboarding submitted'}: ${c.company}` +
    (red.length ? ` (${red.length} red)` : ' (all clear)');
  const html =
    clientBlock(c) +
    `<p style="font-family:sans-serif;font-size:14px">` +
    (red.length
      ? `<strong style="color:${FLAG_COLOR.red}">${red.length} item${red.length > 1 ? 's' : ''} still need admin.</strong> `
      : `<strong style="color:${FLAG_COLOR.green}">Everything is marked admin.</strong> `) +
    `<a href="${esc(link)}">Open their checklist</a>` +
    (out.boardUrl ? ` · <a href="${esc(out.boardUrl)}">Open in Qotion</a>` : '') +
    `</p>` +
    (boardError
      ? `<p style="font-family:sans-serif;font-size:14px;color:${FLAG_COLOR.red}"><strong>Their Onboarding row in Qotion didn't update.</strong> Everything they sent is below. Reason: ${esc(boardError)}</p>`
      : '') +
    summaryTable(rec.summary) +
    businessHtml(rec.answers);

  const [mailed, sheeted] = await Promise.all([
    mail(TO, subject, html, c.email),
    toSheet(rec, link, 'submit'),
    toGhl(rec, link, 'submit'),
  ]);

  // "Sent on" is only written once Tyler has it one way or another, so a
  // refresh can't turn a failed send into a sent one
  if (!mailed && !sheeted && boardError) throw new Told(502, "It didn't reach Tyler");
  if (sheeted) out.sheetSyncedAt = now;
  await qotion('update_page', {
    page_id: saved.row,
    properties: { 'Sent on': now, 'Sent version': rec.rev, 'Row state': JSON.stringify(out) },
  }).catch((err) => console.error('[onboarding] sent on', err));
  return res.status(200).json({ ok: true, submittedAt: now, rev: rec.rev, email: mailed, sheet: sheeted });
}

/** the slow case is several Qotion calls and an email all near their limits */
export const config = { maxDuration: 60 };

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  try {
    if (req.method === 'GET') {
      return res.status(200).json({ ok: true, record: forPage(await find(req, req.query.id)) });
    }

    const b = parseBody(req);
    if (req.method === 'PUT') return await save(req, res, b);
    if (req.method === 'POST' && b.action === 'start') return await start(req, res, b);
    if (req.method === 'POST' && b.action === 'submit') return await submit(req, res, b);
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  } catch (err) {
    if (err instanceof Told) return res.status(err.status).json({ ok: false, error: err.message });
    console.error('[onboarding]', err);
    return res.status(503).json({ ok: false, error: "Something's wrong on my side, not yours" });
  }
}
