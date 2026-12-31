import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createHash } from 'node:crypto';
import { Resend } from 'resend';
import { ipOf, qotion, tooMany, type Row } from './_qotion.js';
import {
  BOOKING_URL,
  ENDINGS,
  NONE,
  QUESTIONS,
  fitOf,
  labelOf,
  readAnswers,
  resultsOf,
  toParam,
  type Answers,
  type Fit,
} from '../hero-lab/src/lander/model.js';

/**
 * POST /api/lander: the quiz at jtylerray.com/lander.
 *
 *   1. Puts the person on the Leads board in Qotion. Same email, same row: a
 *      second go updates Fit and adds the new answers to the page. Stage is
 *      never touched, and Next step and Problem only change while they still
 *      say what the quiz wrote.
 *   2. Emails Tyler the answers. If step 1 failed, the email says so and why,
 *      so a lead is never lost quietly.
 *   3. Emails the person their results.
 *
 * It succeeds if Tyler heard about it either way. The fit is worked out here
 * from the answers, never taken from the browser.
 *
 * Env: QOTION_API_TOKEN (Qotion, Settings, API tokens: Business workspace,
 * read_write), RESEND_API_KEY, ONBOARDING_FROM (the jtylerray.com sender),
 * NOTIFY_EMAIL.
 *
 * Limits: the board itself is the count, so there is no other store. Too many
 * new quiz leads in an hour, or too many sends from one email in a day, and it
 * stops. If Qotion is down only the per-server IP limit is left.
 *
 * Sending the same answers twice (a double tap, a retry after a dropped
 * connection) is safe without any lock here: Qotion and Resend both take a key
 * and ignore a repeat of it. A lock taken before the work could tell someone
 * "sent" when nothing was.
 */

/** the slow case is four Qotion calls and an email all near their limits */
export const config = { maxDuration: 60 };

const FROM = process.env.ONBOARDING_FROM || process.env.RESEND_FROM || 'J. Tyler Ray <onboarding@resend.dev>';
const TO = process.env.NOTIFY_EMAIL || 'jt@jtylerray.com';
const SITE =
  process.env.VERCEL_ENV === 'production' || !process.env.VERCEL_URL
    ? 'https://jtylerray.com'
    : `https://${process.env.VERCEL_URL}`;

const LEADS_DB = '01a2c91f-aa09-72f8-85d9-d0f5b9cf339a';

/** the option names on the board, spelled the way the board spells them */
const FIT_LABEL: Record<Fit, string> = { book: 'Book a call', share: 'Share it', 'not-yet': 'Not yet' };
const NEXT_STEP: Record<Fit, string> = {
  book: 'See if they booked. If not, message them.',
  share: 'Ask who runs the team.',
  'not-yet': 'No call yet. Keep in touch by email.',
};

const PER_IP_HOUR = 10;
const PER_EMAIL_DAY = 5;
const NEW_PER_HOUR = 40;

class OverLimit extends Error {}

/* ── qotion ────────────────────────────────────────────────────────── */

type Lead = { key: string; name: string; email: string; source: string; answers: Answers; fit: Fit };

function answerRows(l: Lead): [string, string][] {
  return QUESTIONS.map((q) => {
    const v = l.answers[q.key];
    return [q.title, (Array.isArray(v) ? v : [v]).map((id) => labelOf(q.key, id)).join(', ')];
  });
}

const problemsOf = (a: Answers) =>
  a.problems
    .filter((id) => id !== NONE)
    .map((id) => labelOf('problems', id))
    .join('. ');

/** true when nobody has touched the field: it's empty or holds the quiz's own words */
const untouched = (v: unknown, ours: string[]) => !v || ours.includes(String(v));

/** returns the row's link */
async function putOnBoard(l: Lead): Promise<string> {
  const day = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'America/Phoenix' }).format(new Date());
  const content = [
    `## Quiz answers, ${day}`,
    ...answerRows(l).map(([q, a]) => `- **${q}** ${a}`),
    ...(l.source ? [`- **Came from** ${l.source}`] : []),
    `- [Their results page](${resultsLink(l)})`,
  ].join('\n');

  const problems = problemsOf(l.answers);

  const [found, newest] = await Promise.all([
    qotion<{ rows: Row[] }>('query_database', {
      database_id: LEADS_DB,
      limit: 1,
      filter: { operator: 'and', filters: [{ property: 'Email', operator: 'string_is', value: l.email }] },
    }),
    qotion<{ rows: Row[] }>('query_database', {
      database_id: LEADS_DB,
      limit: NEW_PER_HOUR,
      filter: { operator: 'and', filters: [{ property: 'Source', operator: 'enum_is', value: 'Quiz' }] },
      sorts: [{ property: 'Added', direction: 'descending' }],
    }),
  ]);

  const row = found.rows[0];
  if (row) {
    const page = await qotion<{ markdown?: string }>('fetch', { id: row.id });
    // the last thing on the page is this very send: a retry, so leave it be
    const md = page.markdown ?? '';
    const last = md.slice(md.lastIndexOf('?a=') + 3);
    if (md.includes(content.split('\n')[0]) && last.startsWith(toParam(l.answers))) return row.url;
    if (md.split(content.split('\n')[0]).length > PER_EMAIL_DAY) {
      throw new OverLimit('That address has been sent several copies today. Check your inbox and spam folder.');
    }
    const was = row.properties ?? {};
    const labels = QUESTIONS.find((q) => q.key === 'problems')!.options.map((o) => o.label);
    const oldProblem = String(was.Problem ?? '');
    await qotion('update_page', {
      page_id: row.id,
      properties: {
        Fit: FIT_LABEL[l.fit],
        ...(untouched(was['Next step'], Object.values(NEXT_STEP)) && was.Stage === 'New'
          ? { 'Next step': NEXT_STEP[l.fit] }
          : {}),
        ...(problems && oldProblem.split('. ').every((p) => untouched(p, labels)) ? { Problem: problems } : {}),
      },
      content: { mode: 'append', markdown: content },
    });
    return row.url;
  }

  const oldest = newest.rows[NEW_PER_HOUR - 1];
  if (oldest && Date.now() - Date.parse(String(oldest.properties.Added)) < 3_600_000) {
    throw new OverLimit("The quiz is getting more traffic than usual. Wait an hour and send it again.");
  }

  const made = await qotion<{ pages: { url: string }[] }>('create_pages', {
    parent: { database_id: LEADS_DB },
    pages: [
      {
        title: l.name,
        idempotency_key: `lander-${l.key}`,
        properties: {
          Stage: 'New',
          Source: 'Quiz',
          Channel: 'Website',
          Fit: FIT_LABEL[l.fit],
          Email: l.email,
          'Next step': NEXT_STEP[l.fit],
          ...(problems ? { Problem: problems } : {}),
        },
        content,
      },
    ],
  });
  return made.pages[0]?.url ?? '';
}

/** `me` shows it the way the person saw it, role and all. The plain link is the
 *  one to pass around. */
function resultsLink(l: Lead) {
  return `${SITE}/lander?a=${toParam(l.answers)}&me=1`;
}

/* ── the emails ────────────────────────────────────────────────────── */

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const wrap = (inner: string) =>
  `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.55;color:#141312;max-width:560px">${inner}</div>`;

function tylerMail(l: Lead, boardUrl: string, boardError: string): string {
  const rows: [string, string][] = [
    ['Email', l.email],
    ...answerRows(l),
    ...(l.source ? ([['Came from', l.source]] as [string, string][]) : []),
  ];
  return wrap(
    (boardError
      ? `<p style="color:#b04636"><strong>Not on your Leads board.</strong> Add this person by hand. Reason: ${esc(boardError)}</p>`
      : `<p><a href="${esc(boardUrl)}">Open on your Leads board</a></p>`) +
      `<p>${esc(l.name)} finished the quiz. Fit: <strong>${FIT_LABEL[l.fit]}</strong>.</p>` +
      `<table style="border-collapse:collapse;font-size:15px">` +
      rows
        .map(
          ([k, v]) =>
            `<tr><td style="border:1px solid #ddd;padding:6px;vertical-align:top">${esc(k)}</td>` +
            `<td style="border:1px solid #ddd;padding:6px">${esc(v)}</td></tr>`
        )
        .join('') +
      `</table>`
  );
}

/** This one goes to an address a stranger typed. A name is free text, so only
 *  letters get into it: nobody can use the form to mail someone else a link. */
const mailName = (s: string) => s.replace(/[^\p{L}\p{M}' -]/gu, '').trim().slice(0, 40);

function resultsMail(l: Lead): string {
  const r = resultsOf(l.answers);
  const plain = `${SITE}/lander?a=${toParam(l.answers)}`;
  const hi = mailName(l.name);
  return wrap(
    `<p>${hi ? `Hey ${esc(hi)},` : 'Hey,'}</p><p>Here's a copy of your results.</p>` +
      `<p>${esc(r.told)}</p><p>${esc(r.visibility)}</p>` +
      r.problems
        .map(
          (p) =>
            `<p style="margin-top:24px"><strong>${esc(p.label)}</strong><br>${esc(p.why)}<br>` +
            `Check this first: ${esc(p.check)}</p>`
        )
        .join('') +
      (r.noProblems ? `<p>${esc(r.noProblems)}</p>` : '') +
      (l.fit === 'book'
        ? `<p style="margin-top:24px">${esc(ENDINGS.book.line)}<br><a href="${BOOKING_URL}">Book 30 minutes</a></p>`
        : '') +
      (l.fit === 'share'
        ? `<p style="margin-top:24px">${esc(ENDINGS.share.title)} This link leaves out your name and email:<br>` +
          `<a href="${esc(plain)}">${esc(plain)}</a></p>`
        : '') +
      `<p><a href="${esc(resultsLink(l))}">Open your results page</a></p>` +
      `<p>J. Tyler Ray</p>` +
      `<p style="font-size:13px;color:#6b665f">You got this because this address was entered at jtylerray.com/lander. If you don't want to hear from me again, reply and say so.</p>`
  );
}

async function send(
  key: string,
  mail: { to: string; subject: string; html: string; replyTo: string }
): Promise<string> {
  if (!process.env.RESEND_API_KEY) return 'RESEND_API_KEY is not set';
  try {
    const { error } = await Promise.race([
      new Resend(process.env.RESEND_API_KEY).emails.send({ from: FROM, ...mail }, { idempotencyKey: key }),
      new Promise<never>((_, no) => setTimeout(() => no(new Error('Resend took too long')), 10000)),
    ]);
    // the key was used in the last day with other wording: they have their copy
    if (error?.name === 'invalid_idempotent_request') return '';
    return error ? error.message : '';
  } catch (err) {
    return String(err);
  }
}

/* ── the handler ───────────────────────────────────────────────────── */

const oneLine = (v: unknown, max: number) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

  let body: Record<string, unknown>;
  try {
    body = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) || {};
  } catch {
    return res.status(400).json({ ok: false, error: 'That didn\'t send. Try again.' });
  }

  // the honeypot answers 200 so a bot has nothing to tune against
  if (oneLine(body.trap, 200)) {
    console.warn('[lander] trap field was filled in, dropped');
    return res.status(200).json({ ok: true });
  }

  const answers = readAnswers(body.answers);
  const name = oneLine(body.firstName, 60);
  const email = oneLine(body.email, 200).toLowerCase();
  const id = oneLine(body.id, 60);
  if (!answers || !/^[A-Za-z0-9-]{10,60}$/.test(id)) {
    return res.status(400).json({ ok: false, error: 'Some answers are missing. Go back and check them.' });
  }
  if (!name) return res.status(400).json({ ok: false, error: 'Add your first name.' });
  if (!/^[^@\s<>"]+@[^@\s<>".]+(\.[^@\s<>".]+)+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'That email address looks wrong. Check it and try again.' });
  }

  const lead: Lead = {
    key: createHash('sha256').update(`${id} ${email} ${name} ${toParam(answers)}`).digest('hex').slice(0, 40),
    name,
    email,
    source: oneLine(body.source, 60).replace(/[^\w .-]/g, ''),
    answers,
    fit: fitOf(answers),
  };

  if (tooMany(`lander:${ipOf(req.headers)}`, PER_IP_HOUR)) {
    console.warn('[lander] over the limit: ip');
    return res.status(429).json({ ok: false, error: "That's a lot of tries. Wait an hour and send it again." });
  }

  let boardUrl = '';
  let boardError = '';
  try {
    boardUrl = await putOnBoard(lead);
  } catch (err) {
    if (err instanceof OverLimit) {
      console.warn('[lander] over the limit:', err.message);
      return res.status(429).json({ ok: false, error: err.message });
    }
    boardError = err instanceof Error ? err.message : String(err);
    console.error('[lander] board', boardError);
  }

  const [tylerError, copyError] = await Promise.all([
    // the key carries the outcome: a retry that did reach the board is news
    send(`lander-tyler-${boardError ? 'missed' : 'saved'}-${lead.key}`, {
      to: TO,
      replyTo: email,
      subject: `Quiz: ${name}, ${FIT_LABEL[lead.fit].toLowerCase()}${boardError ? ' (not on your board)' : ''}`,
      html: tylerMail(lead, boardUrl, boardError),
    }),
    // one copy a day of the same answers to the same address, whoever asks
    send(`lander-copy-${createHash('sha256').update(`${email} ${toParam(answers)}`).digest('hex').slice(0, 40)}`, { to: email, replyTo: TO, subject: 'Your sales team results', html: resultsMail(lead) }),
  ]);
  if (tylerError) console.error('[lander] mail to Tyler', tylerError);
  if (copyError) console.error('[lander] mail to visitor', copyError);

  if (boardError && tylerError) {
    return res.status(502).json({ ok: false, error: 'That didn\'t send. Try again in a minute.' });
  }
  return res.status(200).json({ ok: true, copied: !copyError });
}
