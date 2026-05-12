"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import * as Sentry from "@sentry/nextjs";
import { motion, AnimatePresence } from "framer-motion";
import { Lightbulb, Sparkles, Check, X, Loader2, MessageSquareText, Gavel } from "lucide-react";

const COACH_TOGGLE_KEY = "pitch-pit:coach-enhance-enabled";

// How long after the last keystroke before we ping the coach for
// follow-up questions. 5s is long enough that we don't fire mid-sentence,
// short enough that the user hasn't moved on.
const FOLLOWUPS_DEBOUNCE_MS = 5000;

// Don't ping the coach until the pitch has enough substance to react to.
// Below 80 chars there's nothing meaningful to follow up on.
const MIN_LEN_FOR_COACH = 80;

// Quality checklist hides until the user has typed at least this many
// chars. Below this we render the calm empty-state header only.
const MIN_LEN_FOR_CHECKS = 10;

// Judges preview kicks in once the pitch has enough substance to give a
// real-feeling reaction. Below ~200 chars the model has nothing to chew on.
const MIN_LEN_FOR_JUDGES_PREVIEW = 200;
const JUDGES_PREVIEW_DEBOUNCE_MS = 5000;

// ─── heuristic quality checks ────────────────────────────────────────
// Cheap regex-based signals that update as the user types. They're not
// authoritative — the AI judges have the final word — but they give
// the user immediate, actionable feedback while drafting.

type CheckResult = { label: string; passed: boolean; hint: string };

// Forbidden words pulled from the judge system prompts (Gstack, Vee,
// Robbins). All three explicitly downgrade pitches that lean on these,
// so flagging them during typing saves the user from a low score.
const BUZZWORDS = [
  "synergy",
  "leverage",
  "streamline",
  "innovative",
  "disrupt",
  "revolutionize",
  "paradigm",
  "ecosystem",
  "holistic",
  "seamless",
  "robust",
  "scalable",
  "frictionless",
  "cutting-edge",
  "next-gen",
  "growth-hack",
  "viral coefficient",
  "manifest",
  "vibration",
  "abundance",
];
const BUZZWORD_RE = new RegExp(
  `\\b(${BUZZWORDS.map((w) => w.replace(/-/g, "[- ]?")).join("|")})\\b`,
  "i",
);

function detectBuzzwords(text: string): string[] {
  const found = new Set<string>();
  const re = new RegExp(BUZZWORD_RE, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    found.add(m[0].toLowerCase());
  }
  return Array.from(found);
}

function runChecks(text: string): CheckResult[] {
  const t = text.toLowerCase();
  const len = text.trim().length;
  const detectedBuzzwords = detectBuzzwords(text);
  return [
    {
      label: "Names a specific user",
      hint: "Who has the pain? Be concrete.",
      passed:
        /\b(for|target|customers?|users?|founders?|teams?|developers?|designers?|operators?|sellers?|managers?|creators?|engineers?|students?|parents?|patients?|drivers?|owners?|workers?)\b/.test(
          t,
        ),
    },
    {
      label: "Includes a number / metric",
      hint: "Concrete numbers beat vague claims.",
      passed: /\d/.test(text),
    },
    {
      label: "Has a why-now signal",
      hint: "What changed recently that makes this possible?",
      passed:
        /\b(now|today|2025|2026|recent(?:ly)?|after|since|just|current(?:ly)?|new)\b/.test(
          t,
        ),
    },
    {
      label: "Mentions distribution",
      hint: "How do the first 100 users hear about this?",
      passed:
        /\b(distribution|reach|channel|tiktok|linkedin|reddit|youtube|twitter|x\.com|content|community|seo|launch|newsletter|paid|organic|virality|word of mouth|wom|partner)\b/.test(
          t,
        ),
    },
    {
      label: "Length is in range (60–3500)",
      hint: "Tight enough to read, deep enough to judge.",
      passed: len >= 60 && len <= 3500,
    },
    {
      // The three judges all downgrade pitches that lean on buzzwords.
      // Catching them during typing saves a real point off the score.
      label: detectedBuzzwords.length
        ? `Buzzwords spotted — drop ${detectedBuzzwords.slice(0, 3).join(", ")}${
            detectedBuzzwords.length > 3 ? "…" : ""
          }`
        : "Avoids judge-flagged buzzwords",
      hint: "Concrete verbs beat 'synergy', 'leverage', 'disrupt'.",
      passed: detectedBuzzwords.length === 0,
    },
  ];
}

export function PitchCoach({
  text,
  setText,
  onPolishStart,
  onPolishEnd,
}: {
  text: string;
  setText: (t: string) => void;
  /** Called when the polish flow opens / closes. Lets the parent
   *  hide the submit button while the diff overlay is up. */
  onPolishStart?: () => void;
  onPolishEnd?: () => void;
}) {
  const router = useRouter();
  // Default ON when no key has been written yet — the Polish flow is the
  // single biggest lever we have for raising pitch quality, and hiding it
  // behind an OFF default was eating most of its activations. Prior
  // explicit choices ("0" or "1") are still respected. Initial paint
  // matches server (false) and we hydrate on mount; no flicker because
  // the polish button itself is gated behind `len >= 60`, which is also
  // false at SSR.
  const [enhanceEnabled, setEnhanceEnabled] = useState(true);
  const [followups, setFollowups] = useState<string[]>([]);
  const [followupsLoading, setFollowupsLoading] = useState(false);
  const [enhanceLoading, setEnhanceLoading] = useState(false);
  const [enhanced, setEnhanced] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [judgesPreview, setJudgesPreview] = useState<{
    gstack: string;
    vee: string;
    robbins: string;
  } | null>(null);
  const [judgesPreviewLoading, setJudgesPreviewLoading] = useState(false);
  const lastFetchedForRef = useRef<string>("");
  const lastJudgesPreviewForRef = useRef<string>("");
  // Cache the last (input → polished output) pair so re-clicking Polish
  // on the same trimmed text re-shows the previous diff instead of
  // firing a duplicate request. The user can still re-polish by
  // editing their pitch first.
  const lastPolishedRef = useRef<{ input: string; output: string } | null>(
    null,
  );
  const trimmed = text.trim();
  const len = trimmed.length;
  // Coach is now mounted from char 0. The component owns its own
  // empty-state vs. populated-state styling so the homepage layout
  // stays calm at rest.
  const showChecks = len >= MIN_LEN_FOR_CHECKS;
  const checks = runChecks(text);

  // Restore toggle state from localStorage. Missing key → keep the new
  // default (ON). Explicit "0" honors a prior opt-out; "1" honors the
  // existing opt-in path used by current users.
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(COACH_TOGGLE_KEY);
      if (saved === "0") setEnhanceEnabled(false);
      else if (saved === "1") setEnhanceEnabled(true);
      // saved === null → leave default (true)
    } catch {
      /* private mode etc. — toggle stays default-on */
    }
  }, []);

  function persistToggle(next: boolean) {
    setEnhanceEnabled(next);
    try {
      window.localStorage.setItem(COACH_TOGGLE_KEY, next ? "1" : "0");
    } catch {
      /* ignore */
    }
  }

  // Debounced follow-up fetch. Only ping the coach after the user
  // pauses typing AND the pitch is substantial AND we haven't already
  // fetched for this exact text.
  useEffect(() => {
    if (len < MIN_LEN_FOR_COACH) {
      setFollowups([]);
      return;
    }
    if (lastFetchedForRef.current === trimmed) return;
    const id = window.setTimeout(() => {
      lastFetchedForRef.current = trimmed;
      setFollowupsLoading(true);
      fetch("/api/pitch-coach", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pitch: trimmed, action: "followups" }),
      })
        .then(async (res) => {
          if (!res.ok) {
            // Auth / server error — fail quietly; followups are
            // a nice-to-have, not the main path.
            return { questions: [] };
          }
          return (await res.json()) as { questions?: string[] };
        })
        .then((data) => {
          setFollowups(data.questions ?? []);
        })
        .catch((e) => {
          // Followups are nice-to-have, so we leave the panel empty
          // instead of breaking the input. But if the endpoint is
          // actually down (vs. a one-off blip), Sentry should see
          // the failure pattern.
          Sentry.captureException(e, {
            tags: { surface: "pitch-coach", phase: "followups" },
          });
        })
        .finally(() => setFollowupsLoading(false));
    }, FOLLOWUPS_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [trimmed, len]);

  // Debounced judges-preview fetch. Mirrors the followups cadence so we
  // don't fire twice for the same keystroke, and uses its own ref-guard
  // so we don't re-fetch on the same exact text. Below 200 chars the
  // panel stays hidden — the model needs real substance to give a
  // judge-shaped reaction.
  useEffect(() => {
    if (len < MIN_LEN_FOR_JUDGES_PREVIEW) {
      setJudgesPreview(null);
      return;
    }
    if (lastJudgesPreviewForRef.current === trimmed) return;
    const id = window.setTimeout(() => {
      lastJudgesPreviewForRef.current = trimmed;
      setJudgesPreviewLoading(true);
      fetch("/api/pitch-coach", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pitch: trimmed, action: "judges-preview" }),
      })
        .then(async (res) => {
          if (!res.ok) return { samples: null };
          return (await res.json()) as {
            samples?: { gstack: string; vee: string; robbins: string } | null;
          };
        })
        .then((data) => {
          setJudgesPreview(data.samples ?? null);
        })
        .catch((e) => {
          Sentry.captureException(e, {
            tags: { surface: "pitch-coach", phase: "judges-preview" },
          });
        })
        .finally(() => setJudgesPreviewLoading(false));
    }, JUDGES_PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [trimmed, len]);

  async function polish() {
    if (len < 60) return;
    setError(null);

    // Same-prompt graceful rejection. If the user already polished this
    // exact trimmed text — or is now viewing the polished version that
    // was the previous output — re-show the cached diff instead of
    // firing another request. Re-polishing identical text would burn
    // a round trip on output the model will likely repeat verbatim.
    const cached = lastPolishedRef.current;
    if (
      cached &&
      (trimmed === cached.input || trimmed === cached.output)
    ) {
      setEnhanced(cached.output);
      onPolishStart?.();
      return;
    }

    setEnhanceLoading(true);
    onPolishStart?.();
    try {
      const res = await fetch("/api/pitch-coach", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pitch: trimmed, action: "enhance" }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as {
          error?: string;
          redirect_to?: string;
        };
        if (res.status === 401 && err.redirect_to) {
          router.push(err.redirect_to);
          return;
        }
        throw new Error(err.error ?? "Polish failed.");
      }
      const data = (await res.json()) as { enhanced?: string };
      if (!data.enhanced) throw new Error("Coach returned an empty result.");
      lastPolishedRef.current = { input: trimmed, output: data.enhanced };
      setEnhanced(data.enhanced);
    } catch (e) {
      Sentry.captureException(e, {
        tags: { surface: "pitch-coach", phase: "enhance" },
      });
      setError(e instanceof Error ? e.message : "Polish failed.");
      onPolishEnd?.();
    } finally {
      setEnhanceLoading(false);
    }
  }

  function acceptEnhanced() {
    if (!enhanced) return;
    setText(enhanced);
    setEnhanced(null);
    onPolishEnd?.();
  }

  function rejectEnhanced() {
    setEnhanced(null);
    onPolishEnd?.();
  }

  return (
    // Coach is now mounted from char 0. The outer bubble stays stable
    // (no entrance animation, no AnimatePresence) so adding content as
    // the user types doesn't bounce/jiggle the input below. Internal
    // panels still animate independently when they appear.
    <div
      // Margin owned by the parent — this component is currently
      // mounted above the input pill on the homepage, so spacing
      // belongs on the wrapper rather than on the bubble itself.
      className="flex flex-col gap-3 rounded-2xl border border-white/10 bg-white/[0.03] p-4 backdrop-blur-md"
    >
      {/* Header row: title + AI-enhance toggle */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Lightbulb
            className="h-3.5 w-3.5 text-[var(--scene-gold)]"
            aria-hidden
          />
          <h3 className="scene-mono text-[0.65rem] uppercase tracking-[0.32em] text-white/85">
            Pitch coach
          </h3>
        </div>
        <label className="inline-flex cursor-pointer items-center gap-2">
          <span className="scene-mono text-[0.55rem] uppercase tracking-[0.3em] text-white/55">
            AI polish
          </span>
          <Toggle on={enhanceEnabled} onChange={persistToggle} />
        </label>
      </div>

      {!showChecks ? (
        // Empty / barely-typed state. One faint line — no checklist,
        // no progress dots, no border-top dividers. Stays calm so the
        // at-rest layout doesn't read as homework before the user
        // starts. The wrapper bubble itself doesn't animate so the
        // transition into the populated state has no bounce.
        <p className="scene-mono text-[0.6rem] uppercase tracking-[0.28em] text-white/45">
          Start typing — I&rsquo;ll grade as you go.
        </p>
      ) : (
        <>
          {/* Quality progress + remaining criteria.
              UX choice: show only what's MISSING, not what's done.
              Passed checks fade out instead of staying visible —
              converts the checklist from "homework" into momentum.
              When all 5 pass, the list collapses into a single
              celebratory line. The progress dots give a sense of
              how close they are without re-reading completed items. */}
          <ProgressDots passed={checks.filter((c) => c.passed).length} total={checks.length} />
          {checks.every((c) => c.passed) ? (
            <p className="flex items-center gap-2 text-[0.78rem] text-white/90">
              <span
                aria-hidden
                className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[var(--scene-gold)]/25 text-[var(--scene-gold)]"
              >
                <Check className="h-2.5 w-2.5" />
              </span>
              <span>
                <span className="text-[var(--scene-gold-bright)]">Sharp.</span>
                {" "}
                Send it.
              </span>
            </p>
          ) : (
            <ul className="grid gap-2">
              <AnimatePresence mode="popLayout" initial={false}>
                {checks
                  .filter((c) => !c.passed)
                  .map((c) => (
                    <motion.li
                      key={c.label}
                      layout
                      initial={{ opacity: 0, x: -6 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: 6, height: 0 }}
                      transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
                      className="flex items-start gap-2 text-[0.78rem] leading-snug"
                    >
                      <span
                        aria-hidden
                        className="mt-1.5 inline-block h-1 w-1 flex-shrink-0 rounded-full bg-white/35"
                      />
                      <div className="min-w-0">
                        <span className="block text-white/85">{c.label}</span>
                        <span className="scene-mono mt-0.5 block text-[0.55rem] uppercase tracking-[0.16em] text-white/45">
                          {c.hint}
                        </span>
                      </div>
                    </motion.li>
                  ))}
              </AnimatePresence>
            </ul>
          )}

          {/* AI follow-ups */}
          {(followupsLoading || followups.length > 0) && (
            <div className="border-t border-white/[0.06] pt-3">
              <p className="scene-mono mb-2 flex items-center gap-2 text-[0.55rem] uppercase tracking-[0.3em] text-white/55">
                <MessageSquareText className="h-3 w-3" aria-hidden />
                {followupsLoading
                  ? "Coach is thinking…"
                  : "The judges might ask"}
              </p>
              {!followupsLoading && (
                <ul className="space-y-1.5">
                  {followups.map((q, i) => (
                    <li
                      key={i}
                      className="flex items-start gap-2 text-[0.78rem] leading-snug text-white/85"
                    >
                      <span
                        aria-hidden
                        className="mt-1 inline-block h-1 w-1 flex-shrink-0 rounded-full bg-[var(--scene-gold)]/60"
                      />
                      <span>{q}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* AI enhance — Polish button (only when toggle on AND length OK) */}
          {enhanceEnabled && len >= 60 && !enhanced && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] pt-3">
              <p className="scene-mono text-[0.55rem] uppercase tracking-[0.3em] text-white/55">
                AI rewrites your draft. You decide what to keep.
              </p>
              <button
                type="button"
                onClick={polish}
                disabled={enhanceLoading}
                className="scene-mono inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--scene-gold)]/15 px-4 text-[0.6rem] font-medium uppercase tracking-[0.32em] text-[var(--scene-gold)] transition-all hover:bg-[var(--scene-gold)]/25 active:scale-[0.98] disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--scene-gold)]/60 focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--scene-bg)]"
              >
                {enhanceLoading ? (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                ) : (
                  <Sparkles className="h-3 w-3" aria-hidden />
                )}
                {enhanceLoading ? "Polishing…" : "Polish my pitch"}
              </button>
            </div>
          )}

          {error && (
            <p
              role="alert"
              className="scene-mono text-[0.6rem] uppercase tracking-[0.16em] text-red-300/85"
            >
              {error}
            </p>
          )}

          {/* Judges preview — small panel showing one sample line in
              the voice of one of the three judges. Rotates through
              gstack/vee/robbins by pitch length so it feels persistent
              across keystrokes. NOT a full verdict, just a taste. */}
          {len >= MIN_LEN_FOR_JUDGES_PREVIEW &&
            (judgesPreviewLoading || judgesPreview) && (
              <JudgesPreviewPanel
                samples={judgesPreview}
                loading={judgesPreviewLoading}
                pitchLen={len}
              />
            )}

          {/* Diff panel — appears when enhance returned a result */}
          <AnimatePresence>
            {enhanced && (
              <motion.div
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 8 }}
                transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
                className="space-y-3 rounded-xl border border-[var(--scene-gold)]/30 bg-[var(--scene-gold)]/[0.04] p-4"
              >
                <p className="scene-mono text-[0.55rem] uppercase tracking-[0.3em] text-[var(--scene-gold)]">
                  ↘ Polished version
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex min-w-0 flex-col">
                    <p className="scene-mono mb-1.5 text-[0.55rem] uppercase tracking-[0.3em] text-white/45">
                      Yours
                    </p>
                    {/* Independently scrollable so a long pitch doesn't
                        truncate or push the diff card out of view. Capped
                        height keeps the side-by-side comparison usable. */}
                    <div className="max-h-64 overflow-y-auto pr-2">
                      <p className="whitespace-pre-wrap text-[0.78rem] leading-relaxed text-white/65">
                        {trimmed}
                      </p>
                    </div>
                  </div>
                  <div className="flex min-w-0 flex-col">
                    <p className="scene-mono mb-1.5 text-[0.55rem] uppercase tracking-[0.3em] text-[var(--scene-gold-bright)]">
                      Polished
                    </p>
                    <div className="max-h-64 overflow-y-auto pr-2">
                      <p className="whitespace-pre-wrap text-[0.78rem] leading-relaxed text-white/95">
                        {enhanced}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 border-t border-[var(--scene-gold)]/20 pt-3">
                  <button
                    type="button"
                    onClick={acceptEnhanced}
                    className="scene-mono inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--scene-gold)] px-4 text-[0.6rem] font-medium uppercase tracking-[0.32em] text-black transition-all hover:bg-[var(--scene-gold)]/90 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--scene-gold)]/60 focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--scene-bg)]"
                  >
                    <Check className="h-3 w-3" aria-hidden />
                    Use polished
                  </button>
                  <button
                    type="button"
                    onClick={rejectEnhanced}
                    className="scene-mono inline-flex h-9 items-center gap-1.5 rounded-full border border-white/15 px-4 text-[0.6rem] font-medium uppercase tracking-[0.32em] text-white/85 transition-all hover:border-white/30 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--scene-gold)]/60 focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--scene-bg)]"
                  >
                    <X className="h-3 w-3" aria-hidden />
                    Keep mine
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </>
      )}
    </div>
  );
}

// One-line preview in a single judge's voice, rotated by pitch length so
// it stays persistent across keystrokes (you don't see all three flicker
// past). Pulls from a {gstack, vee, robbins} samples object the API
// returns; if samples is null (still loading), shows a hint line.
const JUDGE_LABELS: Record<"gstack" | "vee" | "robbins", string> = {
  gstack: "Garry Tan",
  vee: "Gary Vee",
  robbins: "Tony Robbins",
};
function JudgesPreviewPanel({
  samples,
  loading,
  pitchLen,
}: {
  samples: { gstack: string; vee: string; robbins: string } | null;
  loading: boolean;
  pitchLen: number;
}) {
  const order: ("gstack" | "vee" | "robbins")[] = ["gstack", "vee", "robbins"];
  // Bucket pitch length into a 5-char window so a single keystroke
  // doesn't rotate the visible judge — feels persistent while still
  // shifting as the pitch grows.
  const idx = Math.floor(pitchLen / 50) % order.length;
  const judge = order[idx];
  const sample = samples?.[judge];
  return (
    <div className="border-t border-white/[0.06] pt-3">
      <p className="scene-mono mb-2 flex items-center gap-2 text-[0.55rem] uppercase tracking-[0.3em] text-white/55">
        <Gavel className="h-3 w-3" aria-hidden />
        How a judge might respond
      </p>
      {loading && !sample ? (
        <p className="scene-mono text-[0.6rem] uppercase tracking-[0.18em] text-white/45">
          Coach is sampling the judges…
        </p>
      ) : sample ? (
        <div className="flex items-start gap-2">
          <span
            aria-hidden
            className="mt-1 inline-block h-1 w-1 flex-shrink-0 rounded-full bg-[var(--scene-gold)]/60"
          />
          <div className="min-w-0">
            <p className="text-[0.78rem] leading-snug text-white/85">
              &ldquo;{sample}&rdquo;
            </p>
            <p className="scene-mono mt-1 text-[0.55rem] uppercase tracking-[0.28em] text-white/45">
              — {JUDGE_LABELS[judge]}
            </p>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Toggle({
  on,
  onChange,
}: {
  on: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={`relative inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--scene-gold)]/60 focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--scene-bg)] ${
        on ? "bg-[var(--scene-gold)]" : "bg-white/15"
      }`}
    >
      <motion.span
        layout
        transition={{ type: "spring", damping: 22, stiffness: 220 }}
        className={`inline-block h-3.5 w-3.5 rounded-full ${on ? "ml-[1.125rem] bg-black" : "ml-[0.1875rem] bg-white/85"}`}
      />
    </button>
  );
}

function ProgressDots({ passed, total }: { passed: number; total: number }) {
  return (
    <div className="flex items-center gap-2">
      <div
        className="flex items-center gap-1"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={passed}
        aria-label={`Pitch quality: ${passed} of ${total} criteria met`}
      >
        {Array.from({ length: total }, (_, i) => (
          <motion.span
            key={i}
            aria-hidden
            initial={false}
            animate={{
              backgroundColor:
                i < passed
                  ? "rgba(255, 184, 0, 0.95)"
                  : "rgba(255, 255, 255, 0.12)",
              scale: i < passed ? 1 : 0.8,
            }}
            transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
            className="block h-1.5 w-1.5 rounded-full"
          />
        ))}
      </div>
      <span className="scene-mono text-[0.55rem] uppercase tracking-[0.16em] text-white/55 tabular-nums">
        {passed}/{total} sharp
      </span>
    </div>
  );
}
