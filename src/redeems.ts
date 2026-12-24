// Fenêtre « Redeems » : liste minimaliste des commandes payantes utilisées par les viewers.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

interface Redeem {
  id: number;
  at: number; // secondes
  viewer: string;
  command: string;
  cost: number;
}

const list = document.getElementById("list") as HTMLUListElement;
const empty = document.getElementById("empty") as HTMLElement;
const count = document.getElementById("count") as HTMLElement;
const clear = document.getElementById("clear") as HTMLButtonElement;

const appWindow = getCurrentWindow();
document.getElementById("tb-min")!.addEventListener("click", () => void appWindow.minimize());
document.getElementById("tb-close")!.addEventListener("click", () => void appWindow.close());

let armTimer: number | undefined;

// Même thème que la fenêtre principale (réglage enregistré, sinon thème du système).
function applyTheme() {
  const saved = localStorage.getItem("theme");
  const dark = saved ? saved === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}
applyTheme();
window.addEventListener("storage", applyTheme);

function clock(at: number): string {
  return new Date(at * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

function render(items: Redeem[]) {
  list.textContent = "";
  for (const r of items) {
    const li = document.createElement("li");

    const what = document.createElement("div");
    what.className = "what";
    const viewer = document.createElement("span");
    viewer.className = "viewer";
    viewer.textContent = r.viewer;
    const cmd = document.createElement("span");
    cmd.className = "cmd";
    cmd.textContent = `!${r.command}`;
    what.append(viewer, cmd);

    const time = document.createElement("span");
    time.className = "time";
    time.textContent = clock(r.at);

    const x = document.createElement("button");
    x.type = "button";
    x.className = "x";
    x.textContent = "\u00d7";
    x.title = "Retirer de la liste";
    x.setAttribute("aria-label", `Retirer ${r.viewer} de la liste`);
    x.addEventListener("click", () => void invoke("redeem_dismiss", { id: r.id }));

    li.append(what, time, x);
    list.append(li);
  }
  empty.hidden = items.length > 0;
  clear.hidden = items.length === 0;
  count.textContent = items.length > 0 ? `Redeems (${items.length})` : "Redeems";
}

// « Tout effacer » demande une seconde confirmation pendant 3 secondes.
clear.addEventListener("click", () => {
  if (!clear.classList.contains("armed")) {
    clear.classList.add("armed");
    clear.textContent = "Confirmer ?";
    armTimer = window.setTimeout(disarm, 3000);
    return;
  }
  disarm();
  void invoke("redeems_clear");
});

function disarm() {
  window.clearTimeout(armTimer);
  clear.classList.remove("armed");
  clear.textContent = "Tout effacer";
}

void listen<Redeem[]>("redeems-updated", (event) => render(event.payload));
void invoke<Redeem[]>("redeems_list").then(render);
