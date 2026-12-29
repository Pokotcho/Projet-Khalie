// Deathcounter : sous-onglet « Deathcounter » de l'onglet Jeux (aperçu et réglages de l'overlay OBS).
// Toute la logique est ici ; main.ts appelle seulement deathcounterInit() et deathcounterLoad().
// Chaque changement est enregistré (après une courte pause) et s'applique tout de suite dans OBS.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { colorField } from "./overlayEditor";

export interface DeathCounterSettings {
  text: string;
  color: string;
  size: number;
  outline: boolean;
}

const q = <T extends HTMLElement = HTMLElement>(sel: string) => {
  const e = document.querySelector<T>(sel);
  if (!e) throw new Error(`Élément introuvable : ${sel}`);
  return e;
};

const color = colorField("Couleur du texte", () => changed());
let value = 0;
let ready = false; // faux tant que le formulaire se remplit (pas d'enregistrement à ce moment-là)
let saveTimer: number | undefined;

const status = (text: string) => {
  q("#dc-status").textContent = text;
};

// Contour : douze ombres pleines autour des lettres (même rendu que la page d'OBS).
function outline(size: number, on: boolean): string {
  if (!on) return "none";
  const r = Math.max(2, Math.round(size / 18));
  const parts: string[] = [];
  for (let i = 0; i < 12; i++) {
    const a = (i * Math.PI) / 6;
    parts.push(`${(Math.cos(a) * r).toFixed(1)}px ${(Math.sin(a) * r).toFixed(1)}px 0 #000`);
  }
  return parts.join(",");
}

// Lit le formulaire. Renvoie null tant qu'une valeur est incomplète (couleur, taille, texte).
function readForm(): DeathCounterSettings | null {
  const hex = color.get();
  const size = Number(q<HTMLInputElement>("#dc-size").value);
  const text = q<HTMLInputElement>("#dc-text").value;
  if (!hex || !text.trim() || !Number.isFinite(size) || size < 16 || size > 400) return null;
  return {
    text,
    color: hex,
    size: Math.round(size),
    outline: q<HTMLInputElement>("#dc-outline").checked,
  };
}

// L'aperçu est limité à 96 px pour tenir dans le cadre.
function renderPreview(s: DeathCounterSettings) {
  const box = q("#dc-preview");
  const shown = Math.min(s.size, 96);
  box.textContent = s.text.split("[compteur]").join(String(value));
  box.style.color = s.color;
  box.style.fontSize = `${shown}px`;
  box.style.textShadow = outline(shown, s.outline);
}

async function save(settings: DeathCounterSettings) {
  try {
    await invoke("bot_deathcounter_set_settings", { settings });
    status("Enregistré, visible dans OBS");
  } catch (e) {
    status(`Erreur : ${e}`);
  }
}

function changed() {
  if (!ready) return;
  const s = readForm();
  if (!s) return; // champ incomplet : on attend la suite de la saisie
  renderPreview(s);
  status("");
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void save(s), 300);
}

function fill(s: DeathCounterSettings) {
  ready = false;
  q<HTMLInputElement>("#dc-text").value = s.text;
  color.set(s.color);
  q<HTMLInputElement>("#dc-size").value = String(s.size);
  q<HTMLInputElement>("#dc-outline").checked = s.outline;
  ready = true;
  renderPreview(s);
}

// Remplit le sous-onglet (appelé à chaque ouverture de l'onglet Jeux).
export function deathcounterLoad(settings: DeathCounterSettings, counter: number) {
  value = counter;
  q("#counter-value").textContent = String(counter);
  fill(settings);
}

// Branche les champs et les boutons (une seule fois, au démarrage).
export function deathcounterInit() {
  q("#dc-color-slot").append(color.wrap);

  for (const sel of ["#dc-text", "#dc-size", "#dc-outline"]) {
    q(sel).addEventListener("input", changed);
  }

  q("#dc-reset").addEventListener("click", async () => {
    try {
      const defaults = await invoke<DeathCounterSettings>("bot_deathcounter_default_settings");
      fill(defaults);
      await save(defaults);
      status("Valeurs par défaut appliquées dans OBS");
    } catch (e) {
      status(`Erreur : ${e}`);
    }
  });

  q("#dc-copy").addEventListener("click", async () => {
    const url = await invoke<string>("deathcounter_url").catch(() => "");
    try {
      await navigator.clipboard.writeText(url);
      status(`Lien copié : ${url}`);
    } catch {
      // Copie refusée : on affiche au moins l'adresse, à recopier à la main.
      status(url ? `Copie impossible. Adresse à coller dans OBS : ${url}` : "Adresse introuvable.");
    }
  });

  // Le compteur change (bouton, commande du chat) : l'aperçu suit.
  void listen<number>("bot-counter", (event) => {
    value = event.payload;
    const s = readForm();
    if (s) renderPreview(s);
  });
}
