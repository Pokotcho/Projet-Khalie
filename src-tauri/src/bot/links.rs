// Filtre des liens : un message qui contient un lien vers un site hors liste blanche est
// supprimé et son auteur reçoit un timeout (avec le compte du streamer, qui modère sa chaîne).
// Streamer, bot, modérateurs et VIP (réglable) sont exemptés, ainsi que les viewers autorisés
// par !permit pendant quelques instants.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use super::{log, Command, LinkSettings};
use crate::outbox::Outgoing;
use crate::twitch::api;
use crate::twitch::chat::ChatMessage;
use crate::twitch::Role;
use crate::AppState;

// ---------------------------------------------------------------------------
// Détection des liens (fonctions pures)
// ---------------------------------------------------------------------------

// Terminaisons reconnues pour une adresse écrite sans « http:// » ni « www. ».
// Volontairement limitée : « ok.merci » ou « stop.it » ne doivent pas être pris pour des liens.
const COMMON_TLDS: &[&str] = &[
    "com", "fr", "net", "org", "io", "tv", "gg", "ly", "co", "de", "uk", "eu", "info", "xyz",
    "app", "dev", "ru", "cn", "ch", "es", "nl", "ca", "jp", "br", "pl", "be", "cc", "ws", "ai",
    "gl", "link", "live", "site", "online", "store", "shop", "tech", "club", "fun", "top",
    "icu", "vip", "biz", "mobi", "cloud", "page", "click", "one", "wtf", "tk", "gq", "ml", "ga",
    "cf", "sh", "im", "ink", "pw", "men", "win", "bet", "stream", "tube", "video", "media",
    "social", "chat", "gift", "gifts", "cam", "sex", "porn", "xxx", "adult", "casino", "poker",
    "bid", "loan", "work", "party", "trade", "download", "review", "science", "space",
    "website", "today", "world", "life", "news",
];

// Un nom de domaine : au moins deux parties, lettres/chiffres/tirets, terminaison alphabétique.
fn is_valid_host(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    let label_ok = |l: &&str| {
        !l.is_empty()
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    };
    if !labels.iter().all(label_ok) {
        return false;
    }
    let tld = labels[labels.len() - 1];
    tld.len() >= 2 && tld.chars().all(|c| c.is_ascii_alphabetic())
}

// Le nom de domaine contenu dans un mot du message, si ce mot est un lien.
fn host_of(token: &str) -> Option<String> {
    let lower = token.to_lowercase();

    // Avec « schéma:// » (http, https, ftp…) : c'est un lien, quoi qu'il y ait derrière.
    let (rest, has_scheme) = match lower.find("://") {
        Some(i) => (&lower[i + 3..], true),
        None => (lower.as_str(), false),
    };
    // Sans schéma, « nom@site.com » est une adresse e-mail ou une mention : on ignore.
    if !has_scheme && rest.contains('@') {
        return None;
    }

    let end = rest.find(['/', '?', '#', '\\']).unwrap_or(rest.len());
    let mut host = &rest[..end];

    // « https://twitch.tv@autre.com » mène à autre.com : on garde ce qui suit le dernier @.
    if let Some(i) = host.rfind('@') {
        host = &host[i + 1..];
    }
    // Port éventuel.
    if let Some(i) = host.rfind(':') {
        if host[i + 1..].chars().all(|c| c.is_ascii_digit()) {
            host = &host[..i];
        }
    }
    let host = host.trim_matches('.');
    if host.is_empty() {
        return None;
    }

    if has_scheme {
        return Some(host.to_string());
    }
    if !is_valid_host(host) {
        return None;
    }
    let tld = host.rsplit('.').next().unwrap_or("");
    if host.starts_with("www.") || COMMON_TLDS.contains(&tld) {
        Some(host.to_string())
    } else {
        None
    }
}

// Les noms de domaine de tous les liens d'un message.
pub fn find_links(text: &str) -> Vec<String> {
    const EDGES: &[char] = &[
        '(', ')', '[', ']', '{', '}', '<', '>', '"', '\'', ',', ';', '!', '?', '*', '«', '»',
    ];
    text.split_whitespace()
        .filter_map(|word| host_of(word.trim_matches(|c| c == '.' || EDGES.contains(&c))))
        .collect()
}

// Met un nom de site sous sa forme de liste blanche : « https://www.YouTube.com/x » devient « youtube.com ».
pub fn normalize_domain(input: &str) -> Result<String, String> {
    let lower = input.trim().to_lowercase();
    let after_scheme = match lower.find("://") {
        Some(i) => &lower[i + 3..],
        None => lower.as_str(),
    };
    let end = after_scheme
        .find(['/', '?', '#', '\\'])
        .unwrap_or(after_scheme.len());
    let host = after_scheme[..end].trim_matches('.');
    let host = host.strip_prefix("www.").unwrap_or(host);

    if is_valid_host(host) {
        Ok(host.to_string())
    } else {
        Err("Indique un nom de site comme exemple.com (sans espaces).".into())
    }
}

// Un site de la liste blanche couvre ses sous-domaines : « youtube.com » autorise « www.youtube.com »
// mais pas « faux-youtube.com ».
pub fn is_allowed(host: &str, domains: &[String]) -> bool {
    domains
        .iter()
        .any(|d| host == d || host.ends_with(&format!(".{d}")))
}

// Les liens d'un message qui ne sont pas dans la liste blanche (sans doublons).
pub fn blocked_hosts(text: &str, domains: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for host in find_links(text) {
        if !is_allowed(&host, domains) && !out.contains(&host) {
            out.push(host);
        }
    }
    out
}

// Exemption : streamer, modérateurs et VIP (si réglé), ou viewer autorisé par !permit.
// Le bot est déjà écarté en amont. Les abonnés ne sont pas exemptés pour l'instant.
pub fn is_exempt(
    is_streamer: bool,
    is_moderator: bool,
    is_vip: bool,
    exempt_moderators: bool,
    exempt_vips: bool,
    permitted: bool,
) -> bool {
    is_streamer || permitted || (is_moderator && exempt_moderators) || (is_vip && exempt_vips)
}

// Remplace [@pseudo] et [pseudo] en un seul passage : le texte d'un viewer n'est jamais interprété.
fn fill(template: &str, fields: &[(&str, String)]) -> String {
    let mut out = String::new();
    let mut rest = template;
    'outer: while !rest.is_empty() {
        for (key, value) in fields {
            if let Some(after) = rest.strip_prefix(*key) {
                out.push_str(value);
                rest = after;
                continue 'outer;
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    out
}

// ---------------------------------------------------------------------------
// Mémoires de courte durée (fonctions pures, testées)
// ---------------------------------------------------------------------------

// Viewers autorisés par !permit : pseudo (minuscules) -> fin de l'autorisation.
type Permits = HashMap<String, Instant>;

fn grant_permit(permits: &mut Permits, login: &str, now: Instant, secs: u32) {
    permits.retain(|_, until| *until > now); // nettoyage
    permits.insert(
        login.to_lowercase(),
        now + Duration::from_secs(u64::from(secs)),
    );
}

fn has_permit(permits: &Permits, login: &str, now: Instant) -> bool {
    permits
        .get(&login.to_lowercase())
        .is_some_and(|until| *until > now)
}

// Un avertissement par viewer et par minute au plus (le timeout, lui, s'applique à chaque lien).
const WARN_EVERY: Duration = Duration::from_secs(60);

fn should_warn(warned: &mut HashMap<String, Instant>, login: &str, now: Instant) -> bool {
    warned.retain(|_, at| now.duration_since(*at) < WARN_EVERY); // nettoyage
    let key = login.to_lowercase();
    if warned.contains_key(&key) {
        return false;
    }
    warned.insert(key, now);
    true
}

// Twitch peut livrer deux fois le même message : on retient les derniers identifiés comme sanctionnés.
fn already_handled(seen: &mut VecDeque<String>, message_id: &str) -> bool {
    if seen.iter().any(|id| id == message_id) {
        return true;
    }
    seen.push_back(message_id.to_string());
    if seen.len() > 50 {
        seen.pop_front();
    }
    false
}

static PERMITS: Mutex<Option<Permits>> = Mutex::new(None);
static WARNED: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);
static HANDLED: Mutex<Option<VecDeque<String>>> = Mutex::new(None);

// ---------------------------------------------------------------------------
// Branchement sur le chat
// ---------------------------------------------------------------------------

// Quelle liste blanche s'applique à ce message ? Aujourd'hui une seule, pour tout le monde.
// (Une liste distincte pour les abonnés se brancherait ici, sans toucher au reste.)
fn whitelist_for<'a>(settings: &'a LinkSettings, _msg: &ChatMessage) -> &'a [String] {
    &settings.allowed_domains
}

fn who(msg: &ChatMessage) -> &str {
    if msg.display_name.is_empty() {
        &msg.login
    } else {
        &msg.display_name
    }
}

// Appelée pour chaque message du chat. Renvoie true si le message a été sanctionné
// (le bot ne doit alors plus rien en faire).
pub async fn moderate(app: &AppHandle, msg: &ChatMessage) -> bool {
    let (settings, streamer, client) = {
        let state = app.state::<AppState>();
        let s = state.bot.config.read().unwrap().links.clone();
        let st = state.session(Role::Streamer);
        let c = state.bot.client.clone();
        (s, st, c)
    };
    if !settings.enabled || msg.from_streamer {
        return false;
    }

    let now = Instant::now();
    let permitted = {
        let guard = PERMITS.lock().unwrap();
        guard
            .as_ref()
            .is_some_and(|p| has_permit(p, &msg.login, now))
    };
    if is_exempt(
        msg.from_streamer,
        msg.is_moderator,
        msg.is_vip,
        settings.exempt_moderators,
        settings.exempt_vips,
        permitted,
    ) {
        return false;
    }

    let blocked = blocked_hosts(&msg.text, whitelist_for(&settings, msg));
    if blocked.is_empty() {
        return false;
    }

    // Même message reçu deux fois : déjà traité.
    let duplicate = {
        let mut guard = HANDLED.lock().unwrap();
        already_handled(guard.get_or_insert_with(VecDeque::new), &msg.message_id)
    };
    if duplicate {
        return true;
    }

    let Some(streamer) = streamer else {
        log(app, "Liens : le compte du streamer n'est pas connecté, message laissé");
        return false;
    };

    // 1. Le message disparaît du chat.
    if let Err(e) = api::delete_chat_message(&client, &streamer, &msg.message_id).await {
        log(app, format!("Liens : suppression impossible : {e}"));
    }
    // 2. L'auteur reçoit un timeout (même si l'avertissement est désactivé).
    match api::timeout_user(
        &client,
        &streamer,
        &msg.user_id,
        settings.timeout_secs,
        "Lien non autorisé",
    )
    .await
    {
        Ok(()) => log(
            app,
            format!(
                "Lien bloqué ({}) : message de {} supprimé, timeout {} s",
                blocked.join(", "),
                who(msg),
                settings.timeout_secs
            ),
        ),
        Err(e) => log(
            app,
            format!("Liens : timeout de {} impossible : {e}", who(msg)),
        ),
    }

    // 3. Avertissement dans le chat, s'il est activé (un par viewer et par minute au plus).
    if settings.warn_enabled {
        let send = {
            let mut guard = WARNED.lock().unwrap();
            should_warn(guard.get_or_insert_with(HashMap::new), &msg.login, now)
        };
        if send {
            let text: String = fill(
                &settings.warn_message,
                &[
                    ("[@pseudo]", format!("@{}", who(msg))),
                    ("[pseudo]", who(msg).to_string()),
                ],
            )
            .chars()
            .take(500)
            .collect();
            let queued = {
                let state = app.state::<AppState>();
                let r = state.outbox.try_send(Outgoing {
                    role: settings.warn_reply_as,
                    text,
                    queued_at: Instant::now(),
                    urgent: false,
                });
                r
            };
            if queued.is_err() {
                log(app, "Liens : avertissement abandonné, file d'envoi pleine");
            }
        }
    }
    true
}

// !permit @pseudo : autorise ce viewer à poster des liens pendant la durée réglée.
pub fn permit(app: &AppHandle, command: &Command, msg: &ChatMessage, args: &str) {
    let target = args
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim_start_matches('@')
        .to_lowercase();
    let valid = !target.is_empty()
        && target.len() <= 25
        && target.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !valid {
        log(app, format!("!{} : indique un pseudo (!{} @pseudo)", command.name, command.name));
        return;
    }

    let secs = {
        let state = app.state::<AppState>();
        let s = state.bot.config.read().unwrap().links.permit_secs;
        s
    };
    {
        let mut guard = PERMITS.lock().unwrap();
        grant_permit(guard.get_or_insert_with(HashMap::new), &target, Instant::now(), secs);
    }
    log(
        app,
        format!("{} autorise {target} à poster des liens pendant {secs} s", who(msg)),
    );
}

// Bouton « Ajouter » de la liste blanche : renvoie le nom de site mis en forme, ou une erreur.
#[tauri::command]
pub fn links_normalize_domain(input: String) -> Result<String, String> {
    normalize_domain(&input)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn doms(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn finds_links_in_all_forms() {
        assert_eq!(find_links("regarde https://exemple.com/page ici"), ["exemple.com"]);
        assert_eq!(find_links("go www.exemple.fr"), ["www.exemple.fr"]);
        assert_eq!(find_links("go exemple.com/x?y=1"), ["exemple.com"]);
        assert_eq!(find_links("(https://exemple.com)."), ["exemple.com"]);
        assert_eq!(find_links("HTTP://EXEMPLE.COM"), ["exemple.com"]);
        assert_eq!(find_links("regarde:https://exemple.com"), ["exemple.com"]);
        assert_eq!(find_links("http://exemple.com:8080/a"), ["exemple.com"]);
        assert_eq!(find_links("voici twitch.tv."), ["twitch.tv"]);
        assert_eq!(find_links("ftp://exemple.com"), ["exemple.com"]);
        assert_eq!(find_links("lien : exemple.com, et (www.autre.fr)!"), ["exemple.com", "www.autre.fr"]);
        assert_eq!(find_links("<https://exemple.com/a>"), ["exemple.com"]);
        assert_eq!(find_links("https://exemple.com..."), ["exemple.com"]);
    }

    #[test]
    fn userinfo_trick_uses_real_host() {
        assert_eq!(find_links("https://twitch.tv@evil.com/x"), ["evil.com"]);
        assert_eq!(find_links("https://twitch.tv:pass@evil.com"), ["evil.com"]);
    }

    #[test]
    fn ignores_ordinary_text() {
        for text in [
            "salut tout le monde",
            "ok.merci",
            "stop.it",
            "3.5 points",
            "1.2.3.4",
            "version 2.0",
            "lol...",
            "bonjour.",
            "fichier.exe",
            "!discord",
            "@pseudo.com",
            "moi@gmail.com",
            "c'est la fin.Je reviens",
        ] {
            assert!(find_links(text).is_empty(), "faux positif : {text}");
        }
    }

    #[test]
    fn bare_domains_need_a_known_tld() {
        assert_eq!(find_links("exemple.com"), ["exemple.com"]);
        assert_eq!(find_links("clips.twitch.tv/abc"), ["clips.twitch.tv"]);
        assert!(find_links("exemple.zzzz").is_empty());
        // Avec www., n'importe quelle terminaison alphabétique compte.
        assert_eq!(find_links("www.exemple.zzzz"), ["www.exemple.zzzz"]);
    }

    #[test]
    fn whitelist_covers_subdomains_only() {
        let d = doms(&["twitch.tv", "youtube.com"]);
        assert!(is_allowed("twitch.tv", &d));
        assert!(is_allowed("clips.twitch.tv", &d));
        assert!(is_allowed("www.youtube.com", &d));
        assert!(!is_allowed("nottwitch.tv", &d));
        assert!(!is_allowed("twitch.tv.evil.com", &d));
        assert!(!is_allowed("faux-youtube.com", &d));
        assert!(!is_allowed("youtube.com.evil.com", &d));
    }

    #[test]
    fn blocked_hosts_filters_and_dedupes() {
        let d = doms(&["twitch.tv", "youtube.com"]);
        assert!(blocked_hosts("https://twitch.tv/x et youtu.be", &d) == ["youtu.be"]);
        assert_eq!(
            blocked_hosts("a.com b.com a.com https://www.youtube.com/watch", &d),
            ["a.com", "b.com"]
        );
        assert!(blocked_hosts("rien à signaler", &d).is_empty());
        assert!(blocked_hosts("https://twitch.tv@evil.com", &d) == ["evil.com"]);
    }

    #[test]
    fn normalize_domain_cleans_input() {
        assert_eq!(normalize_domain("YouTube.com").unwrap(), "youtube.com");
        assert_eq!(normalize_domain(" https://www.twitch.tv/layka ").unwrap(), "twitch.tv");
        assert_eq!(normalize_domain("www.exemple.fr/").unwrap(), "exemple.fr");
        assert!(normalize_domain("").is_err());
        assert!(normalize_domain("pas un site").is_err());
        assert!(normalize_domain("exemple").is_err());
        assert!(normalize_domain("exemple.c").is_err());
        assert!(normalize_domain("-a.com").is_err());
    }

    #[test]
    fn exemptions() {
        // (streamer, mod, vip, exempt_mod, exempt_vip, permit)
        assert!(is_exempt(true, false, false, false, false, false));
        assert!(is_exempt(false, true, false, true, false, false));
        assert!(!is_exempt(false, true, false, false, false, false));
        assert!(is_exempt(false, false, true, false, true, false));
        assert!(!is_exempt(false, false, true, true, false, false));
        assert!(is_exempt(false, false, false, false, false, true));
        assert!(!is_exempt(false, false, false, true, true, false));
    }

    #[test]
    fn permit_lasts_then_expires() {
        let now = Instant::now();
        let mut p = Permits::new();
        assert!(!has_permit(&p, "Alice", now));
        grant_permit(&mut p, "Alice", now, 60);
        assert!(has_permit(&p, "alice", now + Duration::from_secs(59)));
        assert!(!has_permit(&p, "alice", now + Duration::from_secs(60)));
        assert!(!has_permit(&p, "bob", now));
        // Un nouvel octroi nettoie les expirés.
        grant_permit(&mut p, "bob", now + Duration::from_secs(120), 10);
        assert!(!p.contains_key("alice"));
    }

    #[test]
    fn warning_is_throttled_per_user() {
        let now = Instant::now();
        let mut w = HashMap::new();
        assert!(should_warn(&mut w, "Alice", now));
        assert!(!should_warn(&mut w, "alice", now + Duration::from_secs(10)));
        assert!(should_warn(&mut w, "bob", now + Duration::from_secs(10)));
        assert!(should_warn(&mut w, "alice", now + Duration::from_secs(61)));
    }

    #[test]
    fn duplicates_and_memory_bound() {
        let mut seen = VecDeque::new();
        assert!(!already_handled(&mut seen, "m1"));
        assert!(already_handled(&mut seen, "m1"));
        for i in 0..60 {
            already_handled(&mut seen, &format!("x{i}"));
        }
        assert!(seen.len() <= 50);
        assert!(!already_handled(&mut seen, "m1")); // sorti de la mémoire
    }

    #[test]
    fn fill_is_single_pass() {
        let out = fill(
            "[@pseudo] pas de liens",
            &[("[@pseudo]", "@[pseudo]".to_string()), ("[pseudo]", "X".to_string())],
        );
        assert_eq!(out, "@[pseudo] pas de liens");
    }
}
