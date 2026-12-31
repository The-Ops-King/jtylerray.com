import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import GridBackdrop from "../components/GridBackdrop";
import { ACCENTS, applyAccent } from "../accents";
import { SECTIONS, TYLER, WORKSPACE, type Section, type Tool } from "./catalog";
import {
  LEAD_SOURCES,
  OFFER_FIELDS,
  statusOptions,
  businessMissing,
  newOffer,
  emptyAnswers,
  fill,
  inviteAddress,
  domainOf,
  pickedTools,
  progressOf,
  sectionAnswer,
  sectionDone,
  summarize,
  toolFlag,
  type Answers,
  type Business,
  type Client,
  type Offer,
  type Flag,
  type Item,
  type OnboardingRecord,
  type SectionAnswer,
  type ToolAnswer,
} from "./model";
import { merge, same } from "./merge";
import "../card/card.css";
import "../apply/apply.css";
import "./onboarding.css";

/**
 * jtylerray.com/client-onboarding — the access checklist a new client works
 * through.
 *
 * Two screens. Without ?c= it is the start form, which creates a record and
 * sends the client their private link. With ?c=<id> it is their checklist.
 *
 * The record lives server-side (api/onboarding.ts, kept in Qotion), so the
 * client can start on a phone and finish on a laptop. A copy is kept in
 * localStorage too: a save that fails (offline, function down) is not lost,
 * and it is pushed again while the page is open and the next time it loads.
 * If another device saved in between, the two are merged (merge.ts).
 *
 * Drawn in the card's language, like /apply: card.css for structure, apply.css
 * for the lifted contrast, onboarding.css for what only this page has.
 */

const ENDPOINT = "/api/onboarding";
const LAST_KEY = "onb:last";
/* Every edit goes to localStorage at once. The server copy follows a moment
   after they stop typing, and no more often than SAVE_GAP: each save is two to
   four calls to Qotion, which allows 120 a minute across everyone. */
const SAVE_AFTER = 1000;
const SAVE_GAP = 8000;
const RETRY_AFTER = 15000;
const CALL_LIMIT = 65000;

/* tells this page's saves apart from another tab's or device's */
const TAB = Math.random().toString(36).slice(2) + Date.now().toString(36);
const localKey = (id: string) => `onb:${id}`;

/* `base` is the server's copy these answers were built on, which is what lets
   edits from two devices be put together instead of one replacing the other */
type Local = { answers: Answers; base?: Answers; dirty: boolean };

function readLocal(id: string): Local | null {
  try {
    const raw = localStorage.getItem(localKey(id));
    return raw ? (JSON.parse(raw) as Local) : null;
  } catch {
    return null;
  }
}
function writeLocal(id: string, v: Local) {
  try {
    localStorage.setItem(localKey(id), JSON.stringify(v));
    localStorage.setItem(LAST_KEY, id);
  } catch {
    /* private mode or full storage: the server copy still stands */
  }
}
function readLast(): string | null {
  try {
    return localStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
}

class CallError extends Error {
  status: number;
  /** on a 409: what the server has now */
  record?: OnboardingRecord;
  constructor(message: string, status: number, record?: OnboardingRecord) {
    super(message);
    this.status = status;
    this.record = record;
  }
}

async function call<T>(init: RequestInit & { query?: string }): Promise<T> {
  // the server gives up at 60 seconds; without a limit here, one lost request
  // would hold up every save after it
  const stop = new AbortController();
  const limit = window.setTimeout(() => stop.abort(), CALL_LIMIT);
  let res: Response;
  try {
    res = await fetch(ENDPOINT + (init.query ?? ""), {
      ...init,
      headers: { "Content-Type": "application/json" },
      signal: stop.signal,
    });
  } catch {
    throw new CallError("The connection dropped", 0);
  } finally {
    window.clearTimeout(limit);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) {
    throw new CallError(body.error || `Request failed (${res.status})`, res.status, body.record);
  }
  return body as T;
}

export default function Onboarding() {
  useEffect(() => {
    document.title = "Client Onboarding · J. Tyler Ray";
    document.documentElement.setAttribute("data-style", "blueprint");
    const forest = ACCENTS.find((a) => a.id === "green") ?? ACCENTS[0];
    applyAccent(forest.hex, forest.gradient, forest.text);
  }, []);

  const [id, setId] = useState(() => new URLSearchParams(location.search).get("c"));

  const begin = (newId: string) => {
    history.replaceState(null, "", `${location.pathname}?c=${encodeURIComponent(newId)}`);
    setId(newId);
  };

  return (
    <div className="card-page" data-mark="color" data-eyebrow="wide">
      <GridBackdrop cell={48} crosshairs={4} ticks={false} interactive={false} />
      <div className="corners" aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
      </div>

      <main className="card apply onb">
        {id ? <Checklist id={id} /> : <Start onStarted={begin} />}

        <footer className="card-foot">
          <a className="card-site mono" href="https://jtylerray.com">
            jtylerray.com
          </a>
          <span className="mono card-year">2026</span>
        </footer>
      </main>
    </div>
  );
}

/* ── shared bits ────────────────────────────────────────────────────── */

function Contact() {
  return (
    <aside className="onb-contact" aria-label="Contact Tyler">
      <p className="onb-contact-l mono">Stuck? Text me</p>
      <a className="onb-phone" href={`sms:${TYLER.phoneHref}`}>
        {TYLER.phone}
      </a>
      <p className="onb-contact-t">
        Text me now so I have your number. If something breaks, I'll text you back. Email
        works too: <a href={`mailto:${TYLER.email}`}>{TYLER.email}</a>
      </p>
    </aside>
  );
}

function NoPasswords() {
  return (
    <p className="onb-warn">
      Never put a password in this form, an email or a text. The one login I need goes through
      a one-time link, and step 01 shows you how.
    </p>
  );
}

/* ── the start screen ───────────────────────────────────────────────── */

function Start({ onStarted }: { onStarted: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const last = useMemo(readLast, []);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    setError("");
    try {
      const { id } = await call<{ id: string }>({
        method: "POST",
        body: JSON.stringify({ action: "start", ...data }),
      });
      onStarted(id);
    } catch (err) {
      const down = err instanceof CallError && (err.status === 0 || err.status >= 500);
      setError(
        (err instanceof Error ? err.message : String(err)) +
          (down ? ". Nothing was started yet. Wait a minute and press Start again" : "")
      );
      setBusy(false);
    }
  }

  return (
    <>
      <header className="card-head">
        <p className="mono card-eyebrow">Client onboarding</p>
        <h1 className="card-name">Let's get me into your tools.</h1>
        <p className="apply-lede">
          This builds a checklist of every tool I need admin access to. It saves as you go, and
          you'll get a private link so you can finish later on any device.
        </p>
      </header>

      {last && (
        <a className="btn btn-ghost onb-resume" href={`?c=${encodeURIComponent(last)}`}>
          Continue where you left off
        </a>
      )}

      <section className="blk" aria-labelledby="blk-start">
        <header className="blk-head">
          <h2 className="blk-title" id="blk-start">
            Start new onboarding
          </h2>
          <span className="blk-sub mono">Takes a minute</span>
        </header>

        <form className="form" onSubmit={onSubmit}>
          <div className="field-pair">
            <Field name="firstName" label="First name" autoComplete="given-name" />
            <Field name="lastName" label="Last name" autoComplete="family-name" />
          </div>
          <div className="field-pair">
            <Field name="email" label="Email" type="email" autoComplete="email" />
            <Field name="phone" label="Phone" type="tel" autoComplete="tel" />
          </div>
          <div className="field-pair">
            <Field name="company" label="Company name" autoComplete="organization" />
            <Field
              name="website"
              label="Company website"
              placeholder="acme.com"
              autoComplete="url"
              inputMode="url"
            />
          </div>

          <input
            className="field-hp"
            name="fax"
            type="text"
            tabIndex={-1}
            autoComplete="off"
            aria-hidden="true"
          />

          {error && (
            <p className="form-err" role="alert">
              {error}. Text me at {TYLER.phone} if it keeps happening.
            </p>
          )}

          <button className="btn btn-fill form-send" type="submit" disabled={busy}>
            {busy ? "Starting…" : "Start onboarding"}
          </button>
        </form>
      </section>

      <NoPasswords />
    </>
  );
}

function Field(props: {
  name: string;
  label: string;
  type?: string;
  autoComplete?: string;
  placeholder?: string;
  inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"];
}) {
  const { label, ...rest } = props;
  return (
    <label className="field">
      <span className="field-l mono">{label}</span>
      <input className="field-i" type="text" required {...rest} />
    </label>
  );
}

/* ── the checklist ──────────────────────────────────────────────────── */

type Save = "saved" | "saving" | "offline" | "refused";

function Checklist({ id }: { id: string }) {
  const [record, setRecord] = useState<OnboardingRecord | null>(null);
  const [answers, setAnswers] = useState<Answers>(emptyAnswers);
  const [loadError, setLoadError] = useState("");
  /* the link is fine but the server isn't: worth another try, not a new start */
  const [canRetry, setCanRetry] = useState(false);
  const [tries, setTries] = useState(0);
  const [save, setSave] = useState<Save>("saved");
  /* why the server won't take a save, when trying again can't help */
  const [refusal, setRefusal] = useState("");
  const [changed, setChanged] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef(answers);
  const inFlight = useRef<Promise<unknown> | null>(null);
  const lastSave = useRef(0);
  /* the server's copy as this page last knew it */
  const synced = useRef({ answers: emptyAnswers(), rev: 0, n: 0 });
  const count = useRef(0);

  const keep = useCallback(() => {
    const dirty = !same(latest.current, synced.current.answers);
    writeLocal(id, { answers: latest.current, base: synced.current.answers, dirty });
    return dirty;
  }, [id]);

  /** Takes in the server's copy without losing edits it hasn't had yet. True
   *  if there is still something to save. */
  const adopt = useCallback(
    (rec: OnboardingRecord) => {
      const theirs = { ...emptyAnswers(), ...rec.answers };
      const next = merge(synced.current.answers, latest.current, theirs);
      synced.current = { answers: theirs, rev: rec.rev, n: count.current };
      latest.current = next;
      setAnswers(next);
      setRecord(rec);
      const dirty = keep();
      setChanged(rec.changed || (dirty && !!rec.submittedAt));
      return dirty;
    },
    [keep]
  );

  /** Everything the server needs to place a save; see api/onboarding.ts. */
  const body = useCallback(
    (a: Answers) => {
      const summary = summarize(a);
      const { answered, total } = progressOf(a, summary);
      const n = ++count.current;
      return {
        n,
        json: { id, answers: a, summary, progress: `${answered} of ${total}`, base: synced.current.rev, tab: TAB, n },
      };
    },
    [id]
  );

  const landed = useCallback(
    (a: Answers, n: number, rev: number) => {
      if (n > synced.current.n) synced.current = { answers: a, rev, n };
      return keep();
    },
    [keep]
  );

  const stopTimer = () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  };

  /** One call at a time, sends included, so an older one can't land on top of
   *  a newer one. */
  const queued = useCallback(async <T,>(job: () => Promise<T>): Promise<T> => {
    while (inFlight.current) await inFlight.current.catch(() => {});
    const p = job();
    inFlight.current = p;
    try {
      return await p;
    } finally {
      if (inFlight.current === p) inFlight.current = null;
    }
  }, []);

  const push = useCallback(async () => {
    stopTimer();
    setSave("saving");
    await queued(async () => {
      for (let go = 0; go < 4; go++) {
        const a = latest.current;
        const { n, json } = body(a);
        lastSave.current = Date.now();
        try {
          const { rev } = await call<{ rev: number }>({ method: "PUT", body: JSON.stringify(json) });
          setRefusal("");
          if (!landed(a, n, rev)) setSave("saved");
          // a newer edit has its own timer
          return;
        } catch (err) {
          const status = err instanceof CallError ? err.status : 0;
          if (err instanceof CallError && err.record) {
            if (adopt(err.record)) continue;
            setSave("saved");
            return;
          }
          if (status >= 400 && status < 500 && status !== 429) {
            setRefusal((err as Error).message);
            setSave("refused");
            return;
          }
          break;
        }
      }
      setSave("offline");
      if (timer.current === undefined) timer.current = window.setTimeout(push, RETRY_AFTER);
    });
  }, [adopt, body, landed, queued]);

  /* load: the server's record, with anything this browser still had to send
     merged into it */
  useEffect(() => {
    let live = true;
    call<{ record: OnboardingRecord }>({ method: "GET", query: `?id=${encodeURIComponent(id)}` })
      .then(({ record }) => {
        if (!live) return;
        const local = readLocal(id);
        if (local?.dirty) {
          synced.current = { answers: local.base ?? emptyAnswers(), rev: 0, n: 0 };
          latest.current = local.answers;
        }
        if (adopt(record)) push();
      })
      .catch((err) => {
        if (!live) return;
        const status = err instanceof CallError ? err.status : 0;
        setCanRetry(status === 0 || status >= 500 || status === 429);
        setLoadError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      live = false;
    };
  }, [id, tries, adopt, push]);

  const update = useCallback(
    (fn: (a: Answers) => Answers) => {
      latest.current = fn(latest.current);
      setAnswers(latest.current);
      keep();
      stopTimer();
      timer.current = window.setTimeout(
        push,
        Math.max(SAVE_AFTER, lastSave.current + SAVE_GAP - Date.now())
      );
      setSave("saving");
      setChanged(true);
    },
    [keep, push]
  );

  const submit = useCallback(async () => {
    const pending = timer.current !== undefined;
    stopTimer();
    try {
      await queued(async () => {
        stopTimer();
        const a = latest.current;
        const { n, json } = body(a);
        const { submittedAt, rev } = await call<{ submittedAt: string; rev: number }>({
          method: "POST",
          body: JSON.stringify({ action: "submit", ...json }),
        });
        const dirty = landed(a, n, rev);
        if (!dirty) setSave("saved");
        setChanged(dirty);
        setRecord((r) => r && { ...r, submittedAt });
      });
    } catch (err) {
      if (err instanceof CallError && err.record) {
        if (adopt(err.record)) push();
        throw new Error("Some answers were just changed on another device. Check them and press Send again");
      }
      if (keep() && (pending || timer.current === undefined)) {
        stopTimer();
        timer.current = window.setTimeout(push, RETRY_AFTER);
      }
      throw err;
    }
  }, [adopt, body, keep, landed, push, queued]);

  /* An edit still waiting its turn would be lost to other devices if the tab
     closed now, so it is sent the moment the page is hidden, beside whatever
     is already going, and keepalive lets it outlive the page. Later saves wait
     for it. Coming back, the page picks up what another device did. */
  useEffect(() => {
    const flush = () => {
      if (timer.current === undefined) return;
      const a = latest.current;
      const { n, json } = body(a);
      const sent = call<{ rev: number; late?: boolean }>({
        method: "PUT",
        body: JSON.stringify(json),
        keepalive: true,
      }).then(
        ({ rev, late }) => {
          if (!late) landed(a, n, rev);
        },
        () => {
          /* still marked unsaved, so the normal save tries again */
        }
      );
      const all = Promise.all([inFlight.current?.catch(() => {}), sent]);
      inFlight.current = all;
      all.finally(() => {
        if (inFlight.current === all) inFlight.current = null;
      });
    };
    const refresh = () => {
      if (timer.current !== undefined || inFlight.current) return;
      queued(async () => {
        const { record } = await call<{ record: OnboardingRecord }>({
          method: "GET",
          query: `?id=${encodeURIComponent(id)}`,
        });
        if (record.rev !== synced.current.rev || record.submittedAt) adopt(record);
      }).then(
        () => {
          if (keep()) push();
        },
        () => {
          /* the next save finds out */
        }
      );
    };
    const onVisible = () => (document.visibilityState === "hidden" ? flush() : refresh());
    const onOnline = () => {
      if (keep()) push();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      stopTimer();
    };
  }, [id, adopt, body, keep, landed, push, queued]);

  if (loadError) {
    return (
      <>
        <header className="card-head">
          <p className="mono card-eyebrow">Client onboarding</p>
          <h1 className="card-name">
            {canRetry ? "Your answers can't open right now." : "That link didn't load."}
          </h1>
          <p className="apply-lede">
            {loadError}.{" "}
            {canRetry
              ? "Your link is fine. Wait a minute and try again, or text me."
              : "Check the link in your email, or text me and I'll sort it out."}
          </p>
        </header>
        {canRetry && (
          <button
            type="button"
            className="btn btn-fill onb-resume"
            onClick={() => {
              setLoadError("");
              setTries((n) => n + 1);
            }}
          >
            Try again
          </button>
        )}
        <Contact />
        {!canRetry && (
          <a className="btn btn-ghost onb-resume" href={location.pathname}>
            Start new onboarding
          </a>
        )}
      </>
    );
  }

  if (!record) {
    return (
      <header className="card-head">
        <p className="mono card-eyebrow">Client onboarding</p>
        <h1 className="card-name">Loading…</h1>
      </header>
    );
  }

  return (
    <ChecklistBody
      record={record}
      answers={answers}
      update={update}
      save={save}
      refusal={refusal}
      changed={changed}
      submit={submit}
    />
  );
}

type Update = (fn: (a: Answers) => Answers) => void;

/* ── pages ──────────────────────────────────────────────────────────── */

/**
 * Three pages instead of one long one. The record and the autosave are the
 * same either way; only what is on screen changes. The page lives in the URL
 * hash (#2), so a refresh stays put and the browser's back button goes back
 * a page.
 */
type StepN = 1 | 2 | 3;
type Step = { n: StepN; title: string; sub: string; sections: string[] };

const STEPS: Step[] = [
  {
    n: 1,
    title: "Your tools",
    sub: "Logins, payments, contracts, CRM and forms",
    sections: ["ws", "communication", "payments", "contracts", "crm", "forms"],
  },
  {
    n: 2,
    title: "Calls & delivery",
    sub: "Meetings, recordings, calendars, automations, fulfillment and SOPs",
    sections: ["meetings", "recording", "calendar", "automation", "fulfillment", "sops"],
  },
  {
    n: 3,
    title: "Your business",
    sub: "Leads, sales process, offers and delivery, then send",
    sections: ["business"],
  },
];

const stepOf = (sectionId: string | undefined): StepN =>
  STEPS.find((st) => st.sections.includes(sectionId ?? ""))?.n ?? 3;

const hashStep = (): StepN | null => {
  const n = Number(location.hash.replace("#", ""));
  return n === 1 || n === 2 || n === 3 ? n : null;
};

type Blocker = { label: string; anchor: string; step: StepN };

function ChecklistBody({
  record,
  answers,
  update,
  save,
  refusal,
  changed,
  submit,
}: {
  record: OnboardingRecord;
  answers: Answers;
  update: Update;
  save: Save;
  refusal: string;
  changed: boolean;
  submit: () => Promise<void>;
}) {
  const { client } = record;
  const invite = inviteAddress(answers, client);
  const items = useMemo(() => summarize(answers), [answers]);
  const missing = useMemo(() => businessMissing(answers.business), [answers.business]);

  /* Everything that stands between the client and Send, in page order.
     Step 01 counts: the login is the one thing everything else needs. */
  const wsPending = answers.workspace.status !== "done";
  const blockers: Blocker[] = [
    ...(wsPending ? [{ label: "Workspace login", anchor: "sec-ws", step: 1 as StepN }] : []),
    ...items
      .filter((i) => i.flag === "todo")
      .map((i) => ({
        label: i.tool === "Not picked yet" ? i.section : i.tool,
        anchor: i.anchor ?? "",
        step: stepOf(i.sectionId),
      })),
    ...missing.map((m) => ({ ...m, step: 3 as StepN })),
  ];
  const { answered, total } = progressOf(answers, items);

  /* the page: from the URL if it names one, otherwise the first page that
     still needs something, so a returning client lands where they left off */
  const [step, setStepState] = useState<StepN>(() => hashStep() ?? blockers[0]?.step ?? 3);
  useEffect(() => {
    const onPop = () => setStepState(hashStep() ?? 1);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const goStep = (n: StepN, anchor?: string) => {
    if (n !== step) {
      history.pushState(null, "", `${location.pathname}${location.search}#${n}`);
      setStepState(n);
    }
    // after the new page renders
    requestAnimationFrame(() =>
      // a new page opens at the page switcher, not above the greeting
      jump(anchor ?? "onb-pages")
    );
  };
  const goTo = (b: Blocker) => goStep(b.step, b.anchor);

  const left = (n: StepN) => blockers.filter((b) => b.step === n).length;
  const current = STEPS[step - 1]!;
  const nextHere = blockers.find((b) => b.step === step);

  /* the bottom bar's one action: the next gap on this page, else the next
     page, else the next gap anywhere, else Send */
  const action: BarAction = nextHere
    ? { kicker: "Jump to next question ↓", label: nextHere.label, run: () => goTo(nextHere) }
    : step < 3
      ? {
          kicker: "This page is done",
          label: `Next page: ${STEPS[step]!.title} →`,
          run: () => goStep((step + 1) as StepN),
        }
      : blockers[0]
        ? {
            kicker: `Still to do, page ${blockers[0].step}`,
            label: blockers[0].label,
            run: () => goTo(blockers[0]),
          }
        : { kicker: "Everything's answered", label: "Go to Send ↓", run: () => jump("blk-send") };

  return (
    <>
      <header className="card-head">
        <p className="mono card-eyebrow">{client.company} onboarding</p>
        <h1 className="card-name">Hi {client.firstName}.</h1>
        {step === 1 && (
          <p className="apply-lede">
            Three short pages: two on access to your tools, one about your business. Everything
            saves as you go, so you can leave and come back from your link.
          </p>
        )}
      </header>

      {record.submittedAt && (
        <p className="onb-sent">
          Sent to Tyler on{" "}
          {new Date(record.submittedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}.{" "}
          {changed
            ? "You've changed something since. Send the update from page 3 so Tyler gets it."
            : "You can still change anything and send an update."}
        </p>
      )}

      {save === "refused" && (
        <p className="form-err" role="alert">
          Your last change isn't saved. {refusal}. Text me at {TYLER.phone} if you're stuck.
        </p>
      )}

      <LinkBox id={record.id} />

      <nav className="onb-steps-nav" id="onb-pages" aria-label="Pages">
        {STEPS.map((st) => {
          const n = left(st.n as StepN);
          return (
            <button
              key={st.n}
              type="button"
              className={`onb-stepbtn${st.n === step ? " is-on" : ""}${n === 0 ? " is-done" : ""}`}
              aria-current={st.n === step ? "step" : undefined}
              onClick={() => goStep(st.n as StepN)}
            >
              <span className="onb-stepbtn-n mono">{n === 0 ? "✓" : st.n}</span>
              <span className="onb-stepbtn-t">{st.title}</span>
              <span className="onb-stepbtn-l mono">{n === 0 ? "Done" : `${n} left`}</span>
            </button>
          );
        })}
      </nav>

      <div className="onb-part">
        <p className="mono onb-part-n">Page {step} of 3</p>
        <p className="onb-part-t">{current.title}</p>
        <p className="onb-part-s">{current.sub}</p>
      </div>

      {step === 1 && <WorkspaceStep answers={answers} update={update} client={client} />}
      {step < 3 &&
        SECTIONS.map((s, i) =>
          current.sections.includes(s.id) ? (
            <SectionBlock
              key={s.id}
              n={i + 2}
              section={s}
              answers={answers}
              update={update}
              invite={invite}
            />
          ) : null
        )}

      {step === 3 && (
        <>
          <BusinessPart business={answers.business ?? {}} update={update} />
          <AccessList items={items} />
          <Submit
            record={record}
            items={items}
            blockers={blockers}
            onJump={goTo}
            changed={changed}
            submit={submit}
          />
        </>
      )}

      <div className="onb-pagenav">
        {step > 1 ? (
          <button type="button" className="btn btn-ghost" onClick={() => goStep((step - 1) as StepN)}>
            ← {STEPS[step - 2]!.title}
          </button>
        ) : (
          <span />
        )}
        {step < 3 && (
          <button type="button" className="btn btn-fill" onClick={() => goStep((step + 1) as StepN)}>
            Next page: {STEPS[step]!.title} →
          </button>
        )}
      </div>

      <NoPasswords />

      <NextBar answered={answered} total={total} save={save} action={action} />
    </>
  );
}

type BarAction = { kicker: string; label: string; run: () => void };

function jump(anchor: string) {
  const el = document.getElementById(anchor);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "start" });
}

/** pinned to the bottom: how far along, whether it saved, and one tap to
    whatever comes next. The kicker says what the tap does. */
function NextBar({
  answered,
  total,
  save,
  action,
}: {
  answered: number;
  total: number;
  save: Save;
  action: BarAction;
}) {
  return (
    <div className="onb-nextbar" role="region" aria-label="Progress">
      <div className="onb-nextbar-in">
        <p className="onb-nextbar-t mono">
          <span>
            {answered}/{total} answered
          </span>
          <span className={`onb-save is-${save}`} aria-live="polite">
            {save === "saved" ? "Saved" : save === "saving" ? "Saving…" : save === "refused" ? "Not saved" : "Saved here only, retrying"}
          </span>
        </p>
        <button type="button" className="btn btn-fill onb-nextbar-b" onClick={action.run}>
          <span className="onb-nextbar-k">{action.kicker}</span>
          <span className="onb-nextbar-l">{action.label}</span>
        </button>
      </div>
    </div>
  );
}

/** the private link and the phone number, in one panel, so the first
    question is on the first screen of a phone */
function LinkBox({ id }: { id: string }) {
  const url = `${location.origin}${location.pathname}?c=${encodeURIComponent(id)}`;
  const [copied, setCopied] = useState(false);
  return (
    <div className="onb-link">
      <div className="onb-link-row">
        <input
          className="field-i onb-link-i"
          readOnly
          value={url}
          aria-label="Your private link"
          onFocus={(e) => e.target.select()}
        />
        <button
          className="btn btn-ghost onb-copy"
          type="button"
          onClick={() =>
            navigator.clipboard?.writeText(url).then(
              () => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1600);
              },
              () => {}
            )
          }
        >
          {copied ? "Copied" : "Copy link"}
        </button>
      </div>
      <p className="onb-contact-t">Your private link. It's in your email too, so keep it to yourself.</p>
      <p className="onb-stuck">
        Stuck? Text me{" "}
        <a className="onb-stuck-n" href={`sms:${TYLER.phoneHref}`}>
          {TYLER.phone}
        </a>
      </p>
    </div>
  );
}

/* ── 01 · workspace ─────────────────────────────────────────────────── */

function WorkspaceStep({
  answers,
  update,
  client,
}: {
  answers: Answers;
  update: Update;
  client: Client;
}) {
  const w = answers.workspace;
  const suggested = `team@${domainOf(client.website) || "yourcompany.com"}`;
  const setW = (patch: Partial<Answers["workspace"]>) =>
    update((a) => ({ ...a, workspace: { ...a.workspace, ...patch } }));
  const done = w.status === "done";
  // neutral until done: red on arrival reads as an error the client made
  const flag = done ? "green" : "todo";

  return (
    <section className="blk onb-sec" aria-labelledby="sec-ws">
      <header className="blk-head">
        <span className="blk-sub mono">01 · Start here</span>
        <h2 className="blk-title" id="sec-ws">
          Google Workspace Login
        </h2>
      </header>

      <div className={`onb-tool is-${flag}`}>
        <p className="onb-p onb-p-first">
          Start by creating a <strong>{suggested}</strong> Google Workspace email and make it a
          Super Admin. Then send the login to <strong>{TYLER.email}</strong>.
        </p>

        <HowTo>
          <ol className="onb-steps">
            {WORKSPACE.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <p className="onb-note">
            This adds one user to your Workspace bill. When I first sign in I'll change the
            password and put two-step verification on my phone.
          </p>
          <p className="onb-docs">
            {WORKSPACE.docs.map((d) => (
              <a key={d.href} href={d.href} target="_blank" rel="noreferrer">
                {d.label} ↗
              </a>
            ))}
          </p>
        </HowTo>

        <button
          type="button"
          className={done ? "onb-toggle is-on" : "onb-toggle"}
          aria-pressed={done}
          onClick={() =>
            setW(done ? { status: "notyet" } : { status: "done", email: w.email || suggested })
          }
        >
          {done ? "Done." : "Done?"}
          <span className="onb-toggle-box" aria-hidden="true">
            {done ? "✓" : ""}
          </span>
        </button>

        {done && (
          <label className="field">
            <span className="field-l mono">The address you created</span>
            <input
              className="field-i"
              type="email"
              placeholder={suggested}
              value={w.email ?? ""}
              onChange={(e) => setW({ email: e.target.value })}
            />
          </label>
        )}

        <Notes value={w.note} onChange={(note) => setW({ note })} />
      </div>
    </section>
  );
}

/* ── 02+ · the tool sections ────────────────────────────────────────── */

function SectionBlock({
  n,
  section,
  answers,
  update,
  invite,
}: {
  n: number;
  section: Section;
  answers: Answers;
  update: Update;
  invite: string;
}) {
  const sa = sectionAnswer(answers, section.id);
  const otherId = `${section.id}:other`;
  const tools = pickedTools(section, sa);
  const done = sectionDone(section, answers);

  const setSA = (fn: (s: SectionAnswer) => SectionAnswer) =>
    update((a) => ({
      ...a,
      sections: { ...a.sections, [section.id]: fn(sectionAnswer(a, section.id)) },
    }));

  const toggle = (toolId: string) =>
    setSA((s) => ({
      ...s,
      none: false,
      picked: s.picked.includes(toolId)
        ? s.picked.filter((p) => p !== toolId)
        : [...s.picked, toolId],
    }));

  const setTool = (toolId: string, patch: Partial<ToolAnswer>) =>
    setSA((s) => ({ ...s, tools: { ...s.tools, [toolId]: { ...s.tools[toolId], ...patch } } }));

  const pad = String(n).padStart(2, "0");

  return (
    <section className="blk onb-sec" aria-labelledby={`sec-${section.id}`}>
      <header className="blk-head">
        <span className="blk-sub mono">
          {pad} · {done ? "Answered" : "To do"}
        </span>
        <h2 className="blk-title" id={`sec-${section.id}`}>
          {section.title}
        </h2>
      </header>

      <p className="onb-q">
        {section.question ?? `What do you use for ${section.noun}? Pick all that apply.`}
      </p>
      <div className="onb-chips" role="group" aria-label={`${section.title} tools`}>
        {section.tools.map((t) => (
          <Chip key={t.id} on={sa.picked.includes(t.id)} onClick={() => toggle(t.id)}>
            {t.name}
          </Chip>
        ))}
        <Chip on={sa.picked.includes(otherId)} onClick={() => toggle(otherId)}>
          Other
        </Chip>
        <Chip
          on={!!sa.none}
          onClick={() => setSA((s) => ({ ...s, none: !s.none, picked: s.none ? s.picked : [] }))}
        >
          {section.noneLabel ?? "We don't use one"}
        </Chip>
      </div>

      {sa.none && <p className="onb-note onb-ok">Ok, we'll need one.</p>}

      {sa.picked.includes(otherId) && (
        <label className="field onb-other">
          <span className="field-l mono">What's it called?</span>
          <input
            className="field-i"
            type="text"
            value={sa.otherName ?? ""}
            onChange={(e) => setSA((s) => ({ ...s, otherName: e.target.value }))}
          />
        </label>
      )}

      {tools.length > 1 && (
        <p className="onb-p">
          Got it, {tools.length} tools. I need admin in every one of them.
        </p>
      )}

      {tools.map((t) => (
        <ToolCard
          key={t.id}
          tool={t}
          ans={sa.tools[t.id]}
          invite={invite}
          onChange={(patch) => setTool(t.id, patch)}
        />
      ))}
    </section>
  );
}

function ToolCard({
  tool,
  ans,
  invite,
  onChange,
}: {
  tool: Tool;
  ans: ToolAnswer | undefined;
  invite: string;
  onChange: (patch: Partial<ToolAnswer>) => void;
}) {
  const { flag } = toolFlag(tool, ans);
  const settled = ans?.status === "admin" || ans?.status === "login";
  const needsSteps = ans?.status && !settled;

  return (
    <div className={`onb-tool is-${flag}`} id={`tool-${tool.id}`}>
      <div className="onb-tool-head">
        <Dot flag={flag} />
        <h3 className="onb-tool-name">{tool.name}</h3>
      </div>
      {tool.note && (
        <p className="onb-note">
          <Text s={fill(tool.note, invite)} />
        </p>
      )}

      {tool.paid && (
        <>
          <p className="onb-q">Are you on a paid {tool.name} plan?</p>
          <Choice
            name={`${tool.id}-paid`}
            options={[
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ]}
            value={ans?.paid}
            onChange={(v) => onChange({ paid: v as ToolAnswer["paid"] })}
          />
          {ans?.paid === "no" && <p className="onb-note onb-ok">Ok, we'll need that.</p>}
        </>
      )}

      <p className="onb-q">
        {/* names the account being added, from "The address you created" */}
        {tool.slackLogin ? (
          <>
            Does <strong>{invite}</strong> have access to {tool.name}?
          </>
        ) : (
          <>
            Have you added <strong>{tool.byPhone ? TYLER.phone : invite}</strong> as {tool.role} in{" "}
            {tool.name}?
          </>
        )}
      </p>
      <Choice
        name={`${tool.id}-status`}
        options={statusOptions(tool)}
        value={ans?.status}
        onChange={(v) => onChange({ status: v })}
        bad={["partial", "none", "unsure"]}
      />

      {needsSteps && <p className="onb-alert">I need {tool.role} here.</p>}

      {!settled && (
        <HowTo>
          <ol className="onb-steps">
            {tool.steps.map((s) => (
              <li key={s}>
                <Text s={fill(s, invite)} />
              </li>
            ))}
          </ol>
          {tool.docs && (
            <p className="onb-docs">
              <a href={tool.docs.href} target="_blank" rel="noreferrer">
                {tool.docs.label} ↗
              </a>
            </p>
          )}
          <p className="onb-note">Once it's done, switch the answer above to "Yes, admin."</p>
        </HowTo>
      )}

      <Notes value={ans?.note} onChange={(note) => onChange({ note })} />
    </div>
  );
}

/* ── the access list and the send ───────────────────────────────────── */

function AccessList({ items }: { items: Item[] }) {
  return (
    <section className="blk" aria-labelledby="blk-list">
      <header className="blk-head">
        <span className="blk-sub mono">Your list</span>
        <h2 className="blk-title" id="blk-list">
          Access checklist
        </h2>
      </header>
      <ul className="onb-list">
        {items.map((it, i) => (
          <li key={i} className={`onb-row is-${it.flag}`}>
            <Dot flag={it.flag} />
            <span className="onb-row-main">
              <span className="onb-row-tool">{it.tool}</span>
              <span className="onb-row-sec mono">{it.section}</span>
            </span>
            <span className="onb-row-why">
              {it.flag === "red" ? it.reason : it.flag === "todo" ? "To do" : it.answer}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Submit({
  record,
  items,
  blockers,
  onJump,
  changed,
  submit,
}: {
  record: OnboardingRecord;
  items: Item[];
  blockers: Blocker[];
  onJump: (b: Blocker) => void;
  changed: boolean;
  submit: () => Promise<void>;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const red = items.filter((i) => i.flag === "red");

  async function send() {
    setBusy(true);
    setError("");
    try {
      await submit();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      // on a failure too: the message is on the page, behind the box
      setConfirm(false);
      setBusy(false);
    }
  }

  return (
    <section className="blk onb-send" id="blk-send" aria-label="Send">
      {record.submittedAt && (
        <div className="form-done">
          <p className="form-done-t">{changed ? "You've made changes since you sent this." : "Sent."}</p>
          <p className="form-done-l">
            {changed
              ? "I have the version you sent before. Press Send the update below and I'll get the new one."
              : "I've got your list and I'll check each one. If something's off, I'll text you. If you change anything, send it again and I'll get the update."}
          </p>
        </div>
      )}

      {blockers.length > 0 && (
        <div className="onb-blockers">
          <p className="onb-note">
            {blockers.length} left before you can send. Tap one to go to it:
          </p>
          <ul>
            {blockers.map((b) => (
              <li key={b.anchor + b.label}>
                <button type="button" className="onb-jump" onClick={() => onJump(b)}>
                  {b.label}
                  {b.step !== 3 && <span className="onb-jump-p mono"> · page {b.step}</span>}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {error && (
        <p className="form-err" role="alert">
          Not sent. {error}. Your answers are still here. Wait a minute and press Send again, or text me.
        </p>
      )}

      <button
        className="btn btn-fill form-send"
        type="button"
        disabled={busy || blockers.length > 0}
        onClick={() => (red.length ? setConfirm(true) : send())}
      >
        {busy ? "Sending…" : record.submittedAt ? "Send the update to Tyler" : "Send it to Tyler"}
      </button>

      {confirm && (
        <div className="onb-modal" role="dialog" aria-modal="true" aria-labelledby="onb-confirm">
          <div className="onb-modal-box">
            <h2 className="blk-title" id="onb-confirm">
              Are you sure?
            </h2>
            <p className="onb-p">I still can't do my job in these:</p>
            <ul className="onb-list">
              {red.map((r, i) => (
                <li key={i} className="onb-row is-red">
                  <Dot flag="red" />
                  <span className="onb-row-main">
                    <span className="onb-row-tool">{r.tool}</span>
                  </span>
                  <span className="onb-row-why">{r.reason}</span>
                </li>
              ))}
            </ul>
            <div className="onb-modal-act">
              <button className="btn btn-fill" type="button" onClick={() => setConfirm(false)}>
                Go back and fix
              </button>
              <button className="btn btn-ghost" type="button" disabled={busy} onClick={send}>
                {busy ? "Sending…" : "Send anyway"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

/* ── part 2 · the business ──────────────────────────────────────────── */

function BusinessPart({ business: b, update }: { business: Business; update: Update }) {
  const setB = (fn: (b: Business) => Business) =>
    update((a) => ({ ...a, business: fn(a.business ?? {}) }));

  /* there is always at least one offer card on screen. Until something is
     typed in it, it exists only here, so an untouched form saves nothing */
  const offers: Offer[] = b.offers?.length ? b.offers : [{ id: "first" }];
  const setOffer = (i: number, patch: Partial<Offer>) =>
    setB((cur) => {
      // the on-screen first card keeps its id, so the field keeps focus
      const list = cur.offers?.length ? [...cur.offers] : [{ id: "first" }];
      list[i] = { ...list[i], ...patch };
      return { ...cur, offers: list };
    });
  const addOffer = () =>
    setB((cur) => ({
      ...cur,
      offers: [...(cur.offers?.length ? cur.offers : [{ id: "first" }]), newOffer()],
    }));
  const removeOffer = (i: number) =>
    setB((cur) => ({ ...cur, offers: (cur.offers ?? []).filter((_, j) => j !== i) }));

  const sources = b.leadSources ?? [];
  const toggleSource = (src: string) =>
    setB((cur) => {
      const list = cur.leadSources ?? [];
      return {
        ...cur,
        leadSources: list.includes(src) ? list.filter((x) => x !== src) : [...list, src],
      };
    });

  return (
    <>
      <section className="blk onb-sec" aria-labelledby="biz-leads">
        <header className="blk-head">
          <h2 className="blk-title" id="biz-leads">
            Leads
          </h2>
        </header>
        <p className="onb-q">Where do your leads come from? Pick all that apply.</p>
        <div className="onb-chips" role="group" aria-label="Lead sources">
          {LEAD_SOURCES.map((src) => (
            <Chip key={src} on={sources.includes(src)} onClick={() => toggleSource(src)}>
              {src}
            </Chip>
          ))}
        </div>
        {sources.includes("Other") && (
          <TextField
            label="Where else?"
            value={b.leadOther}
            onChange={(v) => setB((cur) => ({ ...cur, leadOther: v }))}
          />
        )}
      </section>

      <section className="blk onb-sec" aria-labelledby="biz-setting">
        <header className="blk-head">
          <h2 className="blk-title" id="biz-setting">
            Setting and closing
          </h2>
        </header>
        <TextField
          long
          label="How do calls get booked, and who books them?"
          placeholder="e.g. setters DM inbound leads on IG and book them from a GHL calendar"
          value={b.setting}
          onChange={(v) => setB((cur) => ({ ...cur, setting: v }))}
        />
        <div id="biz-booked">
          <TextField
            long
            label="What happens after someone books, up to the close?"
            placeholder="Reminders, pre-call videos, who takes the call, follow-up if they don't buy"
            value={b.booked}
            onChange={(v) => setB((cur) => ({ ...cur, booked: v }))}
          />
        </div>
      </section>

      <section className="blk onb-sec" aria-labelledby="biz-offers">
        <header className="blk-head">
          <h2 className="blk-title" id="biz-offers">
            Offers
          </h2>
        </header>
        <p className="onb-p">One card per offer, low ticket and high ticket.</p>
        {offers.map((o, i) => (
          <div className="onb-tool onb-offer" id={`offer-${o.id}`} key={o.id}>
            <div className="onb-tool-head onb-offer-head">
              <h3 className="onb-tool-name">{(o.name ?? "").trim() || `Offer ${i + 1}`}</h3>
              {offers.length > 1 && (
                <button
                  type="button"
                  className="onb-remove"
                  onClick={() => window.confirm("Remove this offer?") && removeOffer(i)}
                >
                  Remove
                </button>
              )}
            </div>
            {OFFER_FIELDS.map((f) => (
              <TextField
                key={f.key}
                long={f.long}
                label={f.label}
                placeholder={f.placeholder}
                value={o[f.key]}
                onChange={(v) => setOffer(i, { [f.key]: v })}
              />
            ))}
          </div>
        ))}
        <button type="button" className="btn btn-ghost onb-add" onClick={addOffer}>
          + Add another offer
        </button>
      </section>

      <section className="blk onb-sec" aria-labelledby="biz-fulfillment">
        <header className="blk-head">
          <h2 className="blk-title" id="biz-fulfillment">
            Fulfillment
          </h2>
        </header>
        <TextField
          long
          label="What do you deliver after the sale, and who on your team delivers it?"
          placeholder="Onboarding call, weekly group calls, community, 1:1 support… and who runs each"
          value={b.fulfillment}
          onChange={(v) => setB((cur) => ({ ...cur, fulfillment: v }))}
        />
        <p className="onb-note">The software you deliver it in goes in Fulfillment platform, in Part 1.</p>
      </section>
    </>
  );
}

function TextField({
  label,
  value,
  onChange,
  placeholder,
  long,
}: {
  label: string;
  value: string | undefined;
  onChange: (v: string) => void;
  placeholder?: string;
  long?: boolean;
}) {
  return (
    <label className="field onb-field">
      <span className="onb-field-l">{label}</span>
      {long ? (
        <textarea
          className="field-i field-t"
          rows={4}
          placeholder={placeholder}
          value={value ?? ""}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <input
          className="field-i"
          type="text"
          placeholder={placeholder}
          value={value ?? ""}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </label>
  );
}

/* ── controls ───────────────────────────────────────────────────────── */

function Choice<T extends string>({
  name,
  options,
  value,
  onChange,
  bad = [],
}: {
  name: string;
  options: { id: T; label: string }[];
  value: T | undefined;
  onChange: (v: T) => void;
  /** answers that mean Tyler still can't work; picked, they show red */
  bad?: T[];
}) {
  return (
    <div className="onb-choice" role="radiogroup">
      {options.map((o) => (
        <label
          key={o.id}
          className={
            value === o.id ? `onb-opt is-on${bad.includes(o.id) ? " is-bad" : ""}` : "onb-opt"
          }
        >
          <input
            type="radio"
            name={name}
            value={o.id}
            checked={value === o.id}
            onChange={() => onChange(o.id)}
          />
          <span>{o.label}</span>
        </label>
      ))}
    </div>
  );
}

function Chip({
  on,
  onClick,
  children,
}: {
  on: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button type="button" className={on ? "onb-chip is-on" : "onb-chip"} aria-pressed={on} onClick={onClick}>
      {children}
    </button>
  );
}

function Notes({
  value,
  onChange,
}: {
  value: string | undefined;
  onChange: (v: string) => void;
}) {
  return (
    <label className="field onb-notes">
      <span className="field-l mono">Notes</span>
      <textarea
        className="field-i field-t"
        rows={2}
        placeholder="Anything I should know, or any issues you're running into?"
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

/** the steps, closed until asked for */
function HowTo({ children }: { children: React.ReactNode }) {
  return (
    <details className="onb-howto">
      <summary className="onb-howto-s">Don't know how? Click here.</summary>
      <div className="onb-howto-b">{children}</div>
    </details>
  );
}

/** keeps Tyler's number on one line wherever a step mentions it */
function Text({ s }: { s: string }) {
  const parts = s.split(TYLER.phone);
  return (
    <>
      {parts.map((p, i) => (
        <span key={i}>
          {p}
          {i < parts.length - 1 && <span className="onb-nowrap">{TYLER.phone}</span>}
        </span>
      ))}
    </>
  );
}

function Dot({ flag }: { flag: Flag }) {
  return <span className={`onb-dot is-${flag}`} aria-label={flag} />;
}
