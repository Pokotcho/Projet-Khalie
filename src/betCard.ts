// Carte animée du pari en cours : apparition, décompte, mises en direct, fin des votes,
// vainqueurs, puis sortie. Tout le reste de l'application ne connaît que ces fonctions.

export interface BetCardOption {
  idx: number;
  letter: string;
  label: string;
  total: number;
  voters: number;
  percent: number;
  odds: number | null;
}
export interface BetCardSnapshot {
  id: number;
  question: string;
  status: "open" | "closed" | "resolved" | "cancelled";
  created_at: number;
  closes_at: number | null;
  pot: number;
  voters: number;
  winner: number | null;
  options: BetCardOption[];
}
export interface BetCardResolved {
  id: number;
  winner: number;
  outcome: {
    pot: number;
    refunded: boolean;
    winners: { name: string; stake: number; payout: number }[];
  };
}
export interface BetCardHooks {
  pointsName: () => string;
  winLabel: (letter: string) => string; // « Gagnante » ou « Confirmer ? »
  onWin: (letter: string) => void;
}

// --- Réglages faciles à changer ---
const END_DELAY_MS = 15000; // la carte reste affichée 15 s après la fin du pari
const BIG_BET = 1000; // à partir de cette mise, la mise déclenche des confettis
const DEFAULT_COLORS = ["#7F77DD", "#1D9E75", "#D85A30", "#D4537E", "#378ADD", "#639922"];
const OVERSHOOT = "cubic-bezier(.34,1.56,.64,1)"; // rebond
const EXIT_EASE = "cubic-bezier(.5,0,.9,.4)"; // accélération

const ICONS = {
  trophy:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4zM17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3"/></svg>',
  ban: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/></svg>',
  undo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5"/></svg>',
};

let hooks: BetCardHooks;
let root: HTMLElement; // #bet-live
let empty: HTMLElement; // « Aucun pari pour le moment »
let stage: HTMLElement;
let card: HTMLElement;
let ring: HTMLElement;
let rowsBox: HTMLElement;
let winnersBox: HTMLElement;
let titleEl: HTMLElement;
let summaryEl: HTMLElement;

let palette = DEFAULT_COLORS;
let rows: HTMLElement[] = [];
let shown: { id: number; status: BetCardSnapshot["status"]; totals: number[] } | null = null;
let stamp: HTMLElement | null = null;
let tickTimer: number | undefined;
let gen = 0; // change à chaque nouvelle carte ou sortie : annule les minuteries en attente
const outcomes = new Map<number, BetCardResolved>();

// --- Petits outils ---

const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function an(el: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
  if (reduced()) return;
  el.animate(keyframes, { fill: "both", ...options });
}

function later(fn: () => void, ms: number) {
  const g = gen;
  window.setTimeout(() => {
    if (g === gen) fn();
  }, ms);
}

function div(className: string, text?: string): HTMLElement {
  const el = document.createElement("div");
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function color(i: number): string {
  return palette[i % palette.length] ?? DEFAULT_COLORS[i % DEFAULT_COLORS.length];
}

function formatOdds(odds: number | null): string {
  return odds === null ? "—" : `×${odds.toFixed(2).replace(".", ",")}`;
}

function clock(ms: number): string {
  const s = Math.ceil(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : String(s);
}

// Fait défiler un nombre de 0 jusqu'à sa valeur.
function count(el: HTMLElement, to: number, durationMs: number, delayMs: number, format: (n: number) => string) {
  if (reduced()) return;
  el.textContent = format(0);
  const g = gen;
  window.setTimeout(() => {
    if (g !== gen) return;
    const t0 = performance.now();
    const step = (t: number) => {
      if (g !== gen) return;
      const k = Math.min(1, (t - t0) / durationMs);
      el.textContent = format(Math.round(to * (1 - Math.pow(1 - k, 3))));
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }, delayMs);
}

function confetti(x: number, y: number, n: number) {
  if (reduced()) return;
  const colors = ["#EF9F27", "#7F77DD", "#1D9E75", "#D85A30", "#D4537E"];
  for (let k = 0; k < n; k++) {
    const piece = div("bt-conf");
    piece.style.left = `${x}px`;
    piece.style.top = `${y}px`;
    piece.style.background = colors[k % colors.length];
    const angle = -Math.PI / 2 + (Math.random() - 0.5) * 2.4;
    const speed = 120 + Math.random() * 230;
    const dx = Math.cos(angle) * speed;
    const dy = Math.sin(angle) * speed;
    const spin = (Math.random() - 0.5) * 900;
    stage.appendChild(piece);
    const a = piece.animate(
      [
        { transform: "translate(0,0) rotate(0)", opacity: 1 },
        { transform: `translate(${dx * 0.6}px,${dy}px) rotate(${spin * 0.5}deg)`, opacity: 1, offset: 0.45 },
        { transform: `translate(${dx}px,${dy + 280}px) rotate(${spin}deg)`, opacity: 0 },
      ],
      { duration: 1500 + Math.random() * 700, easing: "cubic-bezier(.2,.6,.4,1)" },
    );
    a.onfinish = () => piece.remove();
  }
}

// Centre d'un élément, dans le repère de la scène (pour placer confettis et étiquettes).
function centerOf(el: HTMLElement): { x: number; y: number; top: number; right: number } {
  const s = stage.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  return { x: r.left - s.left + r.width / 2, y: r.top - s.top + r.height / 2, top: r.top - s.top, right: r.right - s.left };
}

function shake() {
  an(
    card,
    [
      { transform: "translateX(0)" },
      { transform: "translateX(-9px)", offset: 0.2 },
      { transform: "translateX(9px)", offset: 0.4 },
      { transform: "translateX(-6px)", offset: 0.6 },
      { transform: "translateX(5px)", offset: 0.8 },
      { transform: "translateX(0)" },
    ],
    { duration: 420 },
  );
}

function setStamp(text: string, kind: "gold" | "red" | "grey", animated: boolean, delay = 0) {
  dropStamp();
  const el = div(`bt-stamp ${kind}`, text);
  card.appendChild(el);
  stamp = el;
  if (animated) {
    an(
      el,
      [
        { transform: "scale(3.2) rotate(-26deg)", opacity: 0 },
        { transform: "scale(1) rotate(-6deg)", opacity: 1 },
      ],
      { duration: 380, delay, easing: OVERSHOOT, fill: "backwards" },
    );
  }
}

function dropStamp() {
  const old = stamp;
  stamp = null;
  if (!old) return;
  an(old, [{ opacity: 0, transform: "scale(.6) rotate(-6deg)" }], { duration: 220 });
  window.setTimeout(() => old.remove(), reduced() ? 0 : 240);
}

// --- Anneau (décompte ou badge) ---

function ringOpen() {
  ring.innerHTML =
    '<svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true"><circle class="bt-track" cx="32" cy="32" r="26"/><circle class="bt-arc" cx="32" cy="32" r="26" transform="rotate(-90 32 32)"/></svg><div class="bt-sec"></div>';
}

function ringBadge(icon: keyof typeof ICONS, kind: "gold" | "grey", animated: boolean) {
  ring.innerHTML = `<div class="bt-badge ${kind}">${ICONS[icon]}</div>`;
  if (animated) {
    an(
      ring.firstElementChild as HTMLElement,
      [
        { transform: "scale(0) rotate(-40deg)", opacity: 0 },
        { transform: "scale(1) rotate(0)", opacity: 1 },
      ],
      { duration: 500, delay: 100, easing: OVERSHOOT, fill: "backwards" },
    );
  }
}

function stopTick() {
  window.clearInterval(tickTimer);
  tickTimer = undefined;
}

function startTick(snap: BetCardSnapshot) {
  stopTick();
  ringOpen();
  const arc = ring.querySelector<SVGElement>(".bt-arc");
  const sec = ring.querySelector<HTMLElement>(".bt-sec");
  if (!arc || !sec) return;
  if (snap.closes_at === null) {
    sec.textContent = "∞"; // pas de limite de temps
    return;
  }
  const end = snap.closes_at * 1000;
  const total = Math.max(1, (snap.closes_at - snap.created_at) * 1000);
  let lastSec = Infinity;
  const tick = () => {
    const left = Math.max(0, end - Date.now());
    arc.style.strokeDashoffset = String(163.4 * (1 - Math.min(1, left / total)));
    sec.textContent = clock(left);
    const danger = left > 0 && left <= 3000;
    arc.classList.toggle("danger", danger);
    sec.classList.toggle("danger", danger);
    const s = Math.ceil(left / 1000);
    if (danger && s < lastSec) {
      an(ring, [{ transform: "scale(1)" }, { transform: "scale(1.3)", offset: 0.35 }, { transform: "scale(1)" }], {
        duration: 500,
        easing: OVERSHOOT,
      });
    }
    lastSec = s;
    if (left <= 0) stopTick();
  };
  tick();
  tickTimer = window.setInterval(tick, 100);
}

// --- Lignes des réponses ---

function buildRows(snap: BetCardSnapshot) {
  rowsBox.replaceChildren();
  rows = snap.options.map((o, i) => {
    const row = div("bt-opt");
    const bar = div("bt-bar");
    bar.style.background = color(i);
    const l1 = div("bt-l1");
    l1.append(div("bt-name"), div("bt-total"));
    const l2 = div("bt-l2");
    row.dataset.letter = o.letter;
    const btn = document.createElement("button");
    btn.className = "btn-small bt-win";
    btn.type = "button";
    btn.addEventListener("click", () => hooks.onWin(o.letter));
    l2.append(div("bt-sub"), btn);
    row.append(bar, l1, l2);
    rowsBox.appendChild(row);
    return row;
  });
}

function renderRows(snap: BetCardSnapshot) {
  const active = snap.status === "open" || snap.status === "closed";
  const pts = hooks.pointsName();
  snap.options.forEach((o, i) => {
    const row = rows[i];
    if (!row) return;
    row.querySelector<HTMLElement>(".bt-name")!.textContent = `${o.letter}) ${o.label}`; // textContent : jamais de HTML venant d'un viewer
    row.querySelector<HTMLElement>(".bt-total")!.textContent = `${o.total} ${pts}`;
    row.querySelector<HTMLElement>(".bt-sub")!.textContent =
      `${o.voters} votant${o.voters > 1 ? "s" : ""} · ${formatOdds(o.odds)}`;
    row.querySelector<HTMLElement>(".bt-bar")!.style.width = `${o.percent}%`;
    const btn = row.querySelector<HTMLButtonElement>(".bt-win")!;
    btn.hidden = !active;
    btn.textContent = hooks.winLabel(o.letter);
  });
  titleEl.textContent = snap.question;
  summaryEl.textContent = `Cagnotte : ${snap.pot} ${pts} · ${snap.voters} votant${snap.voters > 1 ? "s" : ""}`;
}

// Une mise vient d'arriver sur la réponse `i` : la ligne rebondit, un « +N » monte.
function pulse(i: number, add: number) {
  const row = rows[i];
  if (!row) return;
  const big = add >= BIG_BET;
  an(row, [{ transform: "scale(1)" }, { transform: `scale(${big ? 1.09 : 1.05})` }, { transform: "scale(1)" }], {
    duration: 380,
    easing: OVERSHOOT,
    fill: "none",
  });
  const flash = div("bt-flash");
  flash.style.background = color(i);
  row.appendChild(flash);
  if (!reduced()) {
    flash.animate([{ opacity: 0.4 }, { opacity: 0 }], { duration: 600 }).onfinish = () => flash.remove();
  } else {
    flash.remove();
  }
  const c = centerOf(row);
  const tag = div("bt-tag", `+${add}`);
  tag.style.color = color(i);
  tag.style.fontSize = big ? "1.3rem" : "1rem";
  tag.style.right = "22px";
  tag.style.top = `${c.top - 8}px`;
  stage.appendChild(tag);
  if (!reduced()) {
    tag.animate(
      [
        { transform: "translateY(0)", opacity: 1 },
        { transform: "translateY(-38px)", opacity: 0 },
      ],
      { duration: 850, easing: "ease-out" },
    ).onfinish = () => tag.remove();
  } else {
    tag.remove();
  }
  if (big) confetti(c.right - 50, c.y, 18);
}

// --- Construction ---

function cancelAnimations() {
  stage.getAnimations({ subtree: true }).forEach((a) => a.cancel());
  stage.querySelectorAll(".bt-conf, .bt-tag, .bt-shine").forEach((n) => n.remove());
}

function build(snap: BetCardSnapshot) {
  gen++;
  stopTick();
  cancelAnimations();
  root.hidden = false;
  empty.hidden = true;
  card.className = "bt-card";
  stamp = null;
  card.querySelectorAll(".bt-stamp").forEach((n) => n.remove());
  winnersBox.replaceChildren();
  buildRows(snap);
  renderRows(snap);
  shown = { id: snap.id, status: snap.status, totals: snap.options.map((o) => o.total) };
}

function applyClosed(animated: boolean) {
  card.classList.add("is-closed");
  const sec = ring.querySelector<HTMLElement>(".bt-sec");
  if (sec) {
    sec.textContent = "0";
    sec.classList.add("danger");
  }
  const arc = ring.querySelector<SVGElement>(".bt-arc");
  if (arc) {
    arc.style.strokeDashoffset = "163.4";
    arc.classList.remove("danger");
  }
  setStamp("Paris fermés", "red", animated);
  if (animated) shake();
}

function hideNow() {
  gen++;
  stopTick();
  cancelAnimations();
  root.hidden = true;
  empty.hidden = false;
  shown = null;
  rows = [];
  stamp = null;
}

// --- Phases ---

function phaseEnter(snap: BetCardSnapshot) {
  build(snap);
  startTick(snap);
  an(
    card,
    [
      { transform: "translateY(-70px) scale(.88) rotate(-2.5deg)", opacity: 0 },
      { transform: "translateY(10px) scale(1.03) rotate(.6deg)", opacity: 1, offset: 0.6 },
      { transform: "none", opacity: 1 },
    ],
    { duration: 700, easing: "cubic-bezier(.2,.8,.3,1)", fill: "backwards" },
  );
  an(ring, [{ transform: "scale(.3) rotate(-90deg)", opacity: 0 }, { transform: "none", opacity: 1 }], {
    duration: 600,
    delay: 450,
    easing: OVERSHOOT,
    fill: "backwards",
  });
  rows.forEach((row, i) => {
    const o = snap.options[i];
    an(row, [{ transform: "translateX(-90px) rotate(-4deg)", opacity: 0 }, { transform: "none", opacity: 1 }], {
      duration: 550,
      delay: 300 + i * 150,
      easing: OVERSHOOT,
      fill: "backwards",
    });
    an(row.querySelector(".bt-bar")!, [{ width: "0%" }, { width: `${o.percent}%` }], {
      duration: 900,
      delay: 700 + i * 150,
      easing: OVERSHOOT,
      fill: "backwards",
    });
    count(row.querySelector<HTMLElement>(".bt-total")!, o.total, 900, 700 + i * 150, (n) => `${n} ${hooks.pointsName()}`);
  });
}

function phaseUpdate(snap: BetCardSnapshot) {
  if (!shown) return;
  snap.options.forEach((o, i) => {
    const add = o.total - (shown!.totals[i] ?? 0);
    if (add > 0) pulse(i, add);
  });
  shown.totals = snap.options.map((o) => o.total);
  renderRows(snap);
  if (shown.status === "open" && snap.status === "closed") {
    stopTick();
    applyClosed(true);
  }
  shown.status = snap.status;
}

function scheduleExit() {
  later(exit, END_DELAY_MS);
}

function phaseWinners(snap: BetCardSnapshot) {
  if (!shown) return;
  stopTick();
  shown.status = "resolved";
  renderRows(snap);
  const ev = outcomes.get(snap.id);
  const winners = ev?.outcome.winners ?? [];
  const nobody = snap.pot === 0 || (ev?.outcome.refunded ?? false) || winners.length === 0;
  card.classList.remove("is-closed");
  summaryEl.textContent = nobody
    ? snap.pot === 0
      ? "Terminé · aucun vote"
      : `Terminé · mises rendues (${snap.pot} ${hooks.pointsName()})`
    : `Terminé · ${snap.pot} ${hooks.pointsName()} répartis`;

  if (nobody) {
    card.classList.add("is-void");
    ringBadge("undo", "grey", true);
    setStamp(snap.pot === 0 ? "Aucun vote" : "Mises rendues", "grey", true, 250);
    scheduleExit();
    return;
  }

  const go = 250;
  card.classList.add("is-won");
  const winRow = rows[snap.winner ?? -1];
  winRow?.classList.add("win");
  ringBadge("trophy", "gold", true);
  shake();
  if (winRow) {
    an(
      winRow,
      [
        { transform: "scale(1)" },
        { transform: "scale(1.09) rotate(-1.5deg)", offset: 0.4 },
        { transform: "scale(1.04) rotate(.8deg)", offset: 0.7 },
        { transform: "scale(1.05)" },
      ],
      { duration: 600, delay: go, easing: "ease-out", fill: "backwards" },
    );
    const shine = div("bt-shine");
    winRow.appendChild(shine);
    an(shine, [{ left: "-60px" }, { left: "110%" }], { duration: 750, delay: go + 150, easing: "ease-in-out" });
    const burst = (dx: number, n: number, ms: number) =>
      later(() => {
        const c = centerOf(winRow);
        confetti(c.x + dx, c.y, n);
      }, ms);
    burst(0, 40, go + 60);
    burst(-120, 24, go + 260);
    burst(120, 24, go + 420);
  }
  setStamp("Gagnant !", "gold", true, go + 300);

  // Liste des gagnants (les 5 plus gros), qui défile ligne par ligne.
  const top = winners.slice(0, 5);
  winnersBox.replaceChildren(div("bt-wtitle", "Gagnants"));
  top.forEach((w, i) => {
    const line = div("bt-wr");
    line.append(div("bt-wname", `${i + 1}. ${w.name}`), div("bt-wgain"));
    winnersBox.appendChild(line);
    an(line, [{ transform: "translateX(70px)", opacity: 0 }, { transform: "none", opacity: 1 }], {
      duration: 450,
      delay: go + 800 + i * 220,
      easing: OVERSHOOT,
      fill: "backwards",
    });
    const gain = line.querySelector<HTMLElement>(".bt-wgain")!;
    gain.textContent = `+${w.payout} ${hooks.pointsName()}`;
    count(gain, w.payout, 900, go + 800 + i * 220, (n) => `+${n} ${hooks.pointsName()}`);
  });
  if (winners.length > top.length) {
    winnersBox.appendChild(div("bt-wmore", `et ${winners.length - top.length} autre${winners.length - top.length > 1 ? "s" : ""}`));
  }
  scheduleExit();
}

function phaseCancelled(snap: BetCardSnapshot) {
  if (!shown) return;
  stopTick();
  shown.status = "cancelled";
  renderRows(snap);
  card.classList.remove("is-closed");
  card.classList.add("is-void");
  summaryEl.textContent = "Pari annulé · mises rendues";
  ringBadge("ban", "grey", true);
  setStamp("Annulé", "grey", true, 150);
  shake();
  scheduleExit();
}

// Sortie douce : les barres se vident, les réponses partent vers la droite, puis la carte tombe.
function exit() {
  if (!shown) return;
  const g = ++gen;
  stopTick();
  if (reduced()) {
    hideNow();
    return;
  }
  const n = rows.length;
  rows.forEach((row, j) => {
    an(row.querySelector(".bt-bar")!, [{ width: "0%" }], { duration: 250, delay: (n - 1 - j) * 70, easing: "ease-in" });
    an(row, [{ transform: "translateX(70px) rotate(1.5deg)", opacity: 0 }], {
      duration: 450,
      delay: 150 + j * 90,
      easing: EXIT_EASE,
    });
  });
  const cardDelay = 150 + n * 90 + 250;
  an(card, [{ transform: "translateY(44px) rotate(1deg) scale(.98)", opacity: 0 }], {
    duration: 480,
    delay: cardDelay,
    easing: EXIT_EASE,
  });
  window.setTimeout(() => {
    if (gen === g) hideNow();
  }, cardDelay + 480 + 80);
}

// --- Fonctions utilisées par main.ts ---

export function betCardInit(liveRoot: HTMLElement, h: BetCardHooks) {
  hooks = h;
  root = liveRoot;
  empty = document.querySelector<HTMLElement>("#bet-empty")!;
  stage = root.querySelector<HTMLElement>("#bt-stage")!;
  card = root.querySelector<HTMLElement>("#bt-card")!;
  ring = root.querySelector<HTMLElement>("#bt-ring")!;
  rowsBox = root.querySelector<HTMLElement>("#bt-rows")!;
  winnersBox = root.querySelector<HTMLElement>("#bt-winners")!;
  titleEl = root.querySelector<HTMLElement>("#bet-question")!;
  summaryEl = root.querySelector<HTMLElement>("#bet-summary")!;
}

// Couleurs des réponses (les mêmes que dans l'overlay OBS).
export function betCardSetColors(colors: string[]) {
  palette = colors.length > 0 ? colors : DEFAULT_COLORS;
}

// Un pari vient de se terminer : qui a gagné combien (reçu juste avant l'état « terminé »).
export function betCardResolved(ev: BetCardResolved) {
  outcomes.set(ev.id, ev);
  if (outcomes.size > 5) outcomes.delete(outcomes.keys().next().value as number);
}

// Met à jour les libellés des boutons « Gagnante » (par exemple « Confirmer ? »).
export function betCardRefresh() {
  rows.forEach((row) => {
    const btn = row.querySelector<HTMLButtonElement>(".bt-win");
    if (btn) btn.textContent = hooks.winLabel(row.dataset.letter ?? "");
  });
}

// Changement reçu en direct (avec animations).
export function betCardUpdate(snap: BetCardSnapshot | null) {
  const active = snap !== null && (snap.status === "open" || snap.status === "closed");
  if (!snap) {
    if (shown) exit();
    return;
  }
  if (active) {
    if (shown && shown.id === snap.id) {
      phaseUpdate(snap);
    } else {
      phaseEnter(snap);
    }
    return;
  }
  // Pari terminé : on ne l'anime que si on l'affichait déjà.
  if (!shown || shown.id !== snap.id || shown.status === snap.status) return;
  if (snap.status === "resolved") phaseWinners(snap);
  else phaseCancelled(snap);
}

// Affichage sans animation (ouverture de l'onglet).
export function betCardSync(snap: BetCardSnapshot | null) {
  const active = snap !== null && (snap.status === "open" || snap.status === "closed");
  if (shown && snap && shown.id === snap.id) {
    // Déjà affiché (y compris pendant les 15 s qui suivent la fin du pari) : on ne touche à rien.
    if (active) {
      shown.totals = snap.options.map((o) => o.total);
      renderRows(snap);
    }
    return;
  }
  if (!snap || !active) {
    if (shown) hideNow();
    return;
  }
  build(snap);
  startTick(snap);
  if (snap.status === "closed") applyClosed(false);
}
