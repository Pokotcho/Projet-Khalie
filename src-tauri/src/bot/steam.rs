// Cadeaux Steam : quand un jeu disparaît de la liste de souhaits Steam de la streameuse pendant le
// direct, le bot remercie dans le chat (avec le nom du jeu quand Steam le donne).
//
// Steam ne dit pas « ce jeu a été offert » : on lit la liste de souhaits publique toutes les
// minutes (sans clé), on la compare à la lecture précédente et on annonce les jeux qui ont disparu.
// Un jeu disparaît de la liste quand il est acheté ou offert, mais aussi quand la streameuse le
// retire elle-même : le bot ne peut pas faire la différence, ni savoir qui a offert le jeu.
use std::collections::BTreeSet;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use super::{log, persist};
use crate::outbox::Outgoing;
use crate::twitch::Role;
use crate::AppState;

// Une lecture de la liste par minute.
const POLL: Duration = Duration::from_secs(60);
// Plus de jeux que ça disparus d'un coup : on ne remercie pas (nettoyage de la liste ou souci de Steam).
const MAX_GAMES: usize = 3;
// Quand Steam ne donne pas le nom du jeu.
const UNKNOWN_GAME: &str = "un jeu de la liste de souhaits";

// --- Réglages ---

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct SteamSettings {
    pub enabled: bool,        // remerciements actifs
    pub profile: String,      // ce qui a été collé : lien du profil, SteamID64 ou nom du profil
    pub steam_id: String,     // SteamID64 trouvé à partir du profil (rempli à l'enregistrement)
    pub reply_as: Role,       // compte qui écrit
    pub only_when_live: bool, // seulement quand le stream est en direct
    pub message: String,      // [jeu] est remplacé par le nom du jeu
}

impl Default for SteamSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            profile: String::new(),
            steam_id: String::new(),
            reply_as: Role::Bot,
            only_when_live: true,
            message: "Merci pour le cadeau Steam : [jeu] !".into(),
        }
    }
}

// --- Profil Steam ---

enum Profile {
    Id(String),    // SteamID64 : 17 chiffres
    Vanity(String), // nom personnalisé de l'adresse du profil
}

fn is_steam_id(s: &str) -> bool {
    s.len() == 17 && s.chars().all(|c| c.is_ascii_digit())
}

// Accepte le lien du profil (steamcommunity.com/profiles/… ou /id/…), le SteamID64 ou le nom du profil.
fn parse_profile(input: &str) -> Result<Profile, String> {
    let t = input.trim();
    if is_steam_id(t) {
        return Ok(Profile::Id(t.to_string()));
    }
    let key = "/profiles/";
    if let Some(pos) = t.find(key) {
        let id: String = t[pos + key.len()..]
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        return if is_steam_id(&id) {
            Ok(Profile::Id(id))
        } else {
            Err("Ce lien de profil Steam n'est pas valide.".into())
        };
    }
    let key = "/id/";
    let name = match t.find(key) {
        Some(pos) => t[pos + key.len()..]
            .split(['/', '?', '#'])
            .next()
            .unwrap_or(""),
        None => t,
    };
    let valid = (2..=32).contains(&name.chars().count())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if valid {
        Ok(Profile::Vanity(name.to_string()))
    } else {
        Err("Colle le lien de ton profil Steam (steamcommunity.com/id/… ou /profiles/…).".into())
    }
}

// Texte entre <tag> et </tag>.
fn extract_tag(body: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = body.find(&open)? + open.len();
    let end = body[start..].find(&close)? + start;
    Some(body[start..end].trim().to_string())
}

fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("Khalie")
        .build()
        .unwrap_or_default()
}

// Le SteamID64 du profil. Un nom de profil est résolu avec la page XML publique, sans clé.
async fn resolve_profile(client: &reqwest::Client, profile: &str) -> Result<String, String> {
    match parse_profile(profile)? {
        Profile::Id(id) => Ok(id),
        Profile::Vanity(name) => {
            let url = format!(
                "https://steamcommunity.com/id/{}/?xml=1",
                urlencoding::encode(&name)
            );
            let body = client
                .get(url)
                .send()
                .await
                .map_err(|e| format!("Steam injoignable : {e}"))?
                .text()
                .await
                .map_err(|e| format!("Réponse de Steam illisible : {e}"))?;
            extract_tag(&body, "steamID64")
                .filter(|id| is_steam_id(id))
                .ok_or_else(|| "Profil Steam introuvable : vérifie le lien.".to_string())
        }
    }
}

// --- Lecture de Steam ---

// Les identifiants des jeux de la liste de souhaits (publique). Une liste privée donne une liste vide.
async fn fetch_wishlist(
    client: &reqwest::Client,
    steam_id: &str,
) -> Result<BTreeSet<u64>, String> {
    let url = format!(
        "https://api.steampowered.com/IWishlistService/GetWishlist/v1/?steamid={steam_id}"
    );
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Steam injoignable : {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Steam a répondu {}", resp.status()));
    }
    let json: Value = resp
        .json()
        .await
        .map_err(|e| format!("Réponse de Steam illisible : {e}"))?;
    Ok(json["response"]["items"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item["appid"].as_u64())
                .collect::<BTreeSet<u64>>()
        })
        .unwrap_or_default())
}

// Le nom d'un jeu, d'après la fiche de la boutique Steam.
async fn fetch_name(client: &reqwest::Client, appid: u64) -> Option<String> {
    let url = format!(
        "https://store.steampowered.com/api/appdetails?appids={appid}&filters=basic&l=french"
    );
    let json: Value = client.get(url).send().await.ok()?.json().await.ok()?;
    let entry = &json[appid.to_string().as_str()];
    if !entry["success"].as_bool()? {
        return None;
    }
    entry["data"]["name"]
        .as_str()
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
}

// --- Message ---

fn build_message(template: &str, games: &[String]) -> String {
    let list = if games.is_empty() {
        UNKNOWN_GAME.to_string()
    } else {
        games.join(", ")
    };
    template.replace("[jeu]", &list).chars().take(500).collect()
}

fn queue(app: &AppHandle, role: Role, text: String) -> Result<(), ()> {
    let state = app.state::<AppState>();
    state
        .outbox
        .try_send(Outgoing {
            role,
            text,
            queued_at: Instant::now(),
            urgent: false,
        })
        .map_err(|_| ())
}

async fn announce(
    app: &AppHandle,
    client: &reqwest::Client,
    settings: &SteamSettings,
    removed: &[u64],
) {
    let mut names = Vec::new();
    for appid in removed {
        if let Some(name) = fetch_name(client, *appid).await {
            names.push(name);
        }
    }
    let shown = if names.is_empty() {
        removed
            .iter()
            .map(|id| id.to_string())
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        names.join(", ")
    };
    log(app, format!("Liste de souhaits Steam : jeu retiré ({shown})"));
    match queue(app, settings.reply_as, build_message(&settings.message, &names)) {
        Ok(()) => log(app, "Message de remerciement Steam envoyé"),
        Err(()) => log(app, "Message de remerciement Steam abandonné : file d'envoi pleine"),
    }
}

// --- Surveillance ---

// Tâche de fond : lit la liste toutes les minutes. La première lecture d'une période (début du
// direct, premier lancement) sert seulement de point de départ : rien n'est annoncé.
pub async fn watch_loop(app: AppHandle) {
    let client = http_client();
    let mut known: Option<(String, BTreeSet<u64>)> = None;
    let mut last_error = String::new();

    loop {
        tokio::time::sleep(POLL).await;
        let (settings, live) = {
            let state = app.state::<AppState>();
            let s = state.bot.config.read().unwrap().steam.clone();
            (s, state.bot.live.load(Ordering::Relaxed))
        };
        if !settings.enabled
            || settings.steam_id.is_empty()
            || (settings.only_when_live && !live)
        {
            known = None;
            continue;
        }

        let current = match fetch_wishlist(&client, &settings.steam_id).await {
            Ok(list) => {
                if !last_error.is_empty() {
                    log(&app, "Liste de souhaits Steam : connexion rétablie");
                    last_error.clear();
                }
                list
            }
            Err(e) => {
                // On ne répète pas la même erreur dans le journal.
                if e != last_error {
                    log(&app, format!("Liste de souhaits Steam : {e}"));
                    last_error = e;
                }
                continue;
            }
        };

        if let Some((id, before)) = &known {
            if *id == settings.steam_id {
                let removed: Vec<u64> = before.difference(&current).copied().collect();
                if removed.len() > MAX_GAMES {
                    log(
                        &app,
                        format!(
                            "Liste de souhaits Steam : {} jeux retirés d'un coup, pas de message",
                            removed.len()
                        ),
                    );
                } else if !removed.is_empty() {
                    announce(&app, &client, &settings, &removed).await;
                }
            }
        }
        known = Some((settings.steam_id.clone(), current));
    }
}

// --- Commandes appelées par l'interface ---

// Enregistre les réglages. Le profil est vérifié tout de suite (profil trouvé, liste lisible) ;
// le texte renvoyé s'affiche à côté du bouton.
#[tauri::command]
pub async fn bot_steam_save(app: AppHandle, settings: SteamSettings) -> Result<String, String> {
    let message = settings.message.trim().to_string();
    if message.is_empty() || message.chars().count() > 500 {
        return Err("Le message doit faire entre 1 et 500 caractères.".into());
    }
    let profile = settings.profile.trim().to_string();
    if profile.chars().count() > 200 {
        return Err("Le lien du profil est trop long.".into());
    }

    let mut steam_id = String::new();
    let mut report = "Enregistré".to_string();
    if profile.is_empty() {
        if settings.enabled {
            return Err("Colle d'abord le lien de ton profil Steam.".into());
        }
    } else {
        let client = http_client();
        steam_id = resolve_profile(&client, &profile).await?;
        let list = fetch_wishlist(&client, &steam_id).await?;
        report = if list.is_empty() {
            "Enregistré, mais la liste est vide ou privée : mets-la en public dans Steam".to_string()
        } else {
            format!("Enregistré : {} jeux lus dans la liste de souhaits", list.len())
        };
    }

    {
        let state = app.state::<AppState>();
        state.bot.config.write().unwrap().steam = SteamSettings {
            enabled: settings.enabled,
            profile,
            steam_id,
            reply_as: settings.reply_as,
            only_when_live: settings.only_when_live,
            message,
        };
    }
    persist(&app)?;
    Ok(report)
}

// Envoie dans le chat un message d'exemple, avec les réglages enregistrés.
#[tauri::command]
pub fn steam_test_message(app: AppHandle) -> Result<(), String> {
    let settings = app.state::<AppState>().bot.config.read().unwrap().steam.clone();
    queue(
        &app,
        settings.reply_as,
        build_message(&settings.message, &["Hades".to_string()]),
    )
    .map_err(|_| "File d'envoi pleine : réessaie dans un instant.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id_of(p: Result<Profile, String>) -> String {
        match p {
            Ok(Profile::Id(id)) => format!("id:{id}"),
            Ok(Profile::Vanity(n)) => format!("vanity:{n}"),
            Err(e) => format!("err:{e}"),
        }
    }

    #[test]
    fn profil() {
        assert_eq!(id_of(parse_profile("76561198000000001")), "id:76561198000000001");
        assert_eq!(
            id_of(parse_profile("https://steamcommunity.com/profiles/76561198000000001/")),
            "id:76561198000000001"
        );
        assert_eq!(
            id_of(parse_profile("https://steamcommunity.com/id/layka_vt/")),
            "vanity:layka_vt"
        );
        assert_eq!(
            id_of(parse_profile("steamcommunity.com/id/layka-vt?l=french")),
            "vanity:layka-vt"
        );
        assert_eq!(id_of(parse_profile("layka_vt")), "vanity:layka_vt");
        assert!(id_of(parse_profile("")).starts_with("err:"));
        assert!(id_of(parse_profile("pas un profil !")).starts_with("err:"));
        assert!(id_of(parse_profile("https://steamcommunity.com/profiles/12/")).starts_with("err:"));
    }

    #[test]
    fn balise() {
        let xml = "<profile><steamID64>76561198000000001</steamID64><steamID><![CDATA[x]]></steamID></profile>";
        assert_eq!(extract_tag(xml, "steamID64").as_deref(), Some("76561198000000001"));
        assert_eq!(extract_tag("<error><![CDATA[x]]></error>", "steamID64"), None);
    }

    #[test]
    fn message() {
        let t = "Merci pour le cadeau Steam : [jeu] !";
        assert_eq!(build_message(t, &["Hades".into()]), "Merci pour le cadeau Steam : Hades !");
        assert_eq!(
            build_message(t, &["Hades".into(), "Celeste".into()]),
            "Merci pour le cadeau Steam : Hades, Celeste !"
        );
        assert_eq!(
            build_message(t, &[]),
            "Merci pour le cadeau Steam : un jeu de la liste de souhaits !"
        );
        let long = "x".repeat(600);
        assert_eq!(build_message(&long, &[]).chars().count(), 500);
    }
}
