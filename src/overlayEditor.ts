// Éditeur de l'overlay OBS (onglet Jeux > Paris) : réglages, aperçu en direct, lien OBS.
// L'aperçu est la vraie page de l'overlay, dans un cadre : on lui envoie les réglages et l'étape à rejouer.
// Chaque changement est enregistré (après une courte pause) et s'applique tout de suite dans OBS.
import { invoke } from "@tauri-apps/api/core";

export interface OverlaySettings {
  port: number;
  width: number;
  enter_secs: number;
  curve: "bounce" | "linear" | "accelerate";
  hide_after_secs: number;
  hide_closed_secs: number;
  bar_colors: string[];
  bg_color: string;
  bg_opacity: number;
  text_color: string;
  track_color: string;
  show_odds: boolean;
  effects: boolean;
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const BAR_COUNT = 6;
const BAR_LABELS = ["A", "B", "C", "D", "E", "F"];
const el = <T extends HTMLElement>(selector: string): T => {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`Élément introuvable : ${selector}`);
  return found;
};

// Réglages affichés (et envoyés) : on garde ceux qui ne sont pas dans le formulaire, comme le port.
let current: OverlaySettings | null = null;
let saveTimer: number | undefined;

// Un champ de couleur : une pastille (sélecteur du système) + le code hexadécimal à taper.
export type ColorField = { box: HTMLElement; get: () => string | null; set: (value: string) => void };

export function colorField(label: string, onChange: () => void): ColorField & { wrap: HTMLElement } {
  const wrap = document.createElement("div");
  wrap.className = "lab";
  const name = document.createElement("span");
  name.textContent = label;

  const box = document.createElement("div");
  box.className = "color-field";
  const swatch = document.createElement("input");
  swatch.type = "color";
  swatch.setAttribute("aria-label", `Couleur : ${label}`);
  const hex = document.createElement("input");
  hex.type = "text";
  hex.className = "hex";
  hex.maxLength = 7;
  hex.spellcheck = false;
  hex.setAttribute("aria-label", `Code hexadécimal : ${label}`);
  box.append(swatch, hex);
  wrap.append(name, box);

  swatch.addEventListener("input", () => {
    hex.value = swatch.value.toUpperCase();
    hex.classList.remove("bad");
    onChange();
  });
  hex.addEventListener("input", () => {
    const text = hex.value.startsWith("#") ? hex.value : `#${hex.value}`;
    const valid = HEX.test(text);
    hex.classList.toggle("bad", !valid);
    if (valid) {
      swatch.value = text.toLowerCase();
      onChange();
    }
  });
  hex.addEventListener("blur", () => {
    // Un code incomplet revient à la dernière couleur valide.
    if (hex.classList.contains("bad")) {
      hex.value = swatch.value.toUpperCase();
      hex.classList.remove("bad");
    }
  });

  return {
    wrap,
    box,
    get: () => {
      const text = hex.value.startsWith("#") ? hex.value : `#${hex.value}`;
      return HEX.test(text) ? text.toUpperCase() : null;
    },
    set: (value: string) => {
      swatch.value = value.toLowerCase();
      hex.value = value.toUpperCase();
      hex.classList.remove("bad");
    },
  };
}

const barFields: ColorField[] = [];
const namedFields: Record<"bg_color" | "track_color" | "text_color", ColorField | null> = {
  bg_color: null,
  track_color: null,
  text_color: null,
};

function status(text: string) {
  el("#ov-status").textContent = text;
}

// Lit le formulaire. Renvoie null tant qu'un code couleur est incomplet.
function readForm(): OverlaySettings | null {
  if (!current) return null;
  const bars = barFields.map((f) => f.get());
  const bg = namedFields.bg_color?.get();
  const track = namedFields.track_color?.get();
  const text = namedFields.text_color?.get();
  if (bars.some((c) => c === null) || !bg || !track || !text) return null;

  return {
    ...current,
    width: Number(el<HTMLInputElement>("#ov-width").value) || current.width,
    enter_secs: Number(el<HTMLInputElement>("#ov-enter").value),
    curve: el<HTMLInputElement>("#ov-curve").value as OverlaySettings["curve"],
    hide_after_secs: Math.max(0, Math.round(Number(el<HTMLInputElement>("#ov-hide").value) || 0)),
    hide_closed_secs: Math.max(0, Math.round(Number(el<HTMLInputElement>("#ov-hide-closed").value) || 0)),
    bar_colors: bars as string[],
    bg_color: bg,
    bg_opacity: Number(el<HTMLInputElement>("#ov-bg-opacity").value),
    text_color: text,
    track_color: track,
    show_odds: el<HTMLInputElement>("#ov-odds").checked,
    effects: el<HTMLInputElement>("#ov-effects").checked,
  };
}

// --- Aperçu : la page de l'overlay dans un cadre ---

let frame: HTMLIFrameElement | null = null;
let frameOrigin = "";
let frameReady = false;
let previewKind: "bet" | "poll" = "bet";
let replayTimer: number | undefined;

function post(message: Record<string, unknown>) {
  if (!frame?.contentWindow || !frameOrigin) return;
  frame.contentWindow.postMessage({ khalie: "overlay-preview", ...message }, frameOrigin);
}

function sendSettings(s: OverlaySettings) {
  if (frameReady) post({ cmd: "settings", settings: s });
}

// Rejoue une étape dans l'aperçu : enter, vote, closed, won, cancelled, exit, return ou full.
function play(name: string) {
  if (frameReady) post({ cmd: "scenario", name, kind: previewKind });
}

// Premier affichage de la fenêtre : on charge l'aperçu ; ensuite on rejoue simplement l'ouverture.
async function openPreview() {
  if (!frame) return;
  if (!frame.getAttribute("src")) {
    try {
      const url = await invoke<string>("overlay_url");
      frameOrigin = new URL(url).origin;
      frame.src = `${url}?preview`;
    } catch (e) {
      status(`Aperçu impossible : ${e}`);
    }
    return;
  }
  const s = readForm();
  if (s) sendSettings(s);
  play("enter");
}

function showValues() {
  const secs = Number(el<HTMLInputElement>("#ov-enter").value);
  el("#ov-enter-val").textContent = secs === 0 ? "aucune" : `${secs.toFixed(1).replace(".", ",")} s`;
  el("#ov-bg-opacity-val").textContent = el<HTMLInputElement>("#ov-bg-opacity").value;
}

async function save(s: OverlaySettings) {
  try {
    await invoke("bot_overlay_set_settings", { settings: s });
    current = s;
    status("Appliqué dans OBS");
  } catch (e) {
    status(`Erreur : ${e}`);
  }
}

// Appelé à chaque changement du formulaire. `replay` : étape à rejouer dans l'aperçu après une courte pause.
function changed(replay?: string) {
  showValues();
  const s = readForm();
  if (!s) {
    status("Code couleur incomplet : le dernier réglage valide reste appliqué.");
    return;
  }
  sendSettings(s);
  if (replay) {
    clearTimeout(replayTimer);
    replayTimer = window.setTimeout(() => play(replay), 300);
  }
  status("Enregistrement…");
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void save(s), 350);
}

// Remplit le formulaire avec des réglages enregistrés.
export function fillOverlayEditor(s: OverlaySettings) {
  current = s;
  barFields.forEach((f, i) => f.set(s.bar_colors[i] ?? s.bar_colors[0] ?? "#B79CFF"));
  namedFields.bg_color?.set(s.bg_color);
  namedFields.track_color?.set(s.track_color);
  namedFields.text_color?.set(s.text_color);
  el<HTMLInputElement>("#ov-width").value = String(s.width);
  el<HTMLInputElement>("#ov-enter").value = String(s.enter_secs);
  el<HTMLInputElement>("#ov-curve").value = s.curve;
  el<HTMLInputElement>("#ov-hide").value = String(s.hide_after_secs);
  el<HTMLInputElement>("#ov-hide-closed").value = String(s.hide_closed_secs);
  el<HTMLInputElement>("#ov-bg-opacity").value = String(s.bg_opacity);
  el<HTMLInputElement>("#ov-odds").checked = s.show_odds;
  el<HTMLInputElement>("#ov-effects").checked = s.effects;
  showValues();
  sendSettings(s);
}

// À appeler une fois, après l'insertion des vues et la transformation des listes (upgradeSelects).
export function initOverlayEditor() {
  const onChange = () => changed();

  const barBox = el("#ov-bar-colors");
  for (let i = 0; i < BAR_COUNT; i++) {
    const field = colorField(`Réponse ${BAR_LABELS[i]}`, onChange);
    barFields.push(field);
    barBox.append(field.wrap);
  }
  for (const key of ["bg_color", "track_color", "text_color"] as const) {
    const holder = el(`[data-color="${key}"]`);
    const field = colorField(holder.querySelector("span")?.textContent ?? key, onChange);
    holder.replaceWith(field.wrap);
    namedFields[key] = field;
  }

  // Durée, mouvement : on rejoue l'ouverture pour voir tout de suite ; les confettis : le résultat.
  el("#ov-enter").addEventListener("input", () => changed("enter"));
  el("#ov-curve").addEventListener("change", () => changed("enter"));
  el("#ov-effects").addEventListener("change", () => changed("won"));
  for (const id of ["#ov-width", "#ov-hide", "#ov-hide-closed", "#ov-bg-opacity", "#ov-odds"]) {
    el(id).addEventListener("input", onChange);
  }

  // Aperçu : cadre, boutons d'étapes, choix pari / sondage.
  frame = el<HTMLIFrameElement>("#ov-frame");
  window.addEventListener("message", (e) => {
    if (e.source !== frame?.contentWindow || e.origin !== frameOrigin) return;
    const data = e.data as { khalie?: string; cmd?: string } | null;
    if (data?.khalie !== "overlay-preview" || data.cmd !== "ready") return;
    frameReady = true;
    const s = readForm() ?? current;
    if (s) sendSettings(s);
  });
  document.querySelectorAll('[data-opens="overlay-modal"]').forEach((button) =>
    button.addEventListener("click", () => void openPreview()),
  );
  document.querySelectorAll<HTMLButtonElement>("[data-pv]").forEach((button) =>
    button.addEventListener("click", () => play(button.dataset.pv ?? "enter")),
  );
  const kindButtons = document.querySelectorAll<HTMLButtonElement>("[data-pv-kind]");
  kindButtons.forEach((button) =>
    button.addEventListener("click", () => {
      previewKind = button.dataset.pvKind === "poll" ? "poll" : "bet";
      kindButtons.forEach((b) => b.setAttribute("aria-pressed", String(b === button)));
      // Un sondage n'a pas de « fin des votes » : il passe directement au résultat.
      el<HTMLButtonElement>('[data-pv="closed"]').disabled = previewKind === "poll";
      play("enter");
    }),
  );

  el("#ov-reset").addEventListener("click", async () => {
    try {
      const defaults = await invoke<OverlaySettings>("bot_overlay_default_settings");
      // Le port ne change pas : il demande un redémarrage.
      const next = { ...defaults, port: current?.port ?? defaults.port };
      fillOverlayEditor(next);
      await save(next);
      play("enter");
      status("Valeurs par défaut appliquées dans OBS");
    } catch (e) {
      status(`Erreur : ${e}`);
    }
  });

  // Le bouton de copie est dans la carte « Configuration », hors de la fenêtre.
  const copyStatus = el("#ov-copy-status");
  let copyTimer: number | undefined;
  const say = (text: string) => {
    copyStatus.textContent = text;
    clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => (copyStatus.textContent = ""), 6000);
  };
  el("#ov-copy").addEventListener("click", async () => {
    const url = await invoke<string>("overlay_url").catch(() => "");
    if (!url) return say("Adresse introuvable : le serveur de l'overlay n'est pas démarré.");
    try {
      await navigator.clipboard.writeText(url);
      say(`Lien copié : ${url}`);
    } catch {
      // Copie refusée : on affiche au moins l'adresse, à recopier à la main.
      say(`Copie impossible. Adresse à coller dans OBS : ${url}`);
    }
  });
}
