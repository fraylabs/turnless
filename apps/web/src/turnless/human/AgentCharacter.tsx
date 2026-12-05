import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { cn } from "../../lib/utils";
import type { AgentState } from "./model";
import "./AgentCharacter.css";

export type CharacterState =
  | "working"
  | "needs-you"
  | "stuck"
  | "done"
  | "ready"
  | "off"
  | "unknown";

/** A just-finished agent smiles for this long, then rests with open eyes. */
export const DONE_FOR_MS = 10 * 60 * 1000;

export const characterState = (
  state: AgentState | null | undefined,
  finishedAt?: string | null,
  now: number = Date.now(),
): CharacterState => {
  switch (state) {
    case "Working":
      return "working";
    case "Waiting on you":
      return "needs-you";
    case "Stuck":
      return "stuck";
    case "Off":
      return "off";
    case "Ready": {
      const at = finishedAt ? Date.parse(finishedAt) : Number.NaN;
      return Number.isFinite(at) && now - at >= 0 && now - at < DONE_FOR_MS ? "done" : "ready";
    }
    default:
      return "unknown";
  }
};

const LABEL: Record<CharacterState, string> = {
  working: "working",
  "needs-you": "needs you",
  stuck: "stuck",
  done: "just finished",
  ready: "ready",
  off: "off",
  unknown: "status unknown",
};

/**
 * Six colour families, each at least 20° of hue from the status colours (red 25,
 * amber 70, emerald 162, sky 237) and told apart by lightness where hues are close.
 * Body shape is the second channel, so teammates differ even in greyscale.
 */
export const FAMILIES = [
  { hue: 262, body: "oklch(0.66 0.15 262)", shade: "oklch(0.52 0.15 262)" },
  { hue: 305, body: "oklch(0.68 0.16 305)", shade: "oklch(0.54 0.16 305)" },
  { hue: 345, body: "oklch(0.70 0.15 345)", shade: "oklch(0.56 0.15 345)" },
  { hue: 128, body: "oklch(0.64 0.14 128)", shade: "oklch(0.50 0.13 128)" },
  { hue: 198, body: "oklch(0.70 0.11 198)", shade: "oklch(0.55 0.11 198)" },
  { hue: 105, body: "oklch(0.80 0.15 105)", shade: "oklch(0.64 0.14 105)" },
] as const;
export const STATUS_HUES = [25, 70, 162, 237] as const;
export const SHAPES = 3;

export interface CharacterLook {
  readonly family: number;
  readonly shape: number;
}

function spread(seed: string): number {
  let value = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    value ^= seed.charCodeAt(index);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
}

/**
 * The same choice the server makes at hire: the least-used family, then the
 * least-used shape in it, ties broken by the agent's ID. Used for agents hired
 * before looks were stored, avoiding the looks that were.
 */
export function chooseLook(used: ReadonlyArray<CharacterLook>, seed: string): CharacterLook {
  const offset = spread(seed);
  const rotate = (count: number) =>
    Array.from({ length: count }, (_, i) => (i + offset) % count);
  const familyCount = (family: number) => used.filter((look) => look.family === family).length;
  const family = rotate(FAMILIES.length).reduce((best, next) =>
    familyCount(next) < familyCount(best) ? next : best,
  );
  const sameFamily = (shape: number) =>
    used.filter((look) => look.family === family && look.shape === shape).length;
  const shapeCount = (shape: number) => used.filter((look) => look.shape === shape).length;
  const shape = rotate(SHAPES).reduce((best, next) =>
    sameFamily(next) < sameFamily(best) ||
    (sameFamily(next) === sameFamily(best) && shapeCount(next) < shapeCount(best))
      ? next
      : best,
  );
  return { family, shape };
}

/** Looks for a whole team: stored ones kept, the rest chosen around them in ID order. */
export function teamLooks(
  agents: ReadonlyArray<{ readonly id: string; readonly look?: CharacterLook | undefined }>,
): ReadonlyMap<string, CharacterLook> {
  const looks = new Map<string, CharacterLook>();
  for (const agent of agents)
    if (agent.look && agent.look.family < FAMILIES.length && agent.look.shape < SHAPES)
      looks.set(agent.id, agent.look);
  for (const agent of agents.toSorted((a, b) => a.id.localeCompare(b.id)))
    if (!looks.has(agent.id)) looks.set(agent.id, chooseLook([...looks.values()], agent.id));
  return looks;
}

// Pause loops while the window is hidden or in the background; one-off moments still play.
let watchingFocus = false;
function watchFocus() {
  if (watchingFocus || typeof window === "undefined") return;
  watchingFocus = true;
  const update = () =>
    document.documentElement.toggleAttribute(
      "data-turnless-inactive",
      document.hidden || !document.hasFocus(),
    );
  window.addEventListener("focus", update);
  window.addEventListener("blur", update);
  document.addEventListener("visibilitychange", update);
  update();
}

// Body silhouettes in a 24×24 box, each with its own accessory.
const BODY = [
  // Round, with ears.
  {
    body: <circle cx="12" cy="13.6" r="8.4" />,
    accessory: (
      <>
        <circle cx="6.4" cy="7.2" r="2.6" />
        <circle cx="17.6" cy="7.2" r="2.6" />
      </>
    ),
    eyeY: 13.4,
  },
  // Tall egg, with an antenna.
  {
    body: <rect x="5.2" y="5.4" width="13.6" height="17" rx="6.8" />,
    accessory: (
      <>
        <rect x="11.35" y="1.9" width="1.3" height="4" rx="0.65" />
        <circle cx="12" cy="2.2" r="1.6" />
      </>
    ),
    eyeY: 12.6,
  },
  // Wide and low, with a leaf tuft.
  {
    body: <rect x="2.6" y="8.4" width="18.8" height="13.4" rx="6.4" />,
    accessory: <path d="M11.2 8.8C10.6 6.2 12.6 4.2 15.2 4 15.2 6.6 13.8 8.6 11.2 8.8Z" />,
    eyeY: 14.8,
  },
] as const;

/**
 * A small character for an agent. `live` shows its state (only the sidebar row and
 * the Memory › Agents header use it); `portrait` is a still likeness for bylines.
 * Detail follows size: body and eyes at 16px and below, the accessory and badge
 * from 20px, the orbiting spark from 40px.
 */
export function AgentCharacter({
  look,
  state,
  size,
  mode = "live",
  name,
  className,
}: {
  readonly look: CharacterLook;
  readonly state: CharacterState;
  /** Rendered size in CSS px; picks how much detail is drawn. */
  readonly size: number;
  readonly mode?: "live" | "portrait";
  /** Accessible name; omit where visible text already names the agent. */
  readonly name?: string;
  readonly className?: string;
}) {
  const live = mode === "live";
  const shown: CharacterState = live ? state : state === "off" ? "off" : "ready";
  const [celebrate, setCelebrate] = useState(false);
  const [previous, setPrevious] = useState(shown);
  if (previous !== shown) {
    setPrevious(shown);
    setCelebrate(live && previous === "working" && (shown === "done" || shown === "ready"));
  }
  useEffect(() => {
    if (!celebrate) return;
    const timer = setTimeout(() => setCelebrate(false), 1700);
    return () => clearTimeout(timer);
  }, [celebrate]);
  useEffect(() => {
    if (live) watchFocus();
  }, [live]);

  const family = FAMILIES[look.family % FAMILIES.length]!;
  const silhouette = BODY[look.shape % BODY.length]!;
  const dim = shown === "off" || shown === "unknown";
  const tier = size <= 16 ? "small" : size < 40 ? "medium" : "large";
  const style = {
    "--tl-char-phase": `${-((spread(`${look.family}/${look.shape}`) % 997) / 997) * 4}s`,
    width: size,
    height: size,
  } as CSSProperties;
  const label = name ? `${name}, ${LABEL[shown]}` : undefined;
  const tilt = shown === "stuck" ? "rotate(-8 12 14)" : undefined;

  return (
    <svg
      viewBox="0 0 24 24"
      className={cn("tl-char shrink-0", dim && (shown === "off" ? "opacity-45" : "opacity-60"), className)}
      data-state={shown}
      data-mode={mode}
      data-tier={tier}
      data-celebrate={celebrate || undefined}
      style={style}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <g className="tl-char-body">
        <g transform={tilt}>
          {tier !== "small" ? (
            <g fill={dim ? "var(--color-muted-foreground)" : family.shade}>
              {silhouette.accessory}
            </g>
          ) : null}
          <g
            fill={dim ? "var(--color-muted-foreground)" : family.body}
            stroke="oklch(0.2 0.02 260 / 0.18)"
            strokeWidth="0.6"
          >
            {silhouette.body}
          </g>
          <Face state={shown} y={silhouette.eyeY} />
        </g>
        {live && shown === "needs-you" && tier !== "small" ? (
          <g className="tl-char-hand" fill={family.shade}>
            <rect x="1.4" y="3.6" width="3.4" height="6.6" rx="1.7" />
          </g>
        ) : null}
      </g>
      {live && shown === "working" && tier === "large" ? (
        <g className="tl-char-orbit">
          <circle cx="12" cy="1.6" r="1.3" className="fill-sky-500 dark:fill-sky-400" />
        </g>
      ) : null}
      {live && tier !== "small" ? <Badge state={shown} /> : null}
      {live ? (
        <g className="tl-char-sparkle">
          <path
            d="M20 1.2l.9 2.3 2.3.9-2.3.9-.9 2.3-.9-2.3-2.3-.9 2.3-.9z"
            className="fill-emerald-500 dark:fill-emerald-400"
          />
        </g>
      ) : null}
    </svg>
  );
}

/** Bottom-right, presence-dot style, ringed in the surface colour so it reads on any body. */
function Badge({ state }: { readonly state: CharacterState }) {
  let mark: ReactNode = null;
  if (state === "needs-you")
    mark = (
      <g className="tl-char-badge">
        <circle cx="19" cy="19" r="4.6" className="fill-amber-500 dark:fill-amber-400 tl-char-ring" />
        <path
          d="M17.6 17.8a1.5 1.5 0 1 1 2.1 1.4c-.5.2-.7.5-.7.9v.3"
          fill="none"
          stroke="white"
          strokeWidth="1.2"
          strokeLinecap="round"
        />
        <circle cx="19" cy="21.6" r="0.7" fill="white" />
      </g>
    );
  else if (state === "stuck")
    mark = (
      <g className="tl-char-badge">
        <path
          d="M19 13.6c.5 0 .9.3 1.2.7l3.6 6.4c.5.9-.1 2-1.2 2h-7.2c-1 0-1.7-1.1-1.2-2l3.6-6.4c.3-.4.7-.7 1.2-.7z"
          className="fill-red-500 dark:fill-red-400 tl-char-ring"
        />
        <path d="M19 16.4v2.6" stroke="white" strokeWidth="1.3" strokeLinecap="round" />
        <circle cx="19" cy="20.9" r="0.7" fill="white" />
      </g>
    );
  return mark;
}

function Face({ state, y }: { readonly state: CharacterState; readonly y: number }) {
  const ink = "oklch(0.24 0.03 260)";
  const line = { stroke: ink, strokeWidth: 1.3, strokeLinecap: "round" as const, fill: "none" };
  const mouthY = y + 3.6;
  if (state === "off")
    return <path {...line} d={`M7.8 ${y + 0.4}h3M13.2 ${y + 0.4}h3`} />;
  if (state === "done")
    return (
      <g {...line}>
        <path d={`M7.9 ${y + 0.6}q1.4-1.6 2.8 0M13.3 ${y + 0.6}q1.4-1.6 2.8 0`} />
        <path d={`M10.4 ${mouthY - 0.4}q1.6 1.3 3.2 0`} />
      </g>
    );
  if (state === "stuck")
    return (
      <g {...line}>
        <path d={`M8 ${y - 1}l2.4 2.4M10.4 ${y - 1}l-2.4 2.4M13.6 ${y - 1}l2.4 2.4M16 ${y - 1}l-2.4 2.4`} />
        <path d={`M10.2 ${mouthY}q.9-.8 1.8 0t1.8 0`} />
      </g>
    );
  const tall = state === "needs-you" ? 1.9 : 1.55;
  return (
    <>
      <g className="tl-char-eyes" fill={ink}>
        <ellipse className="tl-char-eye" cx="9.3" cy={y} rx="1.3" ry={tall} />
        <ellipse className="tl-char-eye" cx="14.7" cy={y} rx="1.3" ry={tall} />
      </g>
      {state === "needs-you" ? (
        <ellipse cx="12" cy={mouthY} rx="0.95" ry="0.85" fill={ink} />
      ) : state === "working" ? (
        <path {...line} d={`M10.8 ${mouthY}h2.4`} />
      ) : (
        <path {...line} d={`M10.7 ${mouthY - 0.3}q1.3.7 2.6 0`} />
      )}
    </>
  );
}

/** Turnless's own mascot for empty states: brand-coloured, never one of the team. */
export function Mascot({ size, className }: { readonly size: number; readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={cn("shrink-0", className)}
      style={{ width: size, height: size }}
      aria-hidden
    >
      <path
        d="M12 1.6l1.3 2.8 3-.5-1.3 2.7"
        fill="none"
        className="stroke-primary"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="3.4" y="6.6" width="17.2" height="15.4" rx="7.2" className="fill-primary" />
      <g fill="none" stroke="var(--color-primary-foreground)" strokeWidth="1.3" strokeLinecap="round">
        <path d="M7.9 14q1.4-1.6 2.8 0M13.3 14q1.4-1.6 2.8 0" />
        <path d="M10.4 17.2q1.6 1.3 3.2 0" />
      </g>
    </svg>
  );
}
