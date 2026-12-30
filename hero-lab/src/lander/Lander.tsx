import { useEffect, useRef, useState } from "react";
import GridBackdrop from "../components/GridBackdrop";
import { ACCENTS, applyAccent } from "../accents";
import {
  BOOKING_URL,
  CONTACT,
  ENDINGS,
  INTRO,
  NONE,
  PAGE,
  QUESTIONS,
  SHARED,
  fitOf,
  fromParam,
  readAnswers,
  resultsOf,
  toParam,
  type Answers,
  type Question,
} from "./model";
import "../card/card.css";
import "./lander.css";

/**
 * jtylerray.com/lander: seven questions, then a page written from the answers.
 *
 * Every step is a history entry, so the phone's back button goes to the
 * previous question instead of leaving. Answers sit in sessionStorage, so a
 * refresh keeps them, and the finished page lives at ?a=<answers>, which is
 * also the link people share. That link never carries a name or an email.
 */

const STORE = "jtr-lander";
const CONTACT_STEP = QUESTIONS.length;

type Draft = Partial<Answers>;
/** `sentTo` is where the copy went, or "" when that email failed */
type Saved = { draft: Draft; id: string; name: string; email: string; done: string; sentTo: string };

/** randomUUID is missing in older in-app browsers, and this only has to be
 *  different from the next person's */
const newId = () =>
  crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;

const blank = (): Saved => ({ draft: {}, id: newId(), name: "", email: "", done: "", sentTo: "" });

function restore(): Saved {
  try {
    const s = JSON.parse(sessionStorage.getItem(STORE) ?? "") as Saved;
    if (s && typeof s.id === "string" && s.draft && typeof s.draft === "object") return { ...blank(), ...s };
  } catch {
    /* nothing saved, or storage is blocked: start clean */
  }
  return blank();
}

function keep(s: Saved) {
  try {
    sessionStorage.setItem(STORE, JSON.stringify(s));
  } catch {
    /* private mode: the quiz still works, it just will not survive a refresh */
  }
}

const answered = (d: Draft, q: Question) => {
  const v = d[q.key];
  return Array.isArray(v) ? v.length > 0 : Boolean(v);
};

/** a step someone may be on: never past the first question they skipped */
function allowed(step: number, d: Draft): number {
  const gap = QUESTIONS.findIndex((q) => !answered(d, q));
  return Math.min(step, gap === -1 ? CONTACT_STEP : gap);
}

/** where the click came from, kept from first load because the address changes */
const SOURCE = (new URLSearchParams(location.search).get("utm_source") ?? "").slice(0, 60);

/** `me` is on the link in the person's own email, so another device still
 *  shows their own results. The link they copy to pass on leaves it off. */
type View = { at: "intro" } | { at: "step"; n: number } | { at: "results"; param: string; me: boolean };

function viewNow(saved: Saved): View {
  const query = new URLSearchParams(location.search);
  const param = query.get("a") ?? "";
  if (param && fromParam(param)) return { at: "results", param, me: query.get("me") === "1" };
  const n = (history.state as { step?: number } | null)?.step;
  return typeof n === "number" ? { at: "step", n: allowed(n, saved.draft) } : { at: "intro" };
}

export default function Lander() {
  const [saved, setSaved] = useState<Saved>(restore);
  const [view, setView] = useState<View>(() => viewNow(saved));
  const heading = useRef<HTMLHeadingElement>(null);
  const latest = useRef(saved);
  const first = useRef(true);

  useEffect(() => {
    document.title = `${PAGE.title} | J. Tyler Ray`;
    document.documentElement.setAttribute("data-style", "blueprint");
    const forest = ACCENTS.find((a) => a.id === "green") ?? ACCENTS[0];
    applyAccent(forest.hex, forest.gradient, forest.text);
    const onPop = () => setView(viewNow(latest.current));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const screen = view.at === "step" ? `step-${view.n}` : view.at;

  /* a new screen starts at its top, and a screen reader hears its heading */
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    window.scrollTo(0, 0);
    heading.current?.focus({ preventScroll: true });
  }, [screen]);

  function update(next: Saved) {
    latest.current = next;
    keep(next);
    setSaved(next);
  }

  function go(n: number) {
    history.pushState({ step: n }, "", "/lander" + utm());
    setView({ at: "step", n });
  }

  function finish(answers: Answers, name: string, sentTo: string) {
    const param = toParam(answers);
    update({ ...latest.current, name, sentTo, done: param });
    history.pushState(null, "", `/lander?a=${param}`);
    setView({ at: "results", param, me: false });
  }

  function restart() {
    update(blank());
    history.pushState(null, "", "/lander");
    setView({ at: "intro" });
  }

  const wide = view.at === "results";

  return (
    <div className="card-page lander-root">
      <GridBackdrop cell={48} crosshairs={4} ticks={false} interactive={false} />
      <div className="corners" aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
      </div>
      <main className={wide ? "lander is-wide" : "lander"}>
        <div className="lander-screen" key={screen}>
          {view.at === "intro" && (
            <>
              <h1 className="lander-h1" ref={heading} tabIndex={-1}>
                {INTRO.title}
              </h1>
              <p className="lander-lede">{INTRO.line}</p>
              <button className="btn btn-fill" type="button" onClick={() => go(0)}>
                {INTRO.button}
              </button>
              <p className="lander-note">{INTRO.note}</p>
              <p className="lander-by">{INTRO.by}</p>
            </>
          )}

          {view.at === "step" && view.n < CONTACT_STEP && (
            <Ask
              q={QUESTIONS[view.n]}
              n={view.n}
              value={saved.draft[QUESTIONS[view.n].key]}
              heading={heading}
              onChange={(v) =>
                update({ ...latest.current, draft: { ...latest.current.draft, [QUESTIONS[view.n].key]: v } })
              }
              onNext={() => go(view.n + 1)}
            />
          )}

          {view.at === "step" && view.n === CONTACT_STEP && (
            <Contact
              saved={saved}
              heading={heading}
              onType={(name, email) => update({ ...latest.current, name, email })}
              onDone={finish}
            />
          )}

          {view.at === "results" && (
            <ResultsPage
              param={view.param}
              mine={saved.done === view.param || view.me}
              name={saved.done === view.param ? saved.name : ""}
              sentTo={saved.done === view.param ? saved.sentTo : null}
              heading={heading}
              onRestart={restart}
            />
          )}
        </div>

        <footer className="card-foot">
          <a className="card-site mono" href="https://jtylerray.com">
            jtylerray.com
          </a>
          <a className="card-site mono" href="/privacy">
            Privacy
          </a>
        </footer>
      </main>
    </div>
  );
}

const utm = () => (SOURCE ? `?utm_source=${encodeURIComponent(SOURCE)}` : "");

type HeadingRef = React.RefObject<HTMLHeadingElement | null>;

function Ask({
  q,
  n,
  value,
  heading,
  onChange,
  onNext,
}: {
  q: Question;
  n: number;
  value: string | string[] | undefined;
  heading: HeadingRef;
  onChange: (v: string | string[]) => void;
  onNext: () => void;
}) {
  const many = Boolean(q.max);
  const picked = Array.isArray(value) ? value : value ? [value] : [];
  const full = many && picked.length >= (q.max ?? 1) && !picked.includes(NONE);
  /* a double tap would otherwise answer the next question too */
  const moved = useRef(false);
  const opened = useRef(0);
  const timer = useRef(0);
  useEffect(() => {
    opened.current = performance.now();
    return () => clearTimeout(timer.current);
  }, []);
  /* the second half of a double tap lands here, on a question not read yet */
  const early = () => performance.now() - opened.current < 350;

  function next() {
    if (early() || moved.current) return;
    moved.current = true;
    onNext();
  }

  function back() {
    moved.current = true;
    clearTimeout(timer.current);
    history.back();
  }

  function tap(id: string) {
    if (early()) return;
    if (!many) {
      if (moved.current) return;
      moved.current = true;
      onChange(id);
      /* long enough to see the answer register */
      timer.current = window.setTimeout(onNext, 180);
      return;
    }
    if (picked.includes(id)) return onChange(picked.filter((x) => x !== id));
    if (id === NONE) return onChange([NONE]);
    onChange([...picked.filter((x) => x !== NONE), id]);
  }

  return (
    <>
      <Progress n={n + 1} />
      <h1 className="lander-q" ref={heading} tabIndex={-1} id="lander-q">
        {q.title}
      </h1>
      {q.hint && (
        <p className="lander-hint" aria-live="polite">
          {full ? "That's three. Tap one again to swap it." : q.hint}
        </p>
      )}
      <div className="lander-opts" role="group" aria-labelledby="lander-q">
        {q.options.map((o) => {
          const on = picked.includes(o.id);
          return (
            <button
              key={o.id}
              type="button"
              className={many ? "lander-opt is-many" : "lander-opt"}
              aria-pressed={on}
              disabled={full && !on && o.id !== NONE}
              onClick={() => tap(o.id)}
            >
              {many && <span className="lander-box" aria-hidden="true" />}
              {o.label}
            </button>
          );
        })}
      </div>
      <div className={many ? "lander-nav is-pinned" : "lander-nav"}>
        <button className="lander-back" type="button" onClick={back}>
          Back
        </button>
        {many && picked.length > 0 && !picked.includes(NONE) && (
          <span className="lander-count">
            {picked.length} of {q.max} picked
          </span>
        )}
        {(many || picked.length > 0) && (
          <button className="btn btn-fill" type="button" disabled={!picked.length} onClick={next}>
            Next
          </button>
        )}
      </div>
    </>
  );
}

function Progress({ n }: { n: number }) {
  const total = QUESTIONS.length;
  return (
    <div className="lander-progress">
      <span className="mono">
        {n > total ? "Last step" : `Question ${n} of ${total}`}
      </span>
      <div className="lander-bar" aria-hidden="true">
        <span style={{ width: `${(n / (total + 1)) * 100}%` }} />
      </div>
    </div>
  );
}

function Contact({
  saved,
  heading,
  onType,
  onDone,
}: {
  saved: Saved;
  heading: HeadingRef;
  onType: (name: string, email: string) => void;
  onDone: (a: Answers, name: string, sentTo: string) => void;
}) {
  const [state, setState] = useState<"idle" | "sending" | "error">("idle");
  const [error, setError] = useState("");
  /* only when sending is what broke: a mistyped email is theirs to fix */
  const [canSkip, setCanSkip] = useState(false);
  const { name, email } = saved;
  const trap = useRef<HTMLInputElement>(null);
  const answers = readAnswers(saved.draft);
  /* someone who pressed Back while it was sending should stay where they went */
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!answers || state === "sending") return;
    setState("sending");
    try {
      const res = await fetch("/api/lander", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: saved.id,
          answers,
          firstName: name,
          email,
          source: SOURCE,
          trap: trap.current?.value ?? "",
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; copied?: boolean };
      if (gone.current) return;
      if (!res.ok || !body.ok) {
        setCanSkip(res.status >= 500);
        throw new Error(body.error || "That didn't send. Try again.");
      }
      onDone(answers, name.trim(), body.copied ? email.trim() : "");
    } catch (err) {
      if (err instanceof TypeError) setCanSkip(true);
      setState("error");
      setError(err instanceof TypeError ? "That didn't send. Check your connection and try again." : (err as Error).message);
    }
  }

  return (
    <form className="lander-form" onSubmit={onSubmit}>
      <Progress n={QUESTIONS.length + 1} />
      <h1 className="lander-q" ref={heading} tabIndex={-1}>
        {CONTACT.title}
      </h1>
      <label className="field">
        <span className="lander-label">First name</span>
        <input
          className="field-i"
          name="firstName"
          type="text"
          required
          maxLength={60}
          autoComplete="given-name"
          value={name}
          onChange={(e) => onType(e.target.value, email)}
        />
      </label>
      <label className="field">
        <span className="lander-label">Email</span>
        <input
          className="field-i"
          name="email"
          type="email"
          required
          maxLength={200}
          autoComplete="email"
          value={email}
          onChange={(e) => onType(name, e.target.value)}
        />
      </label>
      <input
        className="field-hp"
        ref={trap}
        name="lander-trap"
        type="text"
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
      />
      {state === "error" && (
        <div className="form-err" role="alert">
          <p>{error}</p>
          {answers && canSkip && (
            <button type="button" className="lander-back" onClick={() => onDone(answers, name.trim(), "")}>
              Skip the email and show my results
            </button>
          )}
        </div>
      )}
      <div className="lander-nav">
        <button className="lander-back" type="button" onClick={() => history.back()}>
          Back
        </button>
        <button className="btn btn-fill" type="submit" disabled={state === "sending"}>
          {state === "sending" ? CONTACT.busy : CONTACT.button}
        </button>
      </div>
      <p className="lander-note">{CONTACT.note}</p>
    </form>
  );
}

function ResultsPage({
  param,
  mine,
  name,
  sentTo,
  heading,
  onRestart,
}: {
  param: string;
  mine: boolean;
  name: string;
  sentTo: string | null;
  heading: HeadingRef;
  onRestart: () => void;
}) {
  const answers = fromParam(param)!;
  const r = resultsOf(answers, !mine);
  const fit = fitOf(answers, !mine);
  const end = ENDINGS[fit];
  const title = mine && name ? `${name}, here's where I'd look first.` : "Here's where I'd look first.";

  return (
    <>
      <h1 className="lander-h1 is-results" ref={heading} tabIndex={-1}>
        {title}
      </h1>
      {sentTo !== null && (
        <p className="lander-note">
          {sentTo
            ? `I sent a copy to ${sentTo}.`
            : "The email copy didn't send. Copy the link at the bottom to keep this page."}
        </p>
      )}

      {!mine && <p className="lander-note">{SHARED}</p>}

      <section className="lander-told">
        <h2>{mine ? "What you told me" : "What this is based on"}</h2>
        <p>{r.told}</p>
        {r.visibility && <p className="lander-vis">{r.visibility}</p>}
      </section>

      {r.problems.map((p) => (
        <section className="lander-card" key={p.id}>
          <h2>{p.label}</h2>
          <h3>What's usually going on</h3>
          <p>{p.why}</p>
          <h3>Check this first</h3>
          <p className="lander-check">{p.check}</p>
        </section>
      ))}
      {r.noProblems && <p className="lander-lede">{r.noProblems}</p>}

      <section className="lander-proof">
        <h2>From my own work</h2>
        <p>{r.proof}</p>
      </section>

      <section className="lander-end">
        <h2>{end.title}</h2>
        <p>{end.line}</p>
        {fit === "book" ? (
          <>
            <a className="btn btn-fill" href={BOOKING_URL}>
              Book 30 minutes
            </a>
            <CopyLink param={param} quiet />
          </>
        ) : (
          <CopyLink param={param} />
        )}
      </section>

      <button className="lander-back" type="button" onClick={onRestart}>
        {mine ? "Start over" : "Answer the questions yourself"}
      </button>
    </>
  );
}

function CopyLink({ param, quiet }: { param: string; quiet?: boolean }) {
  const [copied, setCopied] = useState<"" | "yes" | "no">("");
  const link = `${location.origin}/lander?a=${param}`;

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied("yes");
    } catch {
      setCopied("no");
    }
  }

  return (
    <>
      <button className={quiet ? "btn btn-ghost" : "btn btn-fill"} type="button" onClick={copy}>
        {copied === "yes" ? "Link copied" : "Copy the link to this page"}
      </button>
      {/* some in-app browsers block the clipboard, so show it to copy by hand */}
      {copied === "no" && (
        <label className="field">
          <span className="lander-label">Your browser blocked the copy. Press and hold to copy it from here.</span>
          <input className="field-i" readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
        </label>
      )}
      <span className="lander-sr" role="status">
        {copied === "yes" ? "Link copied" : ""}
      </span>
    </>
  );
}
