import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check } from "@tauri-apps/plugin-updater";
import { showWhatsNew, showWhatsNewIfUpdated } from "./nouveautes";
import { pollsInit, pollsLoad } from "./pollsUi";
import { deathcounterInit, deathcounterLoad, type DeathCounterSettings } from "./deathcounterUi";
import { steamInit, steamLoad, type SteamSettings } from "./steamUi";

import {
  betCardInit,
  betCardRefresh,
  betCardResolved,
  betCardSetColors,
  betCardSync,
  betCardUpdate,
  type BetCardResolved,
} from "./betCard";

import "@fontsource/sora/400.css";
import "@fontsource/sora/600.css";
import "@fontsource/sora/700.css";

import connexionHtml from "./views/connexion.html?raw";
import onglets from "./views/onglets.html?raw";
import chat from "./views/chat.html?raw";
import commandes from "./views/commandes.html?raw";
import messagesAuto from "./views/messages-auto.html?raw";
import points from "./views/points.html?raw";
import baseDeDonnees from "./views/base-de-donnees.html?raw";
import evenements from "./views/evenements.html?raw";
import bets from "./views/bets.html?raw";
import moderation from "./views/moderation.html?raw";
import settings from "./views/parametres.html?raw";
import { closePanel, confirmDialog, flashSaved, initInfoPopovers, initModalPanels, initSubTabs, initSwitchAnimation, makeDropdown, upgradeSelects } from "./ui";
import { fillOverlayEditor, initOverlayEditor, type OverlaySettings } from "./overlayEditor";

type Role = "streamer" | "bot";
type Level = "everyone" | "moderator" | "streamer";
type Tab =
  | "chat" | "commands" | "auto" | "moderation" | "points" | "bets" | "database" | "events" | "settings";

const ROLES: Role[] = ["streamer", "bot"];
const ROLE_LABEL: Record<Role, string> = { streamer: "STREAMER", bot: "BOT" };
const LEVEL_LABEL: Record<Level, string> = {
  everyone: "Tout le monde",
  moderator: "Modérateurs",
  streamer: "Streamer seulement",
};

interface DeviceCode {
  device_code: string;
  expires_in: number;
  interval: number;
  user_code: string;
  verification_uri: string;
}
interface LoginInfo {
  role: Role;
  login: string;
  user_id: string;
}
interface RoleError {
  role: Role;
  message: string;
}
interface ChatMessage {
  message_id: string;
  user_id: string;
  login: string;
  display_name: string;
  text: string;
  from_bot: boolean;
  from_streamer: boolean;
  is_moderator: boolean;
}
interface BotCommand {
  name: string;
  enabled: boolean;
  response: string;
  level: Level;
  global_cooldown: number;
  user_cooldown: number;
  reply_as: Role;
  builtin: boolean;
  cost: number;
  kind:
    | "text"
    | "list"
    | "counter"
    | "counter_reset"
    | "title"
    | "category"
    | "shoutout"
    | "clip"
    | "followage"
    | "follow"
    | "give"
    | "take"
    | "streak"
    | "best_streak"
    | "points"
    | "points_list"
    | "bet"
    | "bet_end"
    | "bet_win"
    | "bet_cancel"
    | "vote"
    | "bet_info"
    | "poll" 
    | "poll_end" 
    | "poll_cancel"
    | "permit";
}
interface AutoSettings {
  enabled: boolean;
  only_when_live: boolean;
  min_chat_lines: number;
  min_gap_min: number;
}
interface AutoMessage {
  id: number;
  name: string;
  enabled: boolean;
  text: string;
  interval_min: number;
  reply_as: Role;
}
interface BotConfig {
  enabled: boolean;
  commands: BotCommand[];
  counter: number;
  auto: AutoSettings;
  auto_messages: AutoMessage[];
  points: PointsSettings;
  events: EventSettings;
  throne: ThroneSettings;
  bets: BetSettings;
  polls: { vote_duration: number };
  raid: RaidSettings;
  links: LinkSettings;
  send_limits: SendLimits;
  overlay: OverlaySettings;
  deathcounter: DeathCounterSettings;
  steam: SteamSettings;
}

interface LinkSettings {
  enabled: boolean;
  timeout_secs: number;
  permit_secs: number;
  exempt_moderators: boolean;
  exempt_vips: boolean;
  warn_enabled: boolean;
  warn_message: string;
  warn_reply_as: Role;
  allowed_domains: string[];
}

interface RaidSettings {
  enabled: boolean;
  min_viewers: number;
  delay_secs: number;
}

interface SendLimits {
  gap_secs: number;
  max_per_window: number;
  max_wait_secs: number;
}

interface EventSettings {
  follow_enabled: boolean;
  only_when_live: boolean;
  follow_message: string;
  reply_as: Role;
}

interface ThroneSettings {
  enabled: boolean;
  relay_url: string;
  reply_as: Role;
  anonymous_name: string;
  gift_message: string;
  contribution_message: string;
  crowdfunded_message: string;
}

interface BetOption {
  idx: number;
  letter: string;
  label: string;
  total: number;
  voters: number;
  percent: number;
  odds: number | null;
  top: { name: string; stake: number }[];
}
interface BetSnapshot {
  id: number;
  question: string;
  status: "open" | "closed" | "resolved" | "cancelled";
  created_at: number;
  closes_at: number | null;
  pot: number;
  voters: number;
  winner: number | null;
  options: BetOption[];
}
interface BetSettings {
  min_stake: number;
  mods_can_vote: boolean;
  vote_duration: number;
  reply_as: Role;
  announce: string;
  recap: string;
  recap_empty: string;
  winner_one: string;
  winner_two: string;
  winner_many: string;
  winner_refunded: string;
  winner_none: string;
  cancelled: string;
}

interface PointsSettings {
  enabled: boolean;
  name: string;
  interval_min: number;
  amount: number;
  excluded: string[];
  streak_every: number;
  streak_bonus: number;
  stream_gap_min: number;
  insufficient_message: string;
}
interface ViewerRow {
  twitch_id: string;
  login: string;
  display_name: string;
  first_seen: number;
  last_seen: number;
  first_follow: number | null;
  last_follow: number | null;
  messages: number;
  minutes_present: number;
  points: number;
  streak: number;
  best_streak: number;
  streams_attended: number;
}
interface ViewersPage {
  rows: ViewerRow[];
  total: number;
}

// Commandes qui agissent en silence : pas de texte de réponse.
const SILENT_KINDS: BotCommand["kind"][] = [
  "title", "category", "shoutout",
  "bet", "bet_end", "bet_win", "bet_cancel", "vote", "bet_info", "permit",
  "poll", "poll_end", "poll_cancel",
];
// Commandes qui ne peuvent pas être ouvertes à tout le monde.
const MOD_ONLY_KINDS: BotCommand["kind"][] = [
  "counter_reset", "title", "category", "shoutout", "give", "take",
  "bet", "bet_end", "bet_win", "bet_cancel", "permit",
  "poll", "poll_end", "poll_cancel",
];
// Commandes réservées à la modération : rangées dans l'onglet Modération.
const MODERATION_KINDS: BotCommand["kind"][] = [
  "title", "category", "shoutout", "clip", "give", "take", "permit",
];
// Commandes des paris et des sondages : rangées dans l'onglet Jeux.
const BET_KINDS: BotCommand["kind"][] = [
  "bet", "bet_end", "bet_win", "bet_cancel", "vote", "bet_info",
];
const POLL_KINDS: BotCommand["kind"][] = ["poll", "poll_end", "poll_cancel"];
// Commandes du deathcounter : rangées dans l'onglet Jeux.
const DEATH_KINDS: BotCommand["kind"][] = ["counter", "counter_reset"];
// Commandes d'information sur les points : rangées dans l'onglet Points, avec toutes les commandes payantes.
const POINTS_KINDS: BotCommand["kind"][] = ["points", "points_list"];
// Commandes qu'on ne peut pas désactiver (d'autres fonctions en dépendent).
const ALWAYS_ON_KINDS: BotCommand["kind"][] = ["vote"];

// Onglet où se range une commande.
type CommandTab = "commands" | "moderation" | "points" | "bets" | "polls" | "deathcounter";
const commandTab = (c: BotCommand): CommandTab =>
  BET_KINDS.includes(c.kind)
    ? "bets"
    : POLL_KINDS.includes(c.kind)
      ? "polls"
      : DEATH_KINDS.includes(c.kind)
        ? "deathcounter"
        : MODERATION_KINDS.includes(c.kind)
          ? "moderation"
          : POINTS_KINDS.includes(c.kind) || c.cost > 0
            ? "points"
            : "commands";


const KIND_HINT: Partial<Record<BotCommand["kind"], string>> = {
  list: "Liste des commandes accessibles à tous.",
  counter: "Augmente le compteur de 1.",
  counter_reset: "Remet le compteur à zéro.",
  title: "Usage : !titre nouveau titre. Agit avec le compte du streamer, sans message dans le chat.",
  category: "Usage : !categorie nom du jeu. Agit avec le compte du streamer, sans message dans le chat.",
  shoutout: "Usage : !so @pseudo. Shoutout officiel Twitch (chaîne en direct requise), sans message dans le chat.",
  clip: "Crée un clip de la chaîne en direct, avec le compte du streamer, puis écrit son lien.",
  follow: "Indique la date du premier et du dernier follow du viewer.",
  give: "Usage : !give 50 @pseudo. Donne des points.",
  take: "Usage : !take 50 @pseudo. Retire des points, sans descendre sous 0.",
  streak: "Affiche la série en cours (ou celle d'un autre : !streak @pseudo).",
  best_streak: "Affiche la meilleure série (ou celle d'un autre : !beststreak @pseudo).",
  points: "Affiche le solde de points (ou celui d'un autre : !points @pseudo).",
  points_list: "Liste des commandes liées aux points accessibles à tous.",
  bet: "Usage : !bet Objet ; Réponse A ; Réponse B (2 à 6 réponses). Ouvre un bet et l'annonce dans le chat.",
  bet_end: "Termine les votes et annonce les cotes.",
  bet_win: "Usage : !betgagnant A. Désigne la réponse gagnante et répartit la cagnotte.",
  bet_cancel: "Annule le bet et rend toutes les mises.",
  vote: "Usage : !vote A 100 (ou !vote A tout) pour miser sur un bet. Pendant un sondage : !vote A.",
  bet_info: "Affiche le bet en cours, les cotes et la mise du viewer.",
  permit: "Usage : !permit @pseudo. Autorise ce viewer à poster des liens pendant la durée réglée dans la carte Liens, sans message dans le chat.",
  poll: "Usage : !poll 60s Question ; Réponse A ; Réponse B. Lance un sondage et l'annonce dans le chat.",
  poll_end: "Termine le sondage et annonce le résultat.",
  poll_cancel: "Annule le sondage en cours.",
};

// --- État de l'interface ---
const accounts: Partial<Record<Role, LoginInfo>> = {};
const pending: Record<Role, boolean> = { streamer: false, bot: false };
const errors: Partial<Record<Role, string>> = {};
let currentTab: Tab = "chat";

const $ = <T extends HTMLElement = HTMLElement>(selector: string): T =>
  document.querySelector<T>(selector)!;

// Titre affiché en haut de chaque onglet.
const TAB_TITLE: Record<Tab, string> = {
  chat: "Chat",
  commands: "Commandes",
  auto: "Messages auto",
  events: "Événements",
  moderation: "Modération",
  points: "Points",
  bets: "Jeux",
  database: "Base de données",
  settings: "Paramètres",
};

// --- Mises à jour de l'application ---
let updateBusy = false;

// Cherche une nouvelle version. `manual` : l'utilisateur a cliqué, on affiche le résultat dans Paramètres.
// Au démarrage (manual = false), on reste silencieux s'il n'y a rien ou en cas d'erreur (pas de connexion...).
async function checkForUpdate(manual: boolean) {
  if (updateBusy) return;
  updateBusy = true;
  const say = (text: string) => {
    if (manual) $("#update-status").textContent = text;
  };
  try {
    say("Recherche en cours...");
    const update = await check();
    if (!update) {
      say("Tu as la dernière version.");
      return;
    }
    say(`La version ${update.version} est disponible.`);
    const yes = await confirmDialog({
      title: `Mise à jour ${update.version} disponible`,
      message:
        "L'application va se fermer puis se relancer pendant l'installation. Tes réglages sont conservés.",
      confirmLabel: "Installer",
    });
    if (!yes) return;
    say("Téléchargement en cours...");
    await update.downloadAndInstall();
    await relaunch();
  } catch (e) {
    console.error("Mise à jour :", e);
    say("Impossible de vérifier les mises à jour.");
  } finally {
    updateBusy = false;
  }
}

// --- Thème clair / sombre ---
type Theme = "light" | "dark";

// Le choix enregistré, sinon le thème de Windows.
function currentTheme(): Theme {
  const saved = localStorage.getItem("theme");
  if (saved === "light" || saved === "dark") return saved;
  return "dark"; // le thème sombre est le thème par défaut
}

function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  $("#theme-toggle").textContent = theme === "dark" ? "Thème clair" : "Thème sombre";
}

// --- Affichage : un seul endroit décide de ce qui est visible ---
function render() {
  const hasStreamer = !!accounts.streamer;
  const hasBot = !!accounts.bot;
  const both = hasStreamer && hasBot;

  // Cartes de connexion : streamer d'abord, puis bot.
  const showCard: Record<Role, boolean> = {
    streamer: !hasStreamer,
    bot: hasStreamer && !hasBot,
  };

  for (const role of ROLES) {
    const card = $(`#card-${role}`);
    card.hidden = !showCard[role];
    card.querySelector<HTMLElement>(".btn-login")!.hidden = pending[role];
    card.querySelector<HTMLElement>(".pending")!.hidden = !pending[role];

    const err = card.querySelector<HTMLElement>(".error")!;
    err.textContent = errors[role] ?? "";
    err.hidden = !errors[role];
  }

  // Comptes connectés, avec leur rôle : en haut de la page tant qu'il en manque un,
  // puis dans l'onglet Paramètres.
  for (const list of [$("#summary-list"), $("#settings-accounts-list")]) {
    list.replaceChildren();
    for (const role of ROLES) {
      const acc = accounts[role];
      if (!acc) continue;

      const li = document.createElement("li");

      const who = document.createElement("span");
      const name = document.createElement("strong");
      name.textContent = acc.login;
      const roleText = document.createElement("small");
      roleText.className = "role-text";
      roleText.textContent = ROLE_LABEL[role].toLowerCase();
      who.append(name, " ", roleText);

      const actions = document.createElement("span");
      actions.className = "acc-actions";
      const ok = document.createElement("span");
      ok.className = "chip-ok";
      ok.textContent = "Connecté";
      const btn = document.createElement("button");
      btn.className = "secondary";
      btn.textContent = "Déconnecter";
      btn.addEventListener("click", () => disconnect(role));
      actions.append(ok, btn);

      li.append(who, actions);
      list.appendChild(li);
    }
  }
  $("#summary").hidden = both || (!hasStreamer && !hasBot);

  // Onglets : seulement quand les deux comptes sont connectés.
  $("#tabs").hidden = !both;
  $("#page-title").textContent = both ? TAB_TITLE[currentTab] : "Connexion";
  $("#chat-section").hidden = !(both && currentTab === "chat");
  $("#commands-section").hidden = !(both && currentTab === "commands");
  $("#auto-section").hidden = !(both && currentTab === "auto");
  $("#tab-chat").classList.toggle("active", currentTab === "chat");
  $("#tab-commands").classList.toggle("active", currentTab === "commands");
  $("#tab-auto").classList.toggle("active", currentTab === "auto");
  $("#points-section").hidden = !(both && currentTab === "points");
  $("#tab-points").classList.toggle("active", currentTab === "points");
  $("#events-section").hidden = !(both && currentTab === "events");
  $("#tab-events").classList.toggle("active", currentTab === "events");
  $("#database-section").hidden = !(both && currentTab === "database");
  $("#tab-database").classList.toggle("active", currentTab === "database");
  $("#bets-section").hidden = !(both && currentTab === "bets");
  $("#tab-bets").classList.toggle("active", currentTab === "bets");
  $("#moderation-section").hidden = !(both && currentTab === "moderation");
  $("#tab-moderation").classList.toggle("active", currentTab === "moderation");
  $("#settings-section").hidden = !(both && currentTab === "settings");
  $("#tab-settings").classList.toggle("active", currentTab === "settings");
}

function switchTab(tab: Tab) {
  currentTab = tab;
  render();
  if (tab === "commands") loadCommands();
  if (tab === "moderation") loadModerationCommands();
  if (tab === "settings") loadSettings();
  if (tab === "auto") loadAuto();
  if (tab === "points") loadPoints();

  if (tab === "bets") {
    loadBets();
    loadGameCommands();
  }

  if (tab === "events") {
    loadEvents();
    loadThrone();
  }

  if (tab === "database") loadDatabase();
}

// --- Connexion / déconnexion ---
async function startLogin(role: Role) {
  errors[role] = undefined;
  try {
    const dc = await invoke<DeviceCode>("twitch_login_start", { role });

    const card = $(`#card-${role}`);
    card.querySelector<HTMLElement>(".user-code")!.textContent = dc.user_code;
    card.querySelector<HTMLElement>(".auth-url")!.textContent = dc.verification_uri;

    pending[role] = true;
    render();

    // Le streamer : le navigateur s'ouvre tout seul.
    // Le bot : on laisse l'utilisateur copier le lien dans une fenêtre privée.
    if (role === "streamer") {
      await openUrl(dc.verification_uri);
    }
  } catch (e) {
    pending[role] = false;
    errors[role] = String(e);
    render();
  }
}

async function disconnect(role: Role) {
  await invoke("twitch_logout", { role });
  pending[role] = false;
  delete accounts[role];
  errors[role] = undefined;
  render();
}

// --- Chat ---
function addChatLine(m: ChatMessage) {
  const log = $("#chat-log");

  const line = document.createElement("div");
  line.className = "chat-line";
  if (m.from_bot) line.classList.add("from-bot");
  if (m.from_streamer) line.classList.add("from-streamer");

  const name = document.createElement("strong");
  name.textContent = m.display_name || m.login;
  const text = document.createElement("span");
  text.textContent = `: ${m.text}`; // textContent : jamais de HTML venant d'un viewer
  line.append(name, text);
  log.appendChild(line);

  while (log.children.length > 200) {
    log.removeChild(log.firstChild!);
  }
  log.scrollTop = log.scrollHeight;
}

async function sendMessage() {
  const input = $<HTMLInputElement>("#send-input");
  const status = $("#send-status");
  const role = $<HTMLSelectElement>("#send-as").value as Role;
  const text = input.value.trim();
  if (!text) return;

  status.textContent = "Envoi…";
  try {
    await invoke("send_chat_message", { text, role });
    input.value = "";
    status.textContent = "Message envoyé";
  } catch (e) {
    status.textContent = `Échec : ${e}`;
  }
}

// --- Commandes du bot ---

// --- Gestionnaire de commandes : la liste à gauche, la commande choisie à droite ---

// Commande choisie et filtre actif dans chaque liste (par identifiant de liste).
const SELECTED_COMMAND: Record<string, string> = {};
const COMMAND_FILTER: Record<string, "all" | "active" | "mod"> = {};

// Un réglage : son nom au-dessus, son champ en dessous.
// `asLabel` à false pour les menus déroulants (un <label> relance le menu au clic).
function block(text: string, control: HTMLElement, asLabel = true): HTMLElement {
  const el = document.createElement(asLabel ? "label" : "div");
  el.className = "lab";
  const span = document.createElement("span");
  span.textContent = text;
  el.append(span, control);
  return el;
}

function numberInput(value: number, max: number): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "number";
  input.min = "0";
  input.max = String(max);
  input.value = String(value);
  return input;
}

function mountCommands(
  listEl: HTMLElement,
  commands: BotCommand[],
  statusSelector: string,
  withCost: boolean,
  // showMod : filtre « Modération » + titres de groupes ; newModal : id de la fenêtre « Nouvelle commande ».
  opts: { showMod?: boolean; newModal?: string } = {},
) {
  const status = $(statusSelector);
  const key = listEl.id;
  const list: BotCommand[] = commands.map((c) => ({ ...c })); // dernier état enregistré
  const find = (name: string) => list.find((c) => c.name === name);
  let selected = find(SELECTED_COMMAND[key] ?? "") ? SELECTED_COMMAND[key] : (list[0]?.name ?? "");
  let detailEnabled: HTMLInputElement | null = null;

  // Structure : une carte pour la liste, une carte pour la commande choisie.
  const manager = document.createElement("div");
  manager.className = "cmd-manager";
  const listCard = document.createElement("section");
  listCard.className = "card cmd-listcard";
  const pills = document.createElement("div");
  pills.className = "pills";
  const items = document.createElement("div");
  items.className = "cmd-items";
  listCard.append(pills, items);
  const detail = document.createElement("aside");
  detail.className = "card cmd-detail";
  manager.append(listCard, detail);
  listEl.replaceChildren(manager);

  // Enregistre une commande. `newName` : le nom voulu (le même s'il ne change pas).
  const persist = async (updated: BotCommand, newName: string): Promise<boolean> => {
    const oldName = updated.name;
    const before = commandTab(find(oldName) ?? updated);
    try {
      const finalName = await invoke<string>("bot_update_command", {
        command: updated,
        newName,
      });
      const done: BotCommand = { ...updated, name: finalName };
      const at = list.findIndex((c) => c.name === oldName);
      if (at >= 0) list[at] = done;
      if (selected === oldName) selected = finalName;
      SELECTED_COMMAND[key] = selected;
      status.textContent = `!${finalName} enregistrée`;
      // Une commande qui gagne ou perd son coût change d'onglet.
      if (commandTab(done) !== before) await refreshCommandLists();
      return true;
    } catch (e) {
      status.textContent = `Erreur : ${e}`;
      return false;
    }
  };

  // --- La liste ---
  const renderList = () => {
    const filter = COMMAND_FILTER[key] ?? "all";

    pills.replaceChildren();
    const filters: [typeof filter, string][] = [
      ["all", "Toutes"],
      ["active", "Actives"],
    ];
    if (opts.showMod) filters.push(["mod", "Modération"]);
    for (const [value, label] of filters) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = value === filter ? "pill flat on" : "pill flat";
      pill.textContent = label;
      pill.addEventListener("click", () => {
        COMMAND_FILTER[key] = value;
        renderList();
      });
      pills.append(pill);
    }
    if (opts.newModal) {
      const add = document.createElement("button");
      add.type = "button";
      add.className = "pills-new";
      add.textContent = "Nouvelle commande";
      add.dataset.opens = opts.newModal; // ouvre la fenêtre (voir initModalPanels)
      pills.append(add);
    }

    items.replaceChildren();
    const isMod = (c: BotCommand) => commandTab(c) === "moderation";
    let shown = list.filter(
      (c) => filter === "all" || (filter === "active" ? c.enabled : isMod(c)),
    );
    // Avec le filtre Modération disponible, les commandes sont rangées en deux groupes.
    const grouped = !!opts.showMod && filter !== "mod";
    if (grouped) shown = [...shown.filter((c) => !isMod(c)), ...shown.filter(isMod)];
    let lastGroup = "";
    for (const cmd of shown) {
      if (grouped) {
        const group = isMod(cmd) ? "Modération" : "Commandes";
        if (group !== lastGroup) {
          const head = document.createElement("div");
          head.className = "gh";
          head.textContent = group;
          items.append(head);
          lastGroup = group;
        }
      }
      const wrap = document.createElement("div");
      wrap.className = "lwrap" + (cmd.name === selected ? " on" : "") + (cmd.enabled || ALWAYS_ON_KINDS.includes(cmd.kind) ? "" : " off");

      const pick = document.createElement("button");
      pick.type = "button";
      pick.className = "lrow flat";
      const name = document.createElement("strong");
      name.textContent = `!${cmd.name}`;
      const preview = document.createElement("span");
      preview.className = "lrow-desc";
      preview.textContent = SILENT_KINDS.includes(cmd.kind)
        ? (KIND_HINT[cmd.kind] ?? "")
        : cmd.response;
      const level = document.createElement("span");
      level.className = "cmd-tag";
      level.textContent = LEVEL_LABEL[cmd.level];
      pick.append(name, preview, level);
      if (withCost && cmd.cost > 0) {
        const cost = document.createElement("span");
        cost.className = "cmd-tag";
        cost.textContent = `${cmd.cost} pts`;
        pick.append(cost);
      }
      pick.addEventListener("click", () => {
        selected = cmd.name;
        SELECTED_COMMAND[key] = selected;
        renderList();
        renderDetail();
      });

      // L'interrupteur agit tout de suite (utile en direct).
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = cmd.enabled;
      box.title = "Activer / désactiver cette commande";
      box.setAttribute("aria-label", `Activer !${cmd.name}`);
      box.addEventListener("change", async () => {
        const wanted = box.checked;
        const ok = await persist({ ...cmd, enabled: wanted }, cmd.name);
        if (!ok) {
          box.checked = !wanted;
          return;
        }
        if (detailEnabled && cmd.name === selected) detailEnabled.checked = wanted;
        renderList();
      });

      if (ALWAYS_ON_KINDS.includes(cmd.kind)) wrap.append(pick);
      else wrap.append(pick, box);
      items.append(wrap);
    }
    if (!items.hasChildNodes()) {
      const empty = document.createElement("p");
      empty.className = "hint";
      empty.textContent = "Aucune commande.";
      items.append(empty);
    }
  };

  // --- La commande choisie ---
  const renderDetail = () => {
    detail.replaceChildren();
    detailEnabled = null;
    const cmd = find(selected);
    if (!cmd) {
      const empty = document.createElement("p");
      empty.className = "hint";
      empty.textContent = "Choisis une commande dans la liste.";
      detail.append(empty);
      return;
    }
    const silent = SILENT_KINDS.includes(cmd.kind);

    const title = document.createElement("h2");
    title.className = "detail-title";
    title.textContent = `!${cmd.name}`;

    const activeRow = document.createElement("label");
    activeRow.className = "switch-row";
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = cmd.enabled || ALWAYS_ON_KINDS.includes(cmd.kind);
    detailEnabled = enabled;
    activeRow.append("Commande active", enabled);
    enabled.addEventListener("change", async () => {
      const wanted = enabled.checked;
      const ok = await persist({ ...cmd, enabled: wanted }, cmd.name);
      if (!ok) {
        enabled.checked = !wanted;
        return;
      }
      renderList();
    });

    const nameInput = document.createElement("input");
    nameInput.className = "name-input";
    nameInput.value = cmd.name;
    nameInput.maxLength = 25;
    nameInput.title = "Nom de la commande (modifiable, puis Enregistrer)";

    if (ALWAYS_ON_KINDS.includes(cmd.kind)) detail.append(title, block("Nom (sans le !)", nameInput));
    else detail.append(title, activeRow, block("Nom (sans le !)", nameInput));

    // Explication du rôle de la commande.
    const hintText = KIND_HINT[cmd.kind];
    if (hintText) {
      const hint = document.createElement("p");
      hint.className = "hint";
      hint.textContent = hintText;
      detail.append(hint);
    }

    // Réponse (absente pour les commandes silencieuses).
    const response = document.createElement("textarea");
    response.value = cmd.response;
    response.rows = 2;
    response.maxLength = 500;
    if (!silent) detail.append(block("Réponse du bot", response));

    // Réglages. Certaines commandes ne peuvent pas être ouvertes à tout le monde.
    const levelChoices = (Object.entries(LEVEL_LABEL) as [string, string][]).filter(
      ([value]) => !(MOD_ONLY_KINDS.includes(cmd.kind) && value === "everyone"),
    );
    const level = makeDropdown(levelChoices, cmd.level);
    const replyAs = makeDropdown(
      [
        ["bot", "Bot"],
        ["streamer", "Streamer"],
      ],
      cmd.reply_as,
    );
    const globalCd = numberInput(cmd.global_cooldown, 3600);
    const userCd = numberInput(cmd.user_cooldown, 3600);
    const cost = numberInput(cmd.cost, 1_000_000);

    const grid = document.createElement("div");
    grid.className = "detail-grid";
    grid.append(block("Accessible à", level, false));
    if (!silent) grid.append(block("Compte qui répond", replyAs, false));
    grid.append(block("Délai global (s)", globalCd), block("Délai par viewer (s)", userCd));
    if (!silent && withCost) grid.append(block("Coût (points)", cost));
    detail.append(grid);

    const actions = document.createElement("div");
    actions.className = "detail-actions";
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.textContent = "Enregistrer";
    saveBtn.addEventListener("click", async () => {
      const base = find(selected);
      if (!base) return;
      const updated: BotCommand = {
        ...base,
        enabled: enabled.checked,
        response: response.value,
        level: level.value as Level,
        reply_as: replyAs.value as Role,
        global_cooldown: Number(globalCd.value) || 0,
        user_cooldown: Number(userCd.value) || 0,
        cost: silent || !withCost ? base.cost : Number(cost.value) || 0,
      };
      if (await persist(updated, nameInput.value)) {
        const saved = find(selected);
        if (saved) {
          nameInput.value = saved.name;
          title.textContent = `!${saved.name}`;
        }
        flashSaved(saveBtn);
        renderList();
      }
    });
    actions.append(saveBtn);

    if (!cmd.builtin) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "secondary";
      del.textContent = "Supprimer";
      del.addEventListener("click", async () => {
        const name = selected;
        const sure = await confirmDialog({
          title: `Supprimer !${name} ?`,
          message: "Cette commande sera supprimée définitivement.",
          confirmLabel: "Supprimer",
        });
        if (!sure) return;
        try {
          await invoke("bot_delete_command", { name });
          status.textContent = `!${name} supprimée`;
          delete SELECTED_COMMAND[key];
          await refreshCommandLists();
        } catch (e) {
          status.textContent = `Erreur : ${e}`;
        }
      });
      actions.append(del);
    }
    detail.append(actions);
  };

  renderList();
  renderDetail();
}

async function loadCommands() {
  const config = await invoke<BotConfig>("bot_get_state");
  $<HTMLInputElement>("#bot-enabled").checked = config.enabled;

  const list = $("#commands-list");
  mountCommands(
    list,
    config.commands.filter((c) => commandTab(c) === "commands"),
    "#commands-status",
    false,
    { newModal: "new-command-modal" },
  );
}

async function loadModerationCommands() {
  const config = await invoke<BotConfig>("bot_get_state");
  const list = $("#moderation-commands-list");
  mountCommands(list, config.commands.filter((c) => commandTab(c) === "moderation"), "#moderation-commands-status", false);
}

async function loadPointsCommands() {
  const config = await invoke<BotConfig>("bot_get_state");
  const list = $("#points-commands-list");
  mountCommands(
    list,
    config.commands.filter((c) => commandTab(c) === "points"),
    "#points-commands-status",
    true,
    { newModal: "new-paid-modal" },
  );
}

async function loadGameCommands() {
  const config = await invoke<BotConfig>("bot_get_state");
  mountCommands(
    $("#bets-commands-list"),
    config.commands.filter((c) => commandTab(c) === "bets"),
    "#bets-commands-status",
    false,
  );
  mountCommands(
    $("#polls-commands-list"),
    config.commands.filter((c) => commandTab(c) === "polls"),
    "#polls-commands-status",
    false,
  );
  mountCommands(
    $("#death-commands-list"),
    config.commands.filter((c) => commandTab(c) === "deathcounter"),
    "#death-commands-status",
    false,
  );
}

async function refreshCommandLists() {
  await loadCommands();
  await loadModerationCommands();
  await loadPointsCommands();
  await loadGameCommands();
}

async function createPaidCommand() {
  const say = (text: string) => {
    $("#points-commands-status").textContent = text;
    $("#pcmd-modal-status").textContent = text;
  };
  const name = $<HTMLInputElement>("#pcmd-name");
  const response = $<HTMLTextAreaElement>("#pcmd-response");
  const level = $<HTMLSelectElement>("#pcmd-level");
  const cost = $<HTMLInputElement>("#pcmd-cost");

  const costValue = Number(cost.value) || 0;
  if (costValue < 1) {
    say("Indique un coût d'au moins 1 point (sinon crée la commande dans l'onglet Commandes).");
    return;
  }

  const command: BotCommand = {
    name: name.value,
    enabled: true,
    response: response.value,
    level: level.value as Level,
    global_cooldown: 10,
    user_cooldown: 30,
    reply_as: "bot",
    builtin: false,
    kind: "text",
    cost: costValue,
  };

  try {
    await invoke("bot_create_command", { command });
    name.value = "";
    response.value = "";
    cost.value = "";
    say("");
    closePanel("new-paid-modal");
    $("#points-commands-status").textContent = "Commande ajoutée";
    await refreshCommandLists();
  } catch (e) {
    say(`Erreur : ${e}`);
  }
}

async function createCommand() {
  const say = (text: string) => {
    $("#commands-status").textContent = text;
    $("#new-modal-status").textContent = text;
  };
  const name = $<HTMLInputElement>("#new-name");
  const response = $<HTMLTextAreaElement>("#new-response");
  const level = $<HTMLSelectElement>("#new-level");

    const command: BotCommand = {
    name: name.value,
    enabled: true,
    response: response.value,
    level: level.value as Level,
    global_cooldown: 10,
    user_cooldown: 30,
    reply_as: "bot",
    builtin: false,
    kind: "text",
    cost: 0,
  };

  try {
    await invoke("bot_create_command", { command });
    name.value = "";
    response.value = "";
    say("");
    closePanel("new-command-modal");
    $("#commands-status").textContent = "Commande ajoutée";
    await loadCommands();
  } catch (e) {
    say(`Erreur : ${e}`);
  }
}

function addBotLog(message: string) {
  const log = $("#bot-log");
  const line = document.createElement("div");
  line.className = "chat-line";
  line.textContent = `${new Date().toLocaleTimeString("fr-FR")}  ${message}`;
  log.appendChild(line);

  while (log.children.length > 100) {
    log.removeChild(log.firstChild!);
  }
  log.scrollTop = log.scrollHeight;
}

// --- Messages automatiques ---
function collectAutoSettings(): AutoSettings {
  return {
    enabled: $<HTMLInputElement>("#auto-enabled").checked,
    only_when_live: $<HTMLInputElement>("#auto-only-live").checked,
    min_chat_lines: Number($<HTMLInputElement>("#auto-min-lines").value) || 0,
    min_gap_min: Number($<HTMLInputElement>("#auto-min-gap").value) || 0,
  };
}

function setAutoStatus(text: string) {
  $("#auto-status").textContent = text;
}

async function saveAutoSettings() {
  const say = (text: string) => {
    setAutoStatus(text);
    $("#auto-settings-status").textContent = text;
  };
  try {
    await invoke("bot_auto_set_settings", { settings: collectAutoSettings() });
    say("Réglages enregistrés");
  } catch (e) {
    say(`Erreur : ${e}`);
  }
}

// Message choisi et filtre actif dans la liste des messages automatiques.
let selectedAuto = 0;
let autoFilter: "all" | "active" = "all";

// La liste à gauche, le message choisi à droite (comme l'écran des commandes).
function mountAutoMessages(listEl: HTMLElement, messages: AutoMessage[]) {
  const status = $("#auto-status");
  const list: AutoMessage[] = messages.map((x) => ({ ...x })); // dernier état enregistré
  const find = (id: number) => list.find((x) => x.id === id);
  if (!find(selectedAuto)) selectedAuto = list[0]?.id ?? 0;
  let detailEnabled: HTMLInputElement | null = null;

  const manager = document.createElement("div");
  manager.className = "cmd-manager";
  const listCard = document.createElement("section");
  listCard.className = "card cmd-listcard";
  const pills = document.createElement("div");
  pills.className = "pills";
  const items = document.createElement("div");
  items.className = "cmd-items";
  listCard.append(pills, items);
  const detail = document.createElement("aside");
  detail.className = "card cmd-detail";
  manager.append(listCard, detail);
  listEl.replaceChildren(manager);

  const persist = async (updated: AutoMessage): Promise<boolean> => {
    try {
      await invoke("bot_auto_update", { message: updated });
      const at = list.findIndex((x) => x.id === updated.id);
      if (at >= 0) list[at] = updated;
      setAutoStatus(`« ${updated.name} » enregistré`);
      return true;
    } catch (e) {
      setAutoStatus(`Erreur : ${e}`);
      return false;
    }
  };

  // --- La liste ---
  const renderList = () => {
    pills.replaceChildren();
    const filters: ["all" | "active", string][] = [
      ["all", "Tous"],
      ["active", "Actifs"],
    ];
    for (const [value, label] of filters) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = value === autoFilter ? "pill flat on" : "pill flat";
      pill.textContent = label;
      pill.addEventListener("click", () => {
        autoFilter = value;
        renderList();
      });
      pills.append(pill);
    }
    const add = document.createElement("button");
    add.type = "button";
    add.className = "pills-new";
    add.textContent = "Nouveau message";
    add.dataset.opens = "new-auto-modal"; // ouvre la fenêtre (voir initModalPanels)
    pills.append(add);

    items.replaceChildren();
    for (const msg of list.filter((x) => autoFilter === "all" || x.enabled)) {
      const wrap = document.createElement("div");
      wrap.className = "lwrap" + (msg.id === selectedAuto ? " on" : "") + (msg.enabled ? "" : " off");

      const pick = document.createElement("button");
      pick.type = "button";
      pick.className = "lrow flat";
      const name = document.createElement("strong");
      name.textContent = msg.name;
      const preview = document.createElement("span");
      preview.className = "lrow-desc";
      preview.textContent = msg.text;
      const every = document.createElement("span");
      every.className = "cmd-tag";
      every.textContent = `${msg.interval_min} min`;
      pick.append(name, preview, every);
      pick.addEventListener("click", () => {
        selectedAuto = msg.id;
        renderList();
        renderDetail();
      });

      // L'interrupteur agit tout de suite.
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = msg.enabled;
      box.title = "Activer / désactiver ce message";
      box.setAttribute("aria-label", `Activer ${msg.name}`);
      box.addEventListener("change", async () => {
        const wanted = box.checked;
        const ok = await persist({ ...msg, enabled: wanted });
        if (!ok) {
          box.checked = !wanted;
          return;
        }
        if (detailEnabled && msg.id === selectedAuto) detailEnabled.checked = wanted;
        renderList();
      });

      wrap.append(pick, box);
      items.append(wrap);
    }
    if (!items.hasChildNodes()) {
      const empty = document.createElement("p");
      empty.className = "hint";
      empty.textContent = "Aucun message.";
      items.append(empty);
    }
  };

  // --- Le message choisi ---
  const renderDetail = () => {
    detail.replaceChildren();
    detailEnabled = null;
    const msg = find(selectedAuto);
    if (!msg) {
      const empty = document.createElement("p");
      empty.className = "hint";
      empty.textContent = "Choisis un message dans la liste.";
      detail.append(empty);
      return;
    }

    const title = document.createElement("h2");
    title.className = "detail-title";
    title.textContent = msg.name;

    const activeRow = document.createElement("label");
    activeRow.className = "switch-row";
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = msg.enabled;
    detailEnabled = enabled;
    activeRow.append("Message actif", enabled);
    enabled.addEventListener("change", async () => {
      const wanted = enabled.checked;
      const ok = await persist({ ...msg, enabled: wanted });
      if (!ok) {
        enabled.checked = !wanted;
        return;
      }
      renderList();
    });

    const nameInput = document.createElement("input");
    nameInput.className = "name-input";
    nameInput.value = msg.name;
    nameInput.maxLength = 40;

    const text = document.createElement("textarea");
    text.value = msg.text;
    text.rows = 2;
    text.maxLength = 500;

    const interval = numberInput(msg.interval_min, 1440);
    interval.min = "5";
    const replyAs = makeDropdown(
      [
        ["bot", "Bot"],
        ["streamer", "Streamer"],
      ],
      msg.reply_as,
    );

    const grid = document.createElement("div");
    grid.className = "detail-grid";
    grid.append(
      block("Toutes les (minutes)", interval),
      block("Compte qui écrit", replyAs, false),
    );

    detail.append(
      title,
      activeRow,
      block("Nom", nameInput),
      block("Message", text),
      grid,
    );

    const actions = document.createElement("div");
    actions.className = "detail-actions";
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.textContent = "Enregistrer";
    saveBtn.addEventListener("click", async () => {
      const base = find(selectedAuto);
      if (!base) return;
      const updated: AutoMessage = {
        ...base,
        name: nameInput.value,
        enabled: enabled.checked,
        text: text.value,
        interval_min: Number(interval.value) || 0,
        reply_as: replyAs.value as Role,
      };
      if (await persist(updated)) {
        title.textContent = updated.name;
        flashSaved(saveBtn);
        renderList();
      }
    });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "secondary";
    del.textContent = "Supprimer";
    del.addEventListener("click", async () => {
      const sure = await confirmDialog({
        title: `Supprimer « ${msg.name} » ?`,
        message: "Ce message automatique sera supprimé définitivement.",
        confirmLabel: "Supprimer",
      });
      if (!sure) return;
      try {
        await invoke("bot_auto_delete", { id: msg.id });
        setAutoStatus(`« ${msg.name} » supprimé`);
        selectedAuto = 0;
        await loadAuto();
      } catch (e) {
        status.textContent = `Erreur : ${e}`;
      }
    });
    actions.append(saveBtn, del);
    detail.append(actions);
  };

  renderList();
  renderDetail();
}

async function loadAuto() {
  const config = await invoke<BotConfig>("bot_get_state");
  $<HTMLInputElement>("#auto-enabled").checked = config.auto.enabled;
  $<HTMLInputElement>("#auto-only-live").checked = config.auto.only_when_live;
  $<HTMLInputElement>("#auto-min-lines").value = String(config.auto.min_chat_lines);
  $<HTMLInputElement>("#auto-min-gap").value = String(config.auto.min_gap_min);

  const live = await invoke<boolean>("bot_get_live");
  $("#live-state").textContent = live ? "en direct" : "hors ligne";

  mountAutoMessages($("#auto-list"), config.auto_messages);
}

async function createAuto() {
  const name = $<HTMLInputElement>("#auto-new-name");
  const text = $<HTMLTextAreaElement>("#auto-new-text");
  const interval = $<HTMLInputElement>("#auto-new-interval");
  const say = (t: string) => {
    setAutoStatus(t);
    $("#auto-new-status").textContent = t;
  };

  const message: AutoMessage = {
    id: 0,
    name: name.value,
    enabled: true,
    text: text.value,
    interval_min: Number(interval.value) || 0,
    reply_as: "bot",
  };

  try {
    await invoke("bot_auto_create", { message });
    name.value = "";
    text.value = "";
    say("");
    closePanel("new-auto-modal");
    setAutoStatus("Message ajouté");
    await loadAuto();
  } catch (e) {
    say(`Erreur : ${e}`);
  }
}

// --- Points ---
let pointsName = "points";

function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h} h ${String(m).padStart(2, "0")}` : `${m} min`;
}

function formatDate(seconds: number | null): string {
  return seconds ? new Date(seconds * 1000).toLocaleDateString("fr-FR") : "—";
}

function collectPointsSettings(): PointsSettings {
  return {
    enabled: $<HTMLInputElement>("#points-enabled").checked,
    name: $<HTMLInputElement>("#points-name").value,
    interval_min: Number($<HTMLInputElement>("#points-interval").value) || 0,
    amount: Number($<HTMLInputElement>("#points-amount").value) || 0,
    streak_every: Number($<HTMLInputElement>("#points-streak-every").value) || 0,
    streak_bonus: Number($<HTMLInputElement>("#points-streak-bonus").value) || 0,
    stream_gap_min: Number($<HTMLInputElement>("#points-stream-gap").value) || 0,
    insufficient_message: $<HTMLTextAreaElement>("#points-insufficient").value,
    excluded: $<HTMLTextAreaElement>("#points-excluded")
      .value.split(/[\s,;]+/)
      .filter((s) => s.length > 0),
  };
}

// Le message d'état s'affiche dans la carte et dans la fenêtre des réglages.
function setPointsStatus(text: string) {
  $("#points-status").textContent = text;
  $("#points-modal-status").textContent = text;
}

// Les trois lignes de résumé de la carte « Points de chaîne ».
function updatePointsSummary(p: PointsSettings) {
  const name = p.name.trim() || "points";
  $("#points-sum-main").textContent = `${p.amount} ${name} toutes les ${p.interval_min} min`;
  $("#points-sum-bonus").textContent =
    p.streak_every > 0
      ? `${p.streak_bonus} ${name} tous les ${p.streak_every} streams d'affilée`
      : "désactivé";
  const n = p.excluded.length;
  $("#points-sum-excluded").textContent = n === 0 ? "aucun" : n === 1 ? "1 compte" : `${n} comptes`;
}

async function savePointsSettings() {
  try {
    const settings = collectPointsSettings();
    await invoke("bot_points_set_settings", { settings });
    pointsName = settings.name.trim();
    updatePointsSummary(settings);
    setPointsStatus("Réglages enregistrés");
  } catch (e) {
    setPointsStatus(`Erreur : ${e}`);
  }
}

async function loadViewers() {
  const search = $<HTMLInputElement>("#viewers-search").value.trim();
  const sort = $<HTMLSelectElement>("#viewers-sort").value;
  try {
    const page = await invoke<ViewersPage>("db_list_viewers", { search, sort, limit: 200 });

    $("#viewers-points-head").textContent = pointsName;
    const body = $("#viewers-body");
    body.replaceChildren();
    for (const v of page.rows) {
      const tr = document.createElement("tr");
      const cells = [
        v.display_name || v.login,
        String(v.points),
        formatDuration(v.minutes_present),
        String(v.messages),
        String(v.streak),
        String(v.best_streak),
        String(v.streams_attended),
        formatDate(v.last_seen),
        formatDate(v.first_follow),
      ];
      for (const text of cells) {
        const td = document.createElement("td");
        td.textContent = text; // textContent : jamais de HTML venant d'un viewer
        tr.appendChild(td);
      }
      body.appendChild(tr);
    }
    $("#viewers-count").textContent = `${page.rows.length} affiché(s) sur ${page.total}`;
  } catch (e) {
    $("#viewers-count").textContent = `Erreur : ${e}`;
  }
}

async function loadDatabase() {
  const config = await invoke<BotConfig>("bot_get_state");
  pointsName = config.points.name;
  await loadViewers();
}

async function loadPoints() {
  const config = await invoke<BotConfig>("bot_get_state");
  const p = config.points;
  pointsName = p.name;
  $<HTMLInputElement>("#points-enabled").checked = p.enabled;
  $<HTMLInputElement>("#points-name").value = p.name;
  $<HTMLInputElement>("#points-interval").value = String(p.interval_min);
  $<HTMLInputElement>("#points-amount").value = String(p.amount);
  $<HTMLInputElement>("#points-streak-every").value = String(p.streak_every);
  $<HTMLInputElement>("#points-streak-bonus").value = String(p.streak_bonus);
  $<HTMLInputElement>("#points-stream-gap").value = String(p.stream_gap_min);
  $<HTMLTextAreaElement>("#points-insufficient").value = p.insufficient_message;
  $<HTMLTextAreaElement>("#points-excluded").value = p.excluded.join("\n");
  $<HTMLTextAreaElement>("#points-excluded").value = p.excluded.join("\n");
  updatePointsSummary(p);
  await loadPointsCommands();
}

// --- Événements ---
function collectEventSettings(): EventSettings {
  return {
    follow_enabled: $<HTMLInputElement>("#events-follow-enabled").checked,
    only_when_live: $<HTMLInputElement>("#events-only-live").checked,
    follow_message: $<HTMLTextAreaElement>("#events-follow-message").value,
    reply_as: $<HTMLSelectElement>("#events-reply-as").value as Role,
  };
}

async function saveEventSettings() {
  const status = $("#events-status");
  try {
    await invoke("bot_events_set_settings", { settings: collectEventSettings() });
    status.textContent = "Enregistré";
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  }
}

async function loadEvents() {
  const config = await invoke<BotConfig>("bot_get_state");
  const ev = config.events;
  $<HTMLInputElement>("#events-follow-enabled").checked = ev.follow_enabled;
  $<HTMLInputElement>("#events-only-live").checked = ev.only_when_live;
  $<HTMLTextAreaElement>("#events-follow-message").value = ev.follow_message;
  $<HTMLSelectElement>("#events-reply-as").value = ev.reply_as;

  $<HTMLInputElement>("#raid-enabled").checked = config.raid.enabled;
  $<HTMLInputElement>("#raid-min-viewers").value = String(config.raid.min_viewers);
  $<HTMLInputElement>("#raid-delay").value = String(config.raid.delay_secs);
  steamLoad(config.steam);
}

// --- Liens ---
// Liste blanche en cours d'édition (enregistrée avec le bouton Enregistrer).
let linkDomains: string[] = [];

function renderLinkDomains() {
  const list = $("#links-domains");
  list.replaceChildren();

  if (linkDomains.length === 0) {
    const empty = document.createElement("li");
    empty.className = "hint";
    empty.textContent = "Aucun site autorisé : tous les liens seront bloqués.";
    list.appendChild(empty);
    return;
  }

  for (const domain of linkDomains) {
    const item = document.createElement("li");
    item.className = "domain-item";

    const name = document.createElement("span");
    name.textContent = domain; // textContent : jamais de HTML

    const remove = document.createElement("button");
    remove.className = "chip-remove";
    remove.textContent = "×";
    remove.title = `Retirer ${domain}`;
    remove.setAttribute("aria-label", `Retirer ${domain}`);
    remove.addEventListener("click", () => {
      linkDomains = linkDomains.filter((d) => d !== domain);
      renderLinkDomains();
      void saveLinkSettings();
    });

    item.append(name, remove);
    list.appendChild(item);
  }
}

// Le message d'état s'affiche dans la carte et dans la fenêtre des réglages.
function setLinksStatus(text: string) {
  $("#links-status").textContent = text;
  $("#links-modal-status").textContent = text;
}

// « 600 » -> « timeout de 10 min »
function timeoutText(secs: number): string {
  if (secs < 60) return `timeout de ${secs} s`;
  if (secs < 3600) return `timeout de ${Math.round(secs / 60)} min`;
  if (secs < 86400) return `timeout de ${Math.round(secs / 3600)} h`;
  return `timeout de ${Math.round(secs / 86400)} j`;
}

async function addLinkDomain() {
  const input = $<HTMLInputElement>("#links-domain-new");
  try {
    const domain = await invoke<string>("links_normalize_domain", { input: input.value });
    if (linkDomains.includes(domain)) {
      setLinksStatus(`${domain} est déjà dans la liste.`);
      return;
    }
    linkDomains = [...linkDomains, domain].sort();
    input.value = "";
    renderLinkDomains();
    await saveLinkSettings(); // enregistré tout de suite, sans bouton
  } catch (e) {
    setLinksStatus(`Erreur : ${e}`);
  }
}

function collectLinkSettings(): LinkSettings {
  return {
    enabled: $<HTMLInputElement>("#links-enabled").checked,
    timeout_secs: Number($<HTMLInputElement>("#links-timeout").value) || 0,
    permit_secs: Number($<HTMLInputElement>("#links-permit").value) || 0,
    exempt_moderators: $<HTMLInputElement>("#links-exempt-mods").checked,
    exempt_vips: $<HTMLInputElement>("#links-exempt-vips").checked,
    warn_enabled: $<HTMLInputElement>("#links-warn-enabled").checked,
    warn_message: $<HTMLTextAreaElement>("#links-warn-message").value,
    warn_reply_as: $<HTMLSelectElement>("#links-warn-reply-as").value as Role,
    allowed_domains: linkDomains,
  };
}

async function saveLinkSettings() {
  try {
    await invoke("bot_links_set_settings", { settings: collectLinkSettings() });
    await loadLinks(); // relit la liste telle que l'application l'a enregistrée
    setLinksStatus("Enregistré");
  } catch (e) {
    setLinksStatus(`Erreur : ${e}`);
  }
}

async function loadLinks() {
  const config = await invoke<BotConfig>("bot_get_state");
  const l = config.links;
  $<HTMLInputElement>("#links-enabled").checked = l.enabled;
  $<HTMLInputElement>("#links-timeout").value = String(l.timeout_secs);
  $<HTMLInputElement>("#links-permit").value = String(l.permit_secs);
  $<HTMLInputElement>("#links-exempt-mods").checked = l.exempt_moderators;
  $<HTMLInputElement>("#links-exempt-vips").checked = l.exempt_vips;
  $<HTMLInputElement>("#links-warn-enabled").checked = l.warn_enabled;
  $<HTMLTextAreaElement>("#links-warn-message").value = l.warn_message;
  $<HTMLSelectElement>("#links-warn-reply-as").value = l.warn_reply_as;
  linkDomains = [...l.allowed_domains];
  renderLinkDomains();
  $("#links-timeout-hint").textContent = timeoutText(l.timeout_secs);
}

// --- Raid ---
async function saveRaidSettings() {
  const status = $("#raid-status");
  const settings: RaidSettings = {
    enabled: $<HTMLInputElement>("#raid-enabled").checked,
    min_viewers: Number($<HTMLInputElement>("#raid-min-viewers").value) || 0,
    delay_secs: Number($<HTMLInputElement>("#raid-delay").value) || 0,
  };
  try {
    await invoke("bot_raid_set_settings", { settings });
    status.textContent = "Enregistré";
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  }
}

async function saveSendLimits() {
  const status = $("#send-status");
  const settings: SendLimits = {
    gap_secs: Number($<HTMLInputElement>("#send-gap").value),
    max_per_window: Number($<HTMLInputElement>("#send-max").value) || 0,
    max_wait_secs: Number($<HTMLInputElement>("#send-max-wait").value) || 0,
  };
  try {
    await invoke("bot_send_limits_set", { settings });
    status.textContent = "Enregistré";
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  }
}

async function testRaid() {
  const status = $("#raid-status");
  const button = $<HTMLButtonElement>("#raid-test");
  button.disabled = true;
  status.textContent = "Envoi du shoutout de test…";
  try {
    status.textContent = await invoke<string>("raid_test", {
      login: $<HTMLInputElement>("#raid-test-login").value,
    });
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  } finally {
    button.disabled = false;
  }
}

// --- Dons Throne ---
function collectThroneSettings(): ThroneSettings {
  return {
    enabled: $<HTMLInputElement>("#throne-enabled").checked,
    relay_url: $<HTMLInputElement>("#throne-url").value,
    reply_as: $<HTMLSelectElement>("#throne-reply-as").value as Role,
    anonymous_name: $<HTMLInputElement>("#throne-anon").value,
    gift_message: $<HTMLTextAreaElement>("#throne-gift").value,
    contribution_message: $<HTMLTextAreaElement>("#throne-contribution").value,
    crowdfunded_message: $<HTMLTextAreaElement>("#throne-crowdfunded").value,
  };
}

// Vrai quand on a cliqué sur « Modifier » : le formulaire du relais est affiché même avec un token.
let throneEditing = false;

async function refreshThroneToken() {
  const has = await invoke<boolean>("throne_has_token");
  // Token enregistré : une ligne « Throne  Connecté » ; le formulaire revient avec « Modifier ».
  $("#throne-conn-row").hidden = !has;
  $("#throne-form").hidden = has && !throneEditing;
  $<HTMLInputElement>("#throne-token").placeholder = has
    ? "laisser vide pour garder le token actuel"
    : "coller le token ici";
}

// Enregistre les réglages, et le token s'il vient d'être saisi. Renvoie false en cas d'erreur.
async function saveThroneSettings(statusSelector = "#throne-status"): Promise<boolean> {
  const status = $(statusSelector);
  try {
    await invoke("bot_throne_set_settings", { settings: collectThroneSettings() });
    const tokenInput = $<HTMLInputElement>("#throne-token");
    const token = tokenInput.value.trim();
    if (token) {
      await invoke("throne_set_token", { token });
      tokenInput.value = "";
    }
    
    throneEditing = false;
    await refreshThroneToken();
    status.textContent = "Enregistré";
    return true;
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
    return false;
  }
}

async function testThroneConnection() {
  if (!(await saveThroneSettings("#throne-relay-status"))) return;
  const status = $("#throne-relay-status");
  status.textContent = "Test en cours…";
  try {
    status.textContent = await invoke<string>("throne_test_connection");
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  }
}

async function testThroneMessage() {
  if (!(await saveThroneSettings())) return;
  const status = $("#throne-status");
  const kind = $<HTMLSelectElement>("#throne-test-kind").value;
  try {
    await invoke("throne_test_message", { kind });
    status.textContent = "Message de test envoyé dans le chat";
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  }
}

// Onglet Paramètres : interrupteur du bot et connexion au relais Throne.
async function loadSettings() {
  const config = await invoke<BotConfig>("bot_get_state");
  $<HTMLInputElement>("#bot-enabled").checked = config.enabled;
  $<HTMLInputElement>("#send-gap").value = String(config.send_limits.gap_secs);
  $<HTMLInputElement>("#send-max").value = String(config.send_limits.max_per_window);
  $<HTMLInputElement>("#send-max-wait").value = String(config.send_limits.max_wait_secs);
  await loadPoints(); // remplit aussi l'interrupteur « Points de présence actifs »
  await loadLinks();
  await loadThrone();
}

async function loadThrone() {
  const config = await invoke<BotConfig>("bot_get_state");
  const t = config.throne;
  $<HTMLInputElement>("#throne-enabled").checked = t.enabled;
  $<HTMLInputElement>("#throne-url").value = t.relay_url;
  $<HTMLSelectElement>("#throne-reply-as").value = t.reply_as;
  $<HTMLInputElement>("#throne-anon").value = t.anonymous_name;
  $<HTMLTextAreaElement>("#throne-gift").value = t.gift_message;
  $<HTMLTextAreaElement>("#throne-contribution").value = t.contribution_message;
  $<HTMLTextAreaElement>("#throne-crowdfunded").value = t.crowdfunded_message;
  await refreshThroneToken();
}

// --- Bets ---
let lastBet: BetSnapshot | null = null;
// Action « à confirmer » : un premier clic l'arme, un second clic dans les 4 s la lance.
let armedAction: string | null = null;
let armedTimer: number | undefined;

async function armOrRun(key: string, action: () => Promise<void>) {
  if (armedAction !== key) {
    armedAction = key;
    window.clearTimeout(armedTimer);
    armedTimer = window.setTimeout(() => {
      armedAction = null;
      renderBet(lastBet);
    }, 4000);
    renderBet(lastBet);
    return;
  }
  window.clearTimeout(armedTimer);
  armedAction = null;
  await action();
  renderBet(lastBet);
}

async function betAction(command: string, args?: Record<string, unknown>) {
  const status = $("#bet-status");
  try {
    await invoke(command, args);
    status.textContent = "";
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  }
}

// `sync` : affichage sans animation (ouverture de l'onglet).
function renderBet(snap: BetSnapshot | null, sync = false) {
  lastBet = snap;
  if (sync) betCardSync(snap);
  else betCardUpdate(snap);

  const active = snap !== null && (snap.status === "open" || snap.status === "closed");
  $("#bet-close").hidden = !(snap !== null && snap.status === "open");
  const cancel = $("#bet-cancel");
  cancel.hidden = !active;
  cancel.textContent =
    armedAction === "cancel" ? "Confirmer l'annulation ?" : "Annuler le bet (rembourser)";
  betCardRefresh();
}

async function loadBets() {
  const config = await invoke<BotConfig>("bot_get_state");
  pointsName = config.points.name;
  $<HTMLInputElement>("#bet-min-stake").value = String(config.bets.min_stake);
  $<HTMLInputElement>("#bet-vote-duration").value = String(config.bets.vote_duration);
  $<HTMLInputElement>("#bet-new-duration").value = String(config.bets.vote_duration);
  $<HTMLInputElement>("#bet-mods-vote").checked = config.bets.mods_can_vote;
  $<HTMLSelectElement>("#bet-reply-as").value = config.bets.reply_as;
  fillBetTexts(config.bets);
  fillOverlayEditor(config.overlay);
  betCardSetColors(config.overlay.bar_colors);
  renderBet(await invoke<BetSnapshot | null>("bet_get_state"), true);
  await pollsLoad(config.polls.vote_duration);
  deathcounterLoad(config.deathcounter, config.counter);
}

// Champs de texte des réglages : [sélecteur, nom du réglage]
const BET_TEXT_FIELDS = [
  ["#bet-msg-announce", "announce"],
  ["#bet-msg-recap", "recap"],
  ["#bet-msg-recap-empty", "recap_empty"],
  ["#bet-msg-win-one", "winner_one"],
  ["#bet-msg-win-two", "winner_two"],
  ["#bet-msg-win-many", "winner_many"],
  ["#bet-msg-refunded", "winner_refunded"],
  ["#bet-msg-none", "winner_none"],
  ["#bet-msg-cancelled", "cancelled"],
] as const;

function fillBetTexts(s: BetSettings) {
  for (const [selector, key] of BET_TEXT_FIELDS) {
    $<HTMLInputElement>(selector).value = s[key];
  }
}

function collectBetSettings(): BetSettings {
  const texts = Object.fromEntries(
    BET_TEXT_FIELDS.map(([selector, key]) => [key, $<HTMLInputElement>(selector).value]),
  ) as Pick<BetSettings, (typeof BET_TEXT_FIELDS)[number][1]>;
  return {
    min_stake: Number($<HTMLInputElement>("#bet-min-stake").value) || 0,
    mods_can_vote: $<HTMLInputElement>("#bet-mods-vote").checked,
    vote_duration: Math.max(0, Math.round(Number($<HTMLInputElement>("#bet-vote-duration").value) || 0)),
    reply_as: $<HTMLSelectElement>("#bet-reply-as").value as Role,
    ...texts,
  };
}

async function saveBetSettings(statusSelector: string) {
  const status = $(statusSelector);
  try {
    await invoke("bot_bets_set_settings", { settings: collectBetSettings() });
    status.textContent = "Enregistré";
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  }
}

async function resetBetMessages() {
  const status = $("#bet-messages-status");
  try {
    fillBetTexts(await invoke<BetSettings>("bot_bets_default_settings"));
    status.textContent = "Messages par défaut remis : clique sur Enregistrer pour les appliquer.";
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  }
}

async function createBet() {
  const status = $("#bet-status");
  const question = $<HTMLInputElement>("#bet-new-question");
  const options = $<HTMLTextAreaElement>("#bet-new-options");
  const duration = $<HTMLInputElement>("#bet-new-duration").value.trim();
  try {
    await invoke("bet_create", {
      duration: duration === "" ? null : Math.max(0, Math.round(Number(duration) || 0)),
      question: question.value,
      options: options.value
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    });
    question.value = "";
    options.value = "";
    status.textContent = "Bet ouvert et annoncé dans le chat";
  } catch (e) {
    status.textContent = `Erreur : ${e}`;
  }
}

// --- Démarrage ---
window.addEventListener("DOMContentLoaded", async () => {
    // Interrupteurs animés
    initSwitchAnimation();
  // Barre de titre personnalisée : boutons réduire / agrandir / fermer
  const appWindow = getCurrentWindow();
  $("#tb-min").addEventListener("click", () => void appWindow.minimize());
  $("#tb-max").addEventListener("click", () => void appWindow.toggleMaximize());
  $("#tb-close").addEventListener("click", () => void appWindow.close());

  // Barre de défilement : visible seulement pendant le défilement (voir styles.css)
  const scrollTimers = new WeakMap<Element, number>();
  window.addEventListener(
    "scroll",
    (e) => {
      const el = e.target instanceof Element ? e.target : document.documentElement;
      el.classList.add("scrolling");
      window.clearTimeout(scrollTimers.get(el));
      scrollTimers.set(
        el,
        window.setTimeout(() => el.classList.remove("scrolling"), 900),
      );
    },
    true,
  );

  // Effet élastique quand on défile trop fort en haut ou en bas de la page
  const appEl = $("#app");
  let bounceY = 0;
  let bounceTimer: number | undefined;
  window.addEventListener(
    "wheel",
    (e) => {
      const target = e.target as Element;
      if (e.ctrlKey || document.body.classList.contains("modal-open")) return;
      if (target.closest(".dd-menu, textarea, .chat-log, .table-wrap")) return;
      const root = $("#scroller");
      const atTop = root.scrollTop <= 0;
      const atBottom = root.scrollTop + root.clientHeight >= root.scrollHeight - 1;
      if (!((e.deltaY < 0 && atTop) || (e.deltaY > 0 && atBottom))) return;
      const push = Math.min(Math.abs(e.deltaY), 120) * 0.12;
      bounceY = Math.max(-28, Math.min(28, bounceY - Math.sign(e.deltaY) * push));
      appEl.style.transition = "none";
      appEl.style.transform = `translateY(${bounceY}px)`;
      window.clearTimeout(bounceTimer);
      bounceTimer = window.setTimeout(() => {
        bounceY = 0;
        appEl.style.transition = "transform 450ms cubic-bezier(0.22, 1.6, 0.36, 1)";
        appEl.style.transform = "translateY(0)";
      }, 90);
    },
    { passive: true },
  );
  appEl.addEventListener("transitionend", (e) => {
    if (e.target === appEl && e.propertyName === "transform" && bounceY === 0) {
      appEl.style.transition = "";
      appEl.style.transform = "";
    }
  });

    // Thème clair / sombre
    applyTheme(currentTheme());
    $("#theme-toggle").addEventListener("click", () => {
      const next: Theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      localStorage.setItem("theme", next);
      applyTheme(next);
  });

  // Insère les vues (src/views/) dans la page. Doit passer AVANT les écouteurs ci-dessous.
  $("#views").innerHTML = [
    connexionHtml,
    onglets,
    chat,
    commandes,
    messagesAuto,
    points,
    bets,
    baseDeDonnees,
    evenements,
    moderation,
    settings,
  ].join("\n");
  upgradeSelects($("#views"));

  initSubTabs($("#views"));
  initModalPanels($("#views"));
  initInfoPopovers($("#views"));

  betCardInit($("#bet-live"), {
    pointsName: () => pointsName,
    winLabel: (letter) => (armedAction === `win:${letter}` ? "Confirmer ?" : "Gagnante"),
    onWin: (letter) =>
      void armOrRun(`win:${letter}`, () => betAction("bet_resolve", { letter })),
  });

  pollsInit();
  deathcounterInit();
  steamInit();

  initOverlayEditor();

  // Boutons des cartes de connexion.
  for (const role of ROLES) {
    const card = $(`#card-${role}`);
    card.querySelector(".btn-login")!.addEventListener("click", () => startLogin(role));
    card.querySelector(".btn-cancel")!.addEventListener("click", () => disconnect(role));
  }

  // Onglets.
  $("#tab-chat").addEventListener("click", () => switchTab("chat"));
  $("#tab-commands").addEventListener("click", () => switchTab("commands"));
  $("#tab-auto").addEventListener("click", () => switchTab("auto"));
  $("#tab-points").addEventListener("click", () => switchTab("points"));
  $("#tab-events").addEventListener("click", () => switchTab("events"));
  $("#tab-database").addEventListener("click", () => switchTab("database"));

  // Envoi de messages.
  $("#send-btn").addEventListener("click", sendMessage);
  $("#send-input").addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") sendMessage();
  });

  // Commandes : interrupteur général et création.
  $<HTMLInputElement>("#bot-enabled").addEventListener("change", async (e) => {
    const checked = (e.target as HTMLInputElement).checked;
    try {
      await invoke("bot_set_enabled", { enabled: checked });
      $("#commands-status").textContent = checked ? "Bot activé" : "Bot désactivé";
    } catch (err) {
      $("#commands-status").textContent = `Erreur : ${err}`;
    }
  });
  $("#new-add").addEventListener("click", createCommand);

  // Messages automatiques.
  for (const id of ["#auto-only-live", "#auto-min-lines", "#auto-min-gap"]) {
    $(id).addEventListener("change", saveAutoSettings);
  }
  $<HTMLInputElement>("#auto-enabled").addEventListener("change", saveAutoSettings);
  $("#auto-new-add").addEventListener("click", createAuto);

  // Points.
  $("#points-save").addEventListener("click", savePointsSettings);
  $<HTMLInputElement>("#points-enabled").addEventListener("change", savePointsSettings);
  $("#viewers-refresh").addEventListener("click", loadViewers);
  $("#viewers-search").addEventListener("input", loadViewers);
  $("#viewers-sort").addEventListener("change", loadViewers);
  $("#pcmd-add").addEventListener("click", createPaidCommand);
  $("#events-save").addEventListener("click", saveEventSettings);
  $("#raid-save").addEventListener("click", saveRaidSettings);
  $("#send-save").addEventListener("click", saveSendLimits);
  $("#raid-test").addEventListener("click", testRaid);
  $("#links-save").addEventListener("click", saveLinkSettings);
  $("#links-domain-add").addEventListener("click", addLinkDomain);
  $("#links-enabled").addEventListener("change", saveLinkSettings); // l'interrupteur agit tout de suite
  $("#links-domain-new").addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") addLinkDomain();
  });
  $<HTMLInputElement>("#events-follow-enabled").addEventListener("change", saveEventSettings);
  $("#throne-save").addEventListener("click", () => saveThroneSettings());
  $("#throne-relay-save").addEventListener("click", () => saveThroneSettings("#throne-relay-status"));
  $<HTMLInputElement>("#throne-enabled").addEventListener("change", () => saveThroneSettings());
  $("#throne-test-conn").addEventListener("click", testThroneConnection);
  $("#throne-edit").addEventListener("click", () => {
    throneEditing = true;
    void refreshThroneToken();
  });
  $("#throne-test-msg").addEventListener("click", testThroneMessage);

  $("#tab-bets").addEventListener("click", () => switchTab("bets"));
  $("#tab-moderation").addEventListener("click", () => switchTab("moderation"));
  $("#tab-settings").addEventListener("click", () => switchTab("settings"));
  $("#bet-new-add").addEventListener("click", createBet);
  $("#bet-save").addEventListener("click", () => saveBetSettings("#bet-settings-status"));
  $("#bet-save-messages").addEventListener("click", () => saveBetSettings("#bet-messages-status"));
  $("#bet-reset-messages").addEventListener("click", resetBetMessages);
  $("#bet-close").addEventListener("click", () => betAction("bet_close"));
  $("#bet-cancel").addEventListener("click", () =>
    armOrRun("cancel", () => betAction("bet_cancel")),
  );

  $("#followers-resync").addEventListener("click", async () => {
    const status = $("#followers-status");
    status.textContent =
      "Import en cours… (la progression s'affiche dans le journal du bot, onglet Commandes)";
    try {
      const n = await invoke<number>("followers_resync");
      status.textContent = `${n} follower(s) lus. Les données déjà enregistrées n'ont pas été modifiées.`;
      await loadViewers();
    } catch (e) {
      status.textContent = `Erreur : ${e}`;
    }
  });

  $("#open-logs").addEventListener("click", async () => {
    try {
      await invoke("open_logs_folder");
    } catch (e) {
      $("#commands-status").textContent = `Erreur : ${e}`;
    }
  });

    // Boutons du compteur.
  const setCounter = (value: number) => {
    $("#counter-value").textContent = String(value);
  };
  $("#counter-minus").addEventListener("click", async () =>
    setCounter(await invoke<number>("bot_counter_adjust", { delta: -1 })),
  );
  $("#counter-plus").addEventListener("click", async () =>
    setCounter(await invoke<number>("bot_counter_adjust", { delta: 1 })),
  );
  $("#counter-reset").addEventListener("click", async () =>
    setCounter(await invoke<number>("bot_counter_reset")),
  );

  // Événements envoyés par Rust (on les écoute AVANT de restaurer les sessions).
  await listen<LoginInfo>("twitch-login-success", (event) => {
    const acc = event.payload;
    accounts[acc.role] = acc;
    pending[acc.role] = false;
    errors[acc.role] = undefined;
    render();
  });

  await listen<RoleError>("twitch-login-error", (event) => {
    const { role, message } = event.payload;
    pending[role] = false;
    errors[role] = message;
    render();
  });

  await listen<Role>("twitch-session-lost", (event) => {
    const role = event.payload;
    delete accounts[role];
    pending[role] = false;
    errors[role] = "Session expirée : reconnecte ce compte.";
    render();
  });

  await listen<string>("chat-status", (event) => {
    $("#chat-status").textContent = `Chat : ${event.payload}`;
  });

  await listen<ChatMessage>("chat-message", (event) => addChatLine(event.payload));
  await listen<string>("bot-log", (event) => addBotLog(event.payload));
  await listen<number>("bot-counter", (event) => {
    $("#counter-value").textContent = String(event.payload);
  });
  await listen<boolean>("bot-live", (event) => {
    $("#live-state").textContent = event.payload ? "en direct" : "hors ligne";
  });

  await listen<BetCardResolved>("bet-resolved", (event) => betCardResolved(event.payload));
  await listen<BetSnapshot | null>("bet-updated", (event) => renderBet(event.payload));

  // Restauration des sessions sauvegardées.
  const restored = await invoke<LoginInfo[]>("twitch_restore");
  for (const acc of restored) {
    accounts[acc.role] = acc;
  }

  $("#loading").hidden = true;
  $("#app").hidden = false;
  render();

  // Version affichée dans Paramètres + recherche de mise à jour au démarrage (après quelques secondes).
  const version = await getVersion();
  $("#app-version").textContent = version;
  $("#whats-new").addEventListener("click", () => showWhatsNew(version));
  $("#open-redeems").addEventListener("click", () => void invoke("redeems_toggle_window"));
  showWhatsNewIfUpdated(version);
  $("#update-check").addEventListener("click", () => void checkForUpdate(true));
  window.setTimeout(() => void checkForUpdate(false), 4000);
});