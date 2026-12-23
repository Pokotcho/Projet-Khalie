// Sondages : sous-onglet « Sondages » de l'onglet Jeux.
// Toute la logique est ici ; main.ts appelle seulement pollsInit() et pollsLoad().
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

interface PollOption {
  idx: number;
  letter: string;
  label: string;
  votes: number;
  percent: number;
}

interface PollSnapshot {
  id: number;
  question: string;
  status: "open" | "ended" | "cancelled";
  created_at: number;
  closes_at: number | null;
  total: number;
  options: PollOption[];
  winners: number[];
}

const q = <T extends HTMLElement = HTMLElement>(sel: string) => {
  const e = document.querySelector<T>(sel);
  if (!e) throw new Error(`Élément introuvable : ${sel}`);
  return e;
};

let last: PollSnapshot | null = null;
let armed = false; // « Annuler » demande une seconde confirmation
let armedTimer: number | undefined;
let clock: number | undefined;

const votes = (n: number) => `${n} ${n > 1 ? "votes" : "vote"}`;

function mmss(secs: number): string {
  const s = Math.max(0, Math.ceil(secs));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function summary(): string {
  const p = last;
  if (!p) return "";
  if (p.status === "cancelled") return "Sondage annulé";
  if (p.status === "ended") return `Terminé · ${votes(p.total)}`;
  const base = votes(p.total);
  if (p.closes_at === null) return `${base} · sans limite de temps`;
  return `${base} · il reste ${mmss(p.closes_at - Date.now() / 1000)}`;
}

function render() {
  const p = last;
  q("#poll-empty").hidden = p !== null;
  q("#poll-live").hidden = p === null;
  if (!p) return;

  q("#poll-question").textContent = p.question;
  q("#poll-summary").textContent = summary();

  const rows = q("#poll-rows");
  rows.textContent = "";
  for (const o of p.options) {
    const row = document.createElement("div");
    row.className = "pl-row";
    if (p.status === "ended" && p.winners.includes(o.idx)) row.classList.add("win");
    if (p.status === "cancelled") row.classList.add("void");

    const head = document.createElement("div");
    head.className = "pl-head";
    const label = document.createElement("span");
    label.className = "pl-label";
    label.textContent = `${o.letter}) ${o.label}`;
    const count = document.createElement("span");
    count.className = "pl-count";
    count.textContent = `${votes(o.votes)} · ${Math.round(o.percent)} %`;
    head.append(label, count);

    const track = document.createElement("div");
    track.className = "pl-track";
    const fill = document.createElement("div");
    fill.className = "pl-fill";
    fill.style.width = `${Math.max(0, Math.min(100, o.percent))}%`;
    track.append(fill);
    row.append(head, track);
    rows.append(row);
  }

  const open = p.status === "open";
  q("#poll-end").hidden = !open;
  const cancel = q("#poll-cancel");
  cancel.hidden = !open;
  cancel.textContent = armed ? "Confirmer l'annulation ?" : "Annuler le sondage";

  // Le temps restant se met à jour tout seul tant que le sondage est ouvert.
  window.clearInterval(clock);
  if (open && p.closes_at !== null) {
    clock = window.setInterval(() => {
      q("#poll-summary").textContent = summary();
    }, 500);
  }
}

async function action(command: string, args?: Record<string, unknown>) {
  const status = q("#poll-status");
  try {
    await invoke(command, args);
    status.textContent = "";
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  }
}

async function create() {
  const status = q("#poll-status");
  const question = q<HTMLInputElement>("#poll-new-question");
  const options = q<HTMLTextAreaElement>("#poll-new-options");
  const raw = q<HTMLInputElement>("#poll-new-duration").value.trim();
  try {
    await invoke("poll_create", {
      duration: raw === "" ? null : Math.max(0, Math.round(Number(raw) || 0)),
      question: question.value,
      options: options.value
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    });
    question.value = "";
    options.value = "";
    status.textContent = "Sondage ouvert et annoncé dans le chat";
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  }
}

// À appeler une fois, après l'insertion des vues dans la page.
export function pollsInit() {
  q("#poll-new-add").addEventListener("click", () => void create());
  q("#poll-end").addEventListener("click", () => void action("poll_end"));
  q("#poll-cancel").addEventListener("click", () => {
    if (!armed) {
      armed = true;
      window.clearTimeout(armedTimer);
      armedTimer = window.setTimeout(() => {
        armed = false;
        render();
      }, 4000);
      render();
      return;
    }
    window.clearTimeout(armedTimer);
    armed = false;
    void action("poll_cancel").then(render);
  });
  // La durée choisie devient la durée par défaut (utilisée aussi par la commande du chat).
  q<HTMLInputElement>("#poll-new-duration").addEventListener("change", async (e) => {
    const value = Math.max(0, Math.round(Number((e.target as HTMLInputElement).value) || 0));
    try {
      await invoke("poll_set_duration", { voteDuration: value });
      q("#poll-status").textContent = "Durée enregistrée pour les prochains sondages";
    } catch (err) {
      q("#poll-status").textContent = `Erreur : ${err}`;
    }
  });
  void listen<PollSnapshot | null>("poll-updated", (event) => {
    last = event.payload;
    armed = false;
    render();
  });
}

// À l'ouverture de l'onglet Jeux : durée par défaut + état du dernier sondage.
export async function pollsLoad(defaultDuration: number) {
  q<HTMLInputElement>("#poll-new-duration").value = String(defaultDuration);
  last = await invoke<PollSnapshot | null>("poll_get_state");
  render();
}
