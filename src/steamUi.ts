// Cadeaux Steam : carte « Cadeaux Steam » de l'onglet Événements.
// Toute la logique est ici ; main.ts appelle seulement steamInit() et steamLoad().
import { invoke } from "@tauri-apps/api/core";

export interface SteamSettings {
  enabled: boolean;
  profile: string;
  steam_id: string;
  reply_as: "streamer" | "bot";
  only_when_live: boolean;
  message: string;
}

const q = <T extends HTMLElement = HTMLElement>(sel: string) => {
  const e = document.querySelector<T>(sel);
  if (!e) throw new Error(`Élément introuvable : ${sel}`);
  return e;
};

const status = (text: string) => {
  q("#steam-status").textContent = text;
};

function readForm(): SteamSettings {
  return {
    enabled: q<HTMLInputElement>("#steam-enabled").checked,
    profile: q<HTMLInputElement>("#steam-profile").value,
    steam_id: "", // retrouvé par l'application à partir du profil
    reply_as: q<HTMLSelectElement>("#steam-reply-as").value as SteamSettings["reply_as"],
    only_when_live: q<HTMLInputElement>("#steam-only-live").checked,
    message: q<HTMLTextAreaElement>("#steam-message").value,
  };
}

async function save(): Promise<boolean> {
  status("Vérification…");
  try {
    status(await invoke<string>("bot_steam_save", { settings: readForm() }));
    return true;
  } catch (e) {
    status(`Erreur : ${e}`);
    return false;
  }
}

// Remplit la carte (appelé à chaque ouverture de l'onglet Événements).
export function steamLoad(s: SteamSettings) {
  q<HTMLInputElement>("#steam-enabled").checked = s.enabled;
  q<HTMLInputElement>("#steam-profile").value = s.profile;
  q<HTMLSelectElement>("#steam-reply-as").value = s.reply_as;
  q<HTMLInputElement>("#steam-only-live").checked = s.only_when_live;
  q<HTMLTextAreaElement>("#steam-message").value = s.message;
}

// Branche les boutons (une seule fois, au démarrage).
export function steamInit() {
  q("#steam-save").addEventListener("click", () => void save());

  // L'interrupteur agit tout de suite ; s'il est refusé (pas de profil), il revient en arrière.
  const enabled = q<HTMLInputElement>("#steam-enabled");
  enabled.addEventListener("change", async () => {
    if (!(await save())) enabled.checked = !enabled.checked;
  });

  q("#steam-test").addEventListener("click", async () => {
    if (!(await save())) return;
    try {
      await invoke("steam_test_message");
      status("Message de test envoyé dans le chat");
    } catch (e) {
      status(`Erreur : ${e}`);
    }
  });
}
