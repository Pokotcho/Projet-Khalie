// Petits composants d'interface réutilisables : menu déroulant, fenêtre de confirmation,
// animation du bouton Enregistrer et des interrupteurs.

export type Dropdown = HTMLDivElement & { value: string };

const CHEVRON =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"></path></svg>';

// `options` : liste de [valeur, texte affiché]. `.value` donne le choix actuel.
export function makeDropdown(
  options: [string, string][],
  value: string,
  onChange?: (value: string) => void,
): Dropdown {
  const root = document.createElement("div") as Dropdown;
  root.className = "dd";

  let current = options.some((o) => o[0] === value) ? value : (options[0]?.[0] ?? "");
  const labelOf = (v: string) => options.find((o) => o[0] === v)?.[1] ?? "";

  const button = document.createElement("button");
  button.type = "button";
  button.className = "dd-btn";
  button.setAttribute("aria-haspopup", "listbox");
  button.setAttribute("aria-expanded", "false");
  const text = document.createElement("span");
  text.textContent = labelOf(current);
  button.append(text);
  button.insertAdjacentHTML("beforeend", CHEVRON);
  root.append(button);

  let menu: HTMLElement | null = null;

  const close = () => {
    if (!menu) return;
    menu.remove();
    menu = null;
    button.setAttribute("aria-expanded", "false");
    button.classList.remove("open");
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("scroll", onMove, true);
    window.removeEventListener("resize", onMove);
  };
  const onOutside = (e: Event) => {
    const t = e.target as Node;
    if (!root.contains(t) && !menu?.contains(t)) close();
  };
  // Le menu est posé sur la page (pas dans la carte) : on le replace sous son bouton quand la page
  // défile ou change de taille, et on le ferme seulement si le bouton sort de l'écran.
  const onMove = (e: Event) => {
    if (!menu || (e.target instanceof Node && menu.contains(e.target))) return;
    const rect = button.getBoundingClientRect();
    if (rect.bottom < 40 || rect.top > window.innerHeight) close();
    else place();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
      button.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const items = [...(menu?.querySelectorAll<HTMLElement>(".dd-opt") ?? [])];
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next = e.key === "ArrowDown" ? at + 1 : at - 1;
      items[(next + items.length) % items.length]?.focus();
    }
  };

  // Place le menu sous le bouton (ou au-dessus s'il n'y a pas assez de place en dessous).
  const place = () => {
    if (!menu) return;
    const rect = button.getBoundingClientRect();
    menu.style.left = `${rect.left}px`;
    menu.style.width = `${rect.width}px`;
    const h = menu.offsetHeight;
    const up = rect.bottom + h + 12 > window.innerHeight && rect.top > h;
    menu.classList.toggle("up", up);
    menu.style.top = `${up ? rect.top - h - 6 : rect.bottom + 6}px`;
  };

  const open = () => {
    menu = document.createElement("div");
    menu.className = "dd-menu";
    menu.setAttribute("role", "listbox");
    for (const [val, label] of options) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = val === current ? "dd-opt flat on" : "dd-opt flat";
      item.setAttribute("role", "option");
      item.textContent = label;
      item.addEventListener("click", () => {
        const changed = val !== current;
        current = val;
        text.textContent = label;
        close();
        button.focus();
        if (changed) onChange?.(val);
      });
      menu.append(item);
    }

    // Le menu est placé dans <body> en position fixe : au premier plan, jamais coupé par une carte
    // ni par une zone qui défile, et il ne change pas la mise en page.
    document.body.append(menu);
    place();
    button.setAttribute("aria-expanded", "true");
    button.classList.add("open");
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
  };

  button.addEventListener("click", () => (menu ? close() : open()));

  Object.defineProperty(root, "value", {
    get: () => current,
    set: (v: string) => {
      current = v;
      text.textContent = labelOf(v);
    },
  });
  return root;
}

// Fenêtre de confirmation : renvoie true si on confirme, false si on annule (bouton, Échap, clic à côté).
export function confirmDialog(opts: {
  title: string;
  message: string;
  confirmLabel: string;
}): Promise<boolean> {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";

    const box = document.createElement("div");
    box.className = "modal";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");

    const title = document.createElement("h2");
    title.textContent = opts.title;
    const message = document.createElement("p");
    message.className = "hint";
    message.textContent = opts.message;

    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "secondary";
    cancel.textContent = "Annuler";
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "danger";
    confirm.textContent = opts.confirmLabel;
    actions.append(cancel, confirm);
    box.append(title, message, actions);
    backdrop.append(box);

    const finish = (answer: boolean) => {
      document.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      document.body.classList.remove("modal-open");
      resolve(answer);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        finish(false);
      }
    };
    cancel.addEventListener("click", () => finish(false));
    confirm.addEventListener("click", () => finish(true));
    backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === backdrop) finish(false);
    });
    document.addEventListener("keydown", onKey, true);

    document.body.append(backdrop);
    document.body.classList.add("modal-open");
    cancel.focus();
  });
}

// Bouton Enregistrer : pulsation + coche, puis retour à la normale.
const CHECK =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5L20 7"></path></svg>';

const SAVED_TIMERS = new WeakMap<HTMLButtonElement, number>();

export function flashSaved(button: HTMLButtonElement, label = "Enregistré") {
  const previous = SAVED_TIMERS.get(button);
  if (previous === undefined) button.dataset.label = button.textContent ?? "";
  else clearTimeout(previous);

  button.classList.remove("saved");
  void button.offsetWidth; // relance l'animation
  button.classList.add("saved");
  button.innerHTML = CHECK;
  button.append(` ${label}`);

  SAVED_TIMERS.set(
    button,
    window.setTimeout(() => {
      button.classList.remove("saved");
      button.textContent = button.dataset.label ?? "";
      SAVED_TIMERS.delete(button);
    }, 1500),
  );
}

// Interrupteurs : léger étirement pendant le mouvement (le dessin est dans styles.css).
export function initSwitchAnimation() {
  document.addEventListener("change", (e) => {
    const target = e.target;
    if (target instanceof HTMLInputElement && target.type === "checkbox") {
      target.classList.add("stretch");
    }
  });
}

// --- Listes <select> du HTML -> menus déroulants ---

// Remplace chaque <select class="dd-select"> par un menu déroulant, en gardant son id et ses options.
// Son `.value` marche comme avant (lecture et écriture), donc le reste du code ne change pas.
export function upgradeSelects(root: ParentNode = document) {
  for (const select of root.querySelectorAll<HTMLSelectElement>("select.dd-select")) {
    const options = [...select.options].map((o) => [o.value, o.textContent ?? ""] as [string, string]);
    // Le menu signale un changement de choix comme un <select> : événement « change ».
    const dd: Dropdown = makeDropdown(options, select.value, () =>
      dd.dispatchEvent(new Event("change", { bubbles: true })),
    );
    dd.id = select.id;
    // Un menu dans un <label> relancerait son ouverture à chaque clic : on remplace ce label par une div.
    const label = select.parentElement;
    if (label instanceof HTMLLabelElement) {
      const box = document.createElement("div");
      box.className = label.className;
      box.append(...[...label.childNodes].map((n) => (n === select ? dd : n)));
      label.replaceWith(box);
    } else {
      select.replaceWith(dd);
    }
  }
}

// --- Panneaux à onglets (un seul visible à la fois) ---

// Dans chaque `.subtabs-host`, les enfants `.subpanel` (titre dans data-title) deviennent des onglets
// en pastilles. Un panneau `data-soon` affiche « bientôt » à côté de son titre.
export function initSubTabs(root: ParentNode = document) {
  for (const host of root.querySelectorAll<HTMLElement>(".subtabs-host")) {
    const panels = [...host.querySelectorAll<HTMLElement>(":scope > .subpanel")];
    if (panels.length === 0) continue;

    const bar = document.createElement("div");
    bar.className = "pills subtabs";
    bar.setAttribute("role", "tablist");

    const pills = panels.map((panel, i) => {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "pill flat";
      pill.setAttribute("role", "tab");
      pill.textContent = panel.dataset.title ?? `Onglet ${i + 1}`;
      if (panel.dataset.soon !== undefined) {
        const soon = document.createElement("span");
        soon.className = "soon-tag";
        soon.textContent = "bientôt";
        pill.append(soon);
      }
      pill.addEventListener("click", () => show(i));
      bar.append(pill);
      return pill;
    });

    const show = (index: number) => {
      panels.forEach((panel, i) => {
        panel.hidden = i !== index;
        pills[i].classList.toggle("on", i === index);
        pills[i].setAttribute("aria-selected", String(i === index));
      });
    };

    host.insertBefore(bar, panels[0]);
    show(0);
  }
}

// --- Fenêtres de réglages ouvertes par un bouton (ex. l'engrenage du filtre des liens) ---

// Un élément `[data-panel]` (masqué) s'ouvre avec un bouton `[data-opens="id"]` et se ferme avec
// `[data-close]`, Échap ou un clic à côté. Les panneaux sont déplacés dans <body> (au premier plan).
export function initModalPanels(root: ParentNode = document) {
  for (const panel of root.querySelectorAll<HTMLElement>("[data-panel]")) {
    document.body.append(panel);
  }

  const close = (panel: HTMLElement) => {
    panel.hidden = true;
    document.body.classList.remove("modal-open");
  };

  document.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const opener = target.closest<HTMLElement>("[data-opens]");
    if (opener) {
      const panel = document.getElementById(opener.dataset.opens ?? "");
      if (panel) {
        panel.hidden = false;
        document.body.classList.add("modal-open");
        panel.querySelector<HTMLElement>("input, textarea")?.focus();
      }
      return;
    }
    const closer = target.closest<HTMLElement>("[data-close]");
    const panel = closer?.closest<HTMLElement>("[data-panel]");
    if (panel) close(panel);
  });

  document.addEventListener("pointerdown", (e) => {
    const target = e.target as HTMLElement;
    if (target.matches("[data-panel]") && !target.hidden) close(target);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const open = document.querySelector<HTMLElement>("[data-panel]:not([hidden])");
    if (open) close(open);
  });
}

// Ferme une fenêtre `[data-panel]` par son id (ex. après avoir créé une commande).
export function closePanel(id: string) {
  const panel = document.getElementById(id);
  if (panel) {
    panel.hidden = true;
    document.body.classList.remove("modal-open");
  }
}

// --- Bulles d'information (petit « i ») ---

// Un bouton `[data-info="id"]` affiche ou masque la bulle `.info-pop` portant cet id.
// Les bulles sont déplacées dans <body> : elles passent au premier plan et ne changent pas la mise en page.
let infoReady = false;
let openInfo: { pop: HTMLElement; btn: HTMLElement } | null = null;

function closeInfo() {
  if (!openInfo) return;
  openInfo.pop.hidden = true;
  openInfo.btn.setAttribute("aria-expanded", "false");
  openInfo = null;
}

function placeInfo() {
  if (!openInfo) return;
  const { pop, btn } = openInfo;
  const rect = btn.getBoundingClientRect();
  // Bouton sorti de l'écran ou masqué (autre onglet) : on ferme.
  if (btn.offsetParent === null || rect.bottom < 40 || rect.top > window.innerHeight) {
    closeInfo();
    return;
  }
  const width = pop.offsetWidth;
  pop.style.left = `${Math.max(16, Math.min(rect.left - 8, window.innerWidth - width - 16))}px`;
  pop.style.top = `${rect.bottom + 8}px`;
}

export function initInfoPopovers(root: ParentNode = document) {
  for (const pop of root.querySelectorAll<HTMLElement>(".info-pop")) document.body.append(pop);
  if (infoReady) return;
  infoReady = true;

  document.addEventListener("click", (e) => {
    const target = e.target as Element;
    const btn = target.closest<HTMLElement>("[data-info]");
    if (btn) {
      const pop = document.getElementById(btn.dataset.info ?? "");
      const wasOpen = openInfo?.pop === pop;
      closeInfo();
      if (pop && !wasOpen) {
        pop.hidden = false;
        openInfo = { pop, btn };
        btn.setAttribute("aria-expanded", "true");
        placeInfo();
      }
      return;
    }
    if (openInfo && !openInfo.pop.contains(target)) closeInfo();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && openInfo) closeInfo();
  });
  window.addEventListener("scroll", placeInfo, true);
  window.addEventListener("resize", placeInfo);
}