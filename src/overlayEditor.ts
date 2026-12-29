// Éditeur de l'overlay OBS (onglet Jeux > Paris) : aperçu en direct, réglages, lien OBS.
// Chaque changement est enregistré (après une courte pause) et s'applique tout de suite dans OBS.
import { invoke } from "@tauri-apps/api/core";

export interface OverlaySettings {
  port: number;
  width: number;
  enter_secs: number;
  curve: "bounce" | "linear" | "accelerate";
  hide_after_secs: number;
  bar_colors: string[];
  bg_color: string;
  bg_opacity: number;
  text_color: string;
  track_color: string;
  show_odds: boolean;
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const BAR_COUNT = 6;
const BAR_LABELS = ["A", "B", "C", "D", "E", "F"];
const EASING: Record<OverlaySettings["curve"], string> = {
  bounce: "cubic-bezier(0.34, 1.56, 0.64, 1)",
  linear: "linear",
  accelerate: "cubic-bezier(0.5, 0, 1, 0.6)",
};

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
    bar_colors: bars as string[],
    bg_color: bg,
    bg_opacity: Number(el<HTMLInputElement>("#ov-bg-opacity").value),
    text_color: text,
    track_color: track,
    show_odds: el<HTMLInputElement>("#ov-odds").checked,
  };
}

function rgba(hex: string, opacityPercent: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${opacityPercent / 100})`;
}

// Met l'aperçu à jour. `replay` relance l'animation d'entrée.
function renderPreview(s: OverlaySettings, replay: boolean) {
  const block = el("#ov-block");
  block.style.background = rgba(s.bg_color, s.bg_opacity);
  block.style.color = s.text_color;
  // Plus le bloc est large dans OBS, plus le texte y paraît petit : l'aperçu en tient compte.
  block.style.fontSize = `${Math.max(9, Math.min(22, (15 * 640) / s.width))}px`;
  block.querySelectorAll<HTMLElement>(".ov-track").forEach((t) => (t.style.background = s.track_color));
  block.querySelectorAll<HTMLElement>(".ov-odds").forEach((o) => (o.hidden = !s.show_odds));
  block.querySelectorAll<HTMLElement>(".ov-fill").forEach((fill, i) => {
    fill.style.background = s.bar_colors[i] ?? s.bar_colors[0];
  });
  if (replay) playEntrance(s);
  else setWidths(true);
}

function setWidths(show: boolean) {
  el("#ov-block")
    .querySelectorAll<HTMLElement>(".ov-fill")
    .forEach((fill) => (fill.style.width = show ? `${fill.dataset.w}%` : "0%"));
}

function playEntrance(s: OverlaySettings) {
  const fills = el("#ov-block").querySelectorAll<HTMLElement>(".ov-fill");
  fills.forEach((f) => (f.style.transition = "none"));
  setWidths(false);
  void el("#ov-block").offsetWidth; // applique l'état de départ avant d'animer
  fills.forEach((f) => (f.style.transition = `width ${s.enter_secs}s ${EASING[s.curve]}`));
  setWidths(true);
}

function showValues() {
  el("#ov-enter-val").textContent = Number(el<HTMLInputElement>("#ov-enter").value).toFixed(1);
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

// Appelé à chaque changement du formulaire.
function changed(replay: boolean) {
  showValues();
  const s = readForm();
  if (!s) {
    status("Code couleur incomplet : le dernier réglage valide reste appliqué.");
    return;
  }
  renderPreview(s, replay);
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
  el<HTMLInputElement>("#ov-bg-opacity").value = String(s.bg_opacity);
  el<HTMLInputElement>("#ov-odds").checked = s.show_odds;
  showValues();
  renderPreview(s, true);
}

// À appeler une fois, après l'insertion des vues et la transformation des listes (upgradeSelects).
export function initOverlayEditor() {
  const onChange = () => changed(false);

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

  // Les changements de durée ou de courbe rejouent l'animation pour la voir tout de suite.
  el("#ov-enter").addEventListener("input", () => changed(true));
  el("#ov-curve").addEventListener("change", () => changed(true));
  for (const id of ["#ov-width", "#ov-hide", "#ov-bg-opacity", "#ov-odds"]) {
    el(id).addEventListener("input", onChange);
  }

  el("#ov-replay").addEventListener("click", () => {
    const s = readForm();
    if (s) playEntrance(s);
  });

  el("#ov-reset").addEventListener("click", async () => {
    try {
      const defaults = await invoke<OverlaySettings>("bot_overlay_default_settings");
      // Le port ne change pas : il demande un redémarrage.
      const next = { ...defaults, port: current?.port ?? defaults.port };
      fillOverlayEditor(next);
      await save(next);
      status("Valeurs par défaut appliquées dans OBS");
    } catch (e) {
      status(`Erreur : ${e}`);
    }
  });

  el("#ov-copy").addEventListener("click", async () => {
    try {
      const url = await invoke<string>("overlay_url");
      await navigator.clipboard.writeText(url);
      status(`Lien copié : ${url}`);
    } catch (e) {
      // Copie refusée : on affiche au moins l'adresse, à recopier à la main.
      const url = await invoke<string>("overlay_url").catch(() => "");
      status(url ? `Copie impossible. Adresse à coller dans OBS : ${url}` : `Erreur : ${e}`);
    }
  });
}