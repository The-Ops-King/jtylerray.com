import type { VercelRequest, VercelResponse } from '@vercel/node';
import { randomBytes } from 'node:crypto';
import { Resend } from 'resend';
import { ipOf, qotion, tooMany, type Row } from './_qotion.js';

/**
 * /api/onboarding — the record behind jtylerray.com/client-onboarding.
 *
 *   POST {action:"start", firstName, lastName, email, phone, company, website}
 *        → creates a record, emails the client their private link, tells Tyler
 *   GET  ?id=…                → the record
 *   PUT  {id, answers, summary} → autosave
 *   POST {action:"submit", id, answers, summary}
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
const PER_HOUR = 20;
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
  sheetSyncedAt?: string;
  /** what the Onboarding row last said, so an autosave only writes it on a change */
  shown?: string;
};
/** a record and the Qotion row it was read from */
type Saved = { row: string; rec: OnboardingRecord };

/* ── qotion ──────────────────────────────────────────────────────────── */

const BOARD_DB = '01a2cc87-57ac-77a8-a4c2-03e917d05cba';
const DATA_DB = '01a2cc88-003d-70a0-9ab8-45a4ceb51a71';

/** a Qotion text field holds 10,000 characters, so a record is spread over these */
const PARTS = ['Saved 1', 'Saved 2', 'Saved 3', 'Saved 4', 'Saved 5', 'Saved 6', 'Saved 7'];
const PART_MAX = 10_000;

/** thrown for things the client should be told; anything else is ours to log */
class Told extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** submittedAt is left out: it has its own field, so an autosave that was
 *  already under way when they hit Send can't write over it */
function toParts(rec: OnboardingRecord): Record<string, string | null> {
  const { submittedAt: _s, ...rest } = rec;
  const json = JSON.stringify({ ...rest, summary: [] });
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
  return { row: row.id, rec: { ...rec, id, submittedAt: typeof sent === 'string' ? sent : undefined } };
}

const create = (rec: OnboardingRecord) =>
  qotion('create_pages', {
    parent: { database_id: DATA_DB },
    pages: [
      {
        title: rec.client.company,
        idempotency_key: `onb-data-${rec.id}`,
        properties: { 'Link key': rec.id, ...toParts(rec) },
      },
    ],
  });

const store = ({ row, rec }: Saved, sent?: string) =>
  qotion('update_page', {
    page_id: row,
    properties: { ...toParts(rec), ...(sent ? { 'Sent on': sent } : {}) },
  });

/* the row Tyler reads */

function boardProps(rec: OnboardingRecord): Record<string, string | null> {
  const p = payload(rec, '', '');
  return { Progress: p.progress || null, 'Still needs access': reds(rec).map((i) => i.tool).join(', ') || null };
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

/** Text a client typed, made safe to put in a page: it shows as they typed it
 *  and can't turn into a heading, a link or an image. These are the characters
 *  Qotion's Markdown reader unescapes; a backslash before any other stays, or inside a web address. */
const plain = (s: string) =>
  s
    .split(/\r?\n/)
    .map((l) =>
      l.trim().replace(/(https?:\/\/[^\s<>[\]]+)|[\\`*_{}[\]()<>#+\-.!|~]/g, (m, url) => (url ? m : `\\${m}`))
    )
    .filter(Boolean)
    .join('\n\n');

/** everything they sent, added under whatever is already on the page */
function boardPage(rec: OnboardingRecord): string {
  const when = new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'America/Phoenix',
  }).format(new Date(rec.submittedAt!));
  const word: Record<Flag, string> = { red: 'Needs access', todo: 'Not answered', amber: 'Check this', green: 'Done' };
  const order: Flag[] = ['red', 'todo', 'amber', 'green'];
  const b = business(rec.answers);
  return [
    `## Sent ${when}`,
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
      note: str(o.note, 2000) || undefined,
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
  const t = (v: unknown, max = 4000) => str(v, max);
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
  const done = rec.summary.filter((i) => i.flag === 'green' || i.flag === 'amber').length;
  return {
    event,
    id: rec.id,
    link,
    ...rec.client,
    name: fullName(rec.client),
    status: rec.submittedAt ? 'Submitted' : 'In progress',
    progress: rec.summary.length ? `${done}/${rec.summary.length}` : '',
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

async function toSheet(rec: OnboardingRecord, link: string, event: string): Promise<boolean> {
  const url = process.env.ONBOARDING_SHEET_WEBHOOK_URL;
  if (!url) return false;
  try {
    const p = payload(rec, link, event);
    const cells = Object.fromEntries(
      Object.entries(p).map(([k, v]) => [k, typeof v === 'string' ? sheetSafe(v) : v])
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
    const { error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
      from: FROM,
      to,
      subject,
      html,
      ...(replyTo ? { replyTo } : {}),
    });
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
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(client.email)) {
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
    sheetSyncedAt: now,
  };
  await create(rec);

  const link = linkFor(req, rec.id);
  const board = await boardRow(rec, link).catch((err) => {
    console.error('[onboarding] board', err);
    return null;
  });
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
        (board ? ` · <a href="${esc(board.url)}">Open in Qotion</a>` : '') +
        `</p>`,
      client.email
    ),
    toSheet(rec, link, 'start'),
    toGhl(rec, link, 'start'),
  ]);

  return res.status(200).json({ ok: true, id: rec.id });
}

const NOT_FOUND = () => new Told(404, 'This onboarding link was not found');

async function save(req: VercelRequest, res: VercelResponse, b: Record<string, unknown>) {
  if (!validId(b.id)) return res.status(400).json({ ok: false, error: 'Bad link' });
  const saved = await load(b.id);
  if (!saved) throw NOT_FOUND();
  const { rec } = saved;

  const now = new Date().toISOString();
  rec.answers = b.answers ?? rec.answers;
  rec.summary = cleanSummary(b.summary);
  rec.updatedAt = now;

  // the sheet is a view, so it is refreshed while they work but not on every
  // keystroke: Apps Script takes a second or two per call
  const due = !rec.sheetSyncedAt || Date.now() - Date.parse(rec.sheetSyncedAt) > SHEET_EVERY_MS;
  if (due && (await toSheet(rec, linkFor(req, rec.id), 'progress'))) rec.sheetSyncedAt = now;

  // same for the Qotion row: written when what it says would change
  const props = boardProps(rec);
  const shown = JSON.stringify(props);
  if (shown !== rec.shown) {
    try {
      const { id } = await boardRow(rec, linkFor(req, rec.id));
      await qotion('update_page', { page_id: id, properties: props });
      rec.shown = shown;
    } catch (err) {
      // their answers matter more than the row; the next save tries it again
      console.error('[onboarding] board', err);
    }
  }

  await store(saved);
  return res.status(200).json({ ok: true, updatedAt: now });
}

async function submit(req: VercelRequest, res: VercelResponse, b: Record<string, unknown>) {
  if (!validId(b.id)) return res.status(400).json({ ok: false, error: 'Bad link' });
  const saved = await load(b.id);
  if (!saved) throw NOT_FOUND();
  const { rec } = saved;

  const now = new Date().toISOString();
  const again = Boolean(rec.submittedAt);
  rec.answers = b.answers ?? rec.answers;
  rec.summary = cleanSummary(b.summary);
  rec.updatedAt = now;
  rec.submittedAt = now;
  rec.sheetSyncedAt = now;
  const props = boardProps(rec);
  rec.shown = JSON.stringify(props);
  await store(saved, now);

  const link = linkFor(req, rec.id);
  let boardUrl = '';
  let boardError = '';
  try {
    const row = await boardRow(rec, link);
    await qotion('update_page', {
      page_id: row.id,
      properties: { Status: 'Sent', 'Sent on': now, ...props },
      content: { mode: 'append', markdown: boardPage(rec) },
    });
    boardUrl = row.url;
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
    (boardUrl ? ` · <a href="${esc(boardUrl)}">Open in Qotion</a>` : '') +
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

  // saved, but Tyler has no way of knowing: don't tell them it was sent
  if (!mailed && boardError) throw new Told(502, "It didn't reach Tyler");
  return res.status(200).json({ ok: true, submittedAt: now, email: mailed, sheet: sheeted });
}

/** the slow case is several Qotion calls and an email all near their limits */
export const config = { maxDuration: 60 };

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  try {
    if (req.method === 'GET') {
      const id = req.query.id;
      if (!validId(id)) return res.status(400).json({ ok: false, error: 'Bad link' });
      const saved = await load(id);
      if (!saved) throw NOT_FOUND();
      const { sheetSyncedAt: _s, summary: _m, shown: _w, ...pub } = saved.rec;
      return res.status(200).json({ ok: true, record: pub });
    }

    const b = parseBody(req);
    if (req.method === 'PUT') return await save(req, res, b);
    if (req.method === 'POST' && b.action === 'start') return await start(req, res, b);
    if (req.method === 'POST' && b.action === 'submit') return await submit(req, res, b);
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  } catch (err) {
    if (err instanceof Told) return res.status(err.status).json({ ok: false, error: err.message });
    console.error('[onboarding]', err);
    return res.status(503).json({ ok: false, error: "The form can't reach its storage right now" });
  }
}
