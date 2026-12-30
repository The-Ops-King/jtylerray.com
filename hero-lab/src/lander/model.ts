/**
 * jtylerray.com/lander: every word, every option and the rule for who is
 * invited to book.
 *
 * Imported by the page AND by api/lander.ts, so the results someone reads on
 * screen and the copy they get by email cannot drift apart, and the fit that
 * is stored is worked out on the server from the answers rather than taken
 * from the browser. Keep it free of imports for that reason.
 *
 * Ids are stored and travel in links, so they are stable: changing a label is
 * a copy edit, changing an id breaks links already sent.
 */

export type Option = { id: string; label: string };
export type Question = {
  key: "role" | "offer" | "team" | "calls" | "crm" | "problems" | "visibility";
  title: string;
  hint?: string;
  max?: number;
  options: Option[];
};
export type Answers = {
  role: string;
  offer: string;
  team: string;
  calls: string;
  crm: string;
  problems: string[];
  visibility: string;
};
export type Fit = "book" | "share" | "not-yet";

export const PAGE = {
  title: "Can you see what happened after every booked call?",
  description:
    "Seven questions about your sales team. You get a page back with where things are probably slipping and what to check first.",
};

export const INTRO = {
  title: PAGE.title,
  line: "Answer seven questions about your sales team. You get a page back with where things are probably slipping and what to check first.",
  note: "The last step asks for your name and email.",
  button: "Start",
  by: "Built by J. Tyler Ray. I spent about a year setting and four years closing before I moved into sales ops.",
};

export const CONTACT = {
  title: "Where should I send a copy?",
  button: "Show my results",
  busy: "Getting your results",
  note: "I'll email you a copy of your results and may follow up about them.",
};

/** for someone who opens a link and never took the quiz */
export const SHARED =
  "Someone answered seven questions about their sales team and shared the results with you. I'm J. Tyler Ray. I work in sales ops and wrote these notes.";

export const BOOKING_URL = "https://30cal.jtylerray.com";
export const MAX_PROBLEMS = 3;
export const NONE = "none";

export type Problem = Option & { why: string; check: string };

export const PROBLEMS: Problem[] = [
  {
    id: "call-outcomes",
    label: "Reps don't record what happened on their calls",
    why: "Logging is a separate chore after the call, so it gets skipped on busy days.",
    check: "Take last week's booked calls. Count how many have no outcome.",
  },
  {
    id: "follow-up",
    label: "Follow-up only happens if someone remembers",
    why: "\"Call me Thursday\" lives in the rep's head or in a note nobody else opens.",
    check: "Pick five people who asked for a follow-up. See if each one has a date and an owner.",
  },
  {
    id: "trust-reporting",
    label: "We can't trust the numbers in the reports",
    why: "The calendar, the CRM and the payment processor each count differently, and they rarely get reconciled.",
    check: "Compare last week's booked calls in the calendar and in the CRM. Trace every one that doesn't match.",
  },
  {
    id: "call-visibility",
    label: "We don't know what reps say on calls",
    why: "Even when calls are recorded, nobody has time to listen, so nothing from them reaches the CRM.",
    check: "Find out how many of last week's calls have a recording at all.",
  },
  {
    id: "rep-numbers",
    label: "We can't see how each rep is performing",
    why: "Show rate, close rate and cash get tracked for the team and never split by rep.",
    check: "Ask for one rep's true show rate last month. Time how long the answer takes.",
  },
  {
    id: "crm-junk",
    label: "The CRM is messy and out of date",
    why: "Old pipelines and unused fields pile up until nobody knows which ones count.",
    check: "List your pipelines. Mark the ones with a deal that moved this month.",
  },
  {
    id: "lead-ownership",
    label: "It's not clear who should call a new lead",
    why: "Leads land in a shared list and everyone assumes someone else has it.",
    check: "Open your ten newest leads. See how many have one named owner.",
  },
  {
    id: "speed-to-lead",
    label: "It takes too long to contact new leads",
    why: "The gap between the lead coming in and the first call usually isn't measured.",
    check: "Take your ten newest leads. Write down the minutes to first contact.",
  },
];

export const QUESTIONS: Question[] = [
  {
    key: "role",
    title: "What's your role?",
    options: [
      { id: "founder", label: "Founder or owner" },
      { id: "coo", label: "COO or operations" },
      { id: "manager", label: "Sales manager" },
      { id: "rep", label: "Closer or setter" },
      { id: "other", label: "Something else" },
    ],
  },
  {
    key: "offer",
    title: "What does your main offer cost?",
    options: [
      { id: "u1k", label: "Under $1,000" },
      { id: "1k", label: "$1,000 to $2,999" },
      { id: "3k", label: "$3,000 to $9,999" },
      { id: "10k", label: "$10,000 or more" },
    ],
  },
  {
    key: "team",
    title: "How many setters and closers are on the team?",
    options: [
      { id: "1", label: "1" },
      { id: "2", label: "2" },
      { id: "3-5", label: "3 to 5" },
      { id: "6-15", label: "6 to 15" },
      { id: "16", label: "16 or more" },
    ],
  },
  {
    key: "calls",
    title: "How many sales calls get booked in a month?",
    options: [
      { id: "u30", label: "Under 30" },
      { id: "30", label: "30 to 99" },
      { id: "100", label: "100 to 299" },
      { id: "300", label: "300 or more" },
      { id: "unknown", label: "I don't know" },
    ],
  },
  {
    key: "crm",
    title: "Where do your leads live?",
    options: [
      { id: "ghl", label: "GoHighLevel" },
      { id: "hubspot", label: "HubSpot" },
      { id: "close", label: "Close CRM" },
      { id: "other", label: "Another CRM" },
      { id: "none", label: "Spreadsheets, or nowhere" },
    ],
  },
  {
    key: "problems",
    title: "Which of these are true right now?",
    hint: "Pick up to three.",
    max: MAX_PROBLEMS,
    options: [...PROBLEMS.map(({ id, label }) => ({ id, label })), { id: NONE, label: "None of these" }],
  },
  {
    key: "visibility",
    title: "A sales call ended an hour ago. How do you find out what happened?",
    options: [
      { id: "crm-trust", label: "I check the CRM and trust it" },
      { id: "crm-ask", label: "I check the CRM, then ask the rep" },
      { id: "ask", label: "I ask the rep" },
      { id: "eod", label: "I wait for the end of day report" },
      { id: "never", label: "Often I don't find out" },
      { id: "self", label: "I was on the call" },
    ],
  },
];

const VISIBILITY: Record<string, string> = {
  "crm-trust": "You trust the CRM. Test it once: pick yesterday's calls and compare the calendar to what got logged.",
  "crm-ask": "You already double check the CRM, so you don't fully trust it yet.",
  ask: "Your reporting is whatever the rep remembers. That holds up until the team gets busy.",
  eod: "You're relying on a report the rep fills out later. Check how many of yesterday's calls never made it in.",
  never: "Some of your calls end and nobody but the rep knows how they went. That's worth fixing early.",
  self: "You were on the call, so you know. Check whether anyone else could find out without asking you.",
};

const PROOF = {
  reporting:
    "A sales training company couldn't see its true show rate, its close rate or how much cash each closer collected. I built that reporting and cleaned up their SOPs.",
  calls:
    "A coaching company had no data on what happened after a sales call. They ended up with full visibility into outcomes and objections.",
};

export const ENDINGS: Record<Fit, { title: string; line: string }> = {
  book: {
    title: "Want a second set of eyes on this?",
    line: "Book 30 minutes with me and we'll go through this page. You won't have to explain how a sales team works.",
  },
  share: {
    title: "Send this to whoever runs the team.",
    line: "You see this every day, but someone else probably has to approve fixing it. The link shows these results without your name or email.",
  },
  "not-yet": {
    title: "You don't need me for this yet.",
    line: "Do the checking above first and fix whatever looks worst. Keep the link so you can find this page again.",
  },
};

/* ── the rule ──────────────────────────────────────────────────────── */

const DECIDES = ["founder", "coo", "manager"];

/** the team half of the rule: $3,000+ offer, 2+ reps, and 30+ booked calls a
 *  month or no idea how many, which is the problem in its purest form */
const teamFits = (a: Answers) =>
  ["3k", "10k"].includes(a.offer) && a.team !== "1" && a.calls !== "u30";

/**
 * `shared` is someone opening a link a teammate sent. The role in the link is
 * the sender's, so only the team half counts for the person reading.
 */
export function fitOf(a: Answers, shared = false): Fit {
  if (shared) return teamFits(a) ? "book" : "not-yet";
  if (a.role === "rep") return "share";
  if (!teamFits(a)) return "not-yet";
  return DECIDES.includes(a.role) ? "book" : "share";
}

/* ── the results ───────────────────────────────────────────────────── */

export function labelOf(key: Question["key"], id: string): string {
  return QUESTIONS.find((q) => q.key === key)?.options.find((o) => o.id === id)?.label ?? "";
}

const TEAM: Record<string, string> = {
  "2": "a team of 2",
  "3-5": "a team of 3 to 5",
  "6-15": "a team of 6 to 15",
  "16": "a team of 16 or more",
};
const OFFER: Record<string, string> = {
  u1k: "an offer under $1,000",
  "1k": "a $1,000 to $2,999 offer",
  "3k": "a $3,000 to $9,999 offer",
  "10k": "an offer at $10,000 or more",
};
const CALLS: Record<string, string> = {
  u30: "Fewer than 30 sales calls get booked in a month.",
  "30": "Between 30 and 99 sales calls get booked in a month.",
  "100": "Between 100 and 299 sales calls get booked in a month.",
  "300": "300 or more sales calls get booked in a month.",
};
const CRM: Record<string, string> = {
  ghl: "Leads live in GoHighLevel.",
  hubspot: "Leads live in HubSpot.",
  close: "Leads live in Close.",
  other: "Leads live in a CRM.",
  none: "Leads live in spreadsheets, or nowhere in particular.",
};

export type Results = {
  told: string;
  visibility: string;
  problems: Problem[];
  noProblems: string;
  proof: string;
};

const noCrm = (s: string) => s.replace(/the CRM/g, "the spreadsheet");

export function resultsOf(a: Answers, shared = false): Results {
  const problems = a.problems
    .map((id) => PROBLEMS.find((p) => p.id === id))
    .filter((p): p is Problem => Boolean(p))
    /* no CRM, so don't send them to look in one */
    .map((p) => (a.crm === "none" ? { ...p, why: noCrm(p.why), check: noCrm(p.check) } : p));

  const team =
    a.team === "1"
      ? `One person sells ${OFFER[a.offer]}.`
      : shared
        ? `This is ${TEAM[a.team]} selling ${OFFER[a.offer]}.`
        : `${DECIDES.includes(a.role) ? "You run" : "You're on"} ${TEAM[a.team]} selling ${OFFER[a.offer]}.`;

  const calls =
    a.calls === "unknown"
      ? shared
        ? "They weren't sure how many calls get booked in a month. I'd start by getting that number."
        : "You aren't sure how many calls get booked in a month. I'd start by getting that number."
      : CALLS[a.calls];

  const reporting = ["trust-reporting", "rep-numbers"].includes(problems[0]?.id ?? "");

  return {
    told: `${team} ${calls} ${CRM[a.crm]}`,
    /* written to the person who answered, so a reader who did not is not told
       what they do after a call */
    visibility: shared ? "" : VISIBILITY[a.visibility],
    problems,
    noProblems: problems.length
      ? ""
      : `${shared ? "Nothing on the list was picked." : "You didn't pick anything on the list."} If you want to be sure, take last week's booked calls and count how many have no outcome recorded.`,
    proof: reporting ? PROOF.reporting : PROOF.calls,
  };
}

/* ── answers in, answers out ───────────────────────────────────────── */

/** Anything can arrive in a link or a POST. Only complete, known answers get
 *  through; everything else is null. */
export function readAnswers(v: unknown): Answers | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const out: Record<string, string | string[]> = {};
  for (const q of QUESTIONS) {
    const ids = q.options.map((x) => x.id);
    const raw = o[q.key];
    if (q.max) {
      if (!Array.isArray(raw)) return null;
      const picked = [...new Set(raw)].filter((x): x is string => typeof x === "string" && ids.includes(x));
      if (!picked.length || picked.length > q.max) return null;
      if (picked.includes(NONE) && picked.length > 1) return null;
      out[q.key] = picked;
    } else {
      if (typeof raw !== "string" || !ids.includes(raw)) return null;
      out[q.key] = raw;
    }
  }
  return out as unknown as Answers;
}

/** answers as one readable, name-free link parameter */
export const toParam = (a: Answers) =>
  QUESTIONS.map((q) => (q.max ? a.problems.join("_") : a[q.key])).join("~");

export function fromParam(s: string): Answers | null {
  const parts = s.split("~");
  if (parts.length !== QUESTIONS.length) return null;
  return readAnswers(
    Object.fromEntries(QUESTIONS.map((q, i) => [q.key, q.max ? parts[i].split("_") : parts[i]]))
  );
}
