// Star Wars character sprites (from the squadron mod) for an agent, so Metrics, Swarm and the
// sidebar show the same character. A copy of this file is in agent-flow/: keep them identical.
import { image } from "gpui-kit";
import { shared } from "herdr";

export const CAST = ["luke", "leia", "han", "chewie", "r2", "obiwan", "yoda"];
export const WORK_FRAMES = 4;
export const FRAME_MS = 180;
const NAMES = { luke: "Luke", leia: "Leia", han: "Han", chewie: "Chewbacca", r2: "R2-D2", obiwan: "Obi-Wan", yoda: "Yoda", vader: "Vader" };
export const heroName = (h) => NAMES[h] ?? h;

// A stable pick for any key (a sub-agent, a swarm member) the sidebar never cast.
function hashPick(key) {
  let n = 0;
  for (const ch of String(key)) n = (n * 31 + ch.codePointAt(0)) >>> 0;
  return CAST[n % CAST.length];
}

// The character the squadron sidebar cast for this terminal, else a stable pick.
export const heroFor = (address) => shared("squadron.cast")?.[address] ?? hashPick(address);

// Swarm roles get fixed characters; extra builders and unknown names get a stable pick.
const ROLES = { coordinator: "yoda", manager: "yoda", planner: "leia", builder: "han", tester: "r2" };
export const heroForMember = (name) => ROLES[name] ?? hashPick(`swarm:${name}`);

// Working: the 4-frame attack; blocked and done: their still pose; anything else: standing.
export function heroSprite(hero, state, size, tick = 0) {
  const pose = state === "working" ? `work-${tick % WORK_FRAMES}` : state === "blocked" || state === "done" ? state : "idle";
  return image(`mods/squadron/sprites/${hero}-${pose}.png`).w(size).h(size).flex_none();
}

// Every member of a swarm at once: fixed roles first, then the cast in turn, so
// neighbours rarely share a character.
export function heroesForMembers(names) {
  const out = {};
  let i = 0;
  for (const n of names) out[n] = ROLES[n] ?? CAST[i++ % CAST.length];
  return out;
}
