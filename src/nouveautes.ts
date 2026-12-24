// Fenêtre « Nouveautés » : affichée une fois après chaque mise à jour, avec le résumé des changements.
//
// POUR CHAQUE NOUVELLE VERSION : ajoute une entrée EN HAUT de CHANGELOG, avec le numéro de version
// publié (celui de Cargo.toml) et des phrases courtes écrites pour la streameuse, pas pour un développeur.

type Tag = "nouveau" | "ameliore" | "corrige";

interface Entry {
  version: string;
  date: string; // texte affiché, ex. "23 décembre 2026"
  title: string;
  items: { tag: Tag; text: string }[];
}

export const CHANGELOG: Entry[] = [
  {
    version: "0.1.6",
    date: "24 décembre 2026",
    title: "Coucou Layka",
    items: [
      { tag: "nouveau", text: "Un temps pour voter : le bet se ferme tout seul à la fin du décompte (commande « !bet 90s Question ; A ; B »)." },
      { tag: "nouveau", text: "Nouvelle animation sur l'overlay OBS : apparition, décompte, mises en direct, gagnants et sortie en douceur." },
      { tag: "nouveau", text: "La nouvelle fenêtre que tu peux observer ici même pour afficher les MAJ" },
      { tag: "nouveau", text: "Les sondages sont désormais disponibles, trouvables dans l'onglet <<jeux>>." },
      { tag: "nouveau", text: "Ajout d'une nouvelle fenêtre listant les redeems" },
      { tag: "ameliore", text: "La carte « Pari en cours » reprend le même design animé que l'overlay." },
      { tag: "ameliore", text: "Nouvelle icône de l'application." },
    ],
  },
];

const TAG_LABEL: Record<Tag, string> = {
  nouveau: "Nouveau",
  ameliore: "Amélioré",
  corrige: "Corrigé",
};

const KEY = "khalie.lastSeenVersion";
const MAX_ENTRIES = 5;

// "0.1.10" > "0.1.9" : comparaison numérique, pas alphabétique.
function parse(v: string): number[] {
  return v.split(".").map((n) => parseInt(n, 10) || 0);
}

function compare(a: string, b: string): number {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function readSeen(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function writeSeen(version: string) {
  try {
    localStorage.setItem(KEY, version);
  } catch {
    /* stockage indisponible : la fenêtre pourra se réafficher, sans gravité */
  }
}

function build(entries: Entry[], current: string, onClose: () => void) {
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  const box = document.createElement("div");
  box.className = "modal nv-modal";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");

  const head = document.createElement("div");
  head.className = "nv-head";
  const badge = document.createElement("span");
  badge.className = "nv-badge";
  badge.textContent = `Version ${current}`;
  const title = document.createElement("h2");
  title.textContent = "Quoi de neuf ?";
  head.append(badge, title);

  const body = document.createElement("div");
  body.className = "nv-body";
  let n = 0;
  for (const entry of entries) {
    const section = document.createElement("section");
    section.className = "nv-entry";
    const h = document.createElement("h3");
    h.textContent = entries.length > 1 ? `${entry.version} · ${entry.title}` : entry.title;
    const date = document.createElement("small");
    date.className = "hint";
    date.textContent = entry.date;
    section.append(h, date);
    const list = document.createElement("ul");
    list.className = "nv-list";
    for (const item of entry.items) {
      const li = document.createElement("li");
      li.style.setProperty("--i", String(n++));
      const tag = document.createElement("span");
      tag.className = `nv-tag ${item.tag}`;
      tag.textContent = TAG_LABEL[item.tag];
      const text = document.createElement("span");
      text.textContent = item.text;
      li.append(tag, text);
      list.append(li);
    }
    section.append(list);
    body.append(section);
  }

  const actions = document.createElement("div");
  actions.className = "modal-actions";
  const ok = document.createElement("button");
  ok.type = "button";
  ok.textContent = "C'est noté";
  actions.append(ok);

  box.append(head, body, actions);
  backdrop.append(box);

  const finish = () => {
    document.removeEventListener("keydown", onKey, true);
    backdrop.remove();
    document.body.classList.remove("modal-open");
    onClose();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" || e.key === "Enter") {
      e.stopPropagation();
      finish();
    }
  };
  ok.addEventListener("click", finish);
  backdrop.addEventListener("pointerdown", (e) => {
    if (e.target === backdrop) finish();
  });
  document.addEventListener("keydown", onKey, true);
  document.body.append(backdrop);
  document.body.classList.add("modal-open");
  ok.focus();
}

// Au démarrage : affiche les nouveautés depuis la dernière version vue (une seule fois).
export function showWhatsNewIfUpdated(current: string) {
  if (document.querySelector(".nv-modal")) return;
  const seen = readSeen();
  // Première ouverture avec cette fonction : on montre la version actuelle seulement.
  const entries = CHANGELOG.filter(
    (e) => compare(e.version, current) <= 0 && (seen === null ? compare(e.version, current) === 0 : compare(e.version, seen) > 0),
  )
    .sort((a, b) => compare(b.version, a.version))
    .slice(0, MAX_ENTRIES);
  if (entries.length === 0) {
    writeSeen(current);
    return;
  }
  build(entries, current, () => writeSeen(current));
}

// Bouton « Voir les nouveautés » (Paramètres) : les dernières versions, quoi qu'il arrive.
export function showWhatsNew(current: string) {
  if (document.querySelector(".nv-modal")) return;
  const entries = CHANGELOG.filter((e) => compare(e.version, current) <= 0)
    .sort((a, b) => compare(b.version, a.version))
    .slice(0, MAX_ENTRIES);
  if (entries.length === 0) return;
  build(entries, current, () => {});
}
