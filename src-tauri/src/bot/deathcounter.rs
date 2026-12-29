// Overlay OBS du deathcounter : une page à part (un simple texte), servie par le même petit serveur
// local que l'overlay des paris et des sondages.
// Dans OBS : « Source navigateur » avec l'adresse http://127.0.0.1:PORT/deathcounter
// La page demande la valeur du compteur deux fois par seconde ; les réglages (texte, couleur,
// taille, contour) sont renvoyés avec chaque valeur, donc un changement dans l'application se voit
// tout de suite dans OBS, sans recharger la source.
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::persist;
use crate::AppState;

// La page est incluse dans le programme.
pub const PAGE: &str = include_str!("deathcounter.html");

// Apparence du texte affiché dans OBS.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct DeathCounterSettings {
    pub text: String,   // texte affiché ; [compteur] est remplacé par la valeur
    pub color: String,  // couleur du texte, au format #RRGGBB
    pub size: u32,      // taille du texte, en pixels
    pub outline: bool,  // contour sombre autour des lettres (lisible sur n'importe quel fond)
}

impl Default for DeathCounterSettings {
    fn default() -> Self {
        Self {
            text: "Morts : [compteur]".into(),
            color: "#FFFFFF".into(),
            size: 64,
            outline: true,
        }
    }
}

// "#RRGGBB" uniquement.
fn is_hex(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

// Vérifie les réglages et renvoie la version propre.
fn validate(mut s: DeathCounterSettings) -> Result<DeathCounterSettings, String> {
    s.text = s.text.trim().to_string();
    if s.text.is_empty() || s.text.chars().count() > 100 {
        return Err("Le texte doit faire entre 1 et 100 caractères.".into());
    }
    if !(16..=400).contains(&s.size) {
        return Err("La taille doit être comprise entre 16 et 400 pixels.".into());
    }
    if !is_hex(&s.color) {
        return Err(format!(
            "« {} » n'est pas une couleur valide (format #RRGGBB).",
            s.color
        ));
    }
    s.color = s.color.to_uppercase();
    Ok(s)
}

// Ce que demande la page d'OBS : la valeur du compteur et l'apparence du texte.
pub fn state_json(app: &AppHandle) -> String {
    let state = app.state::<AppState>();
    let config = state.bot.config.read().unwrap();
    serde_json::json!({
        "value": config.counter,
        "settings": &config.deathcounter,
    })
    .to_string()
}

// --- Commandes appelées par l'interface ---

#[tauri::command]
pub fn bot_deathcounter_set_settings(
    app: AppHandle,
    settings: DeathCounterSettings,
) -> Result<(), String> {
    let cleaned = validate(settings)?;
    {
        let state = app.state::<AppState>();
        state.bot.config.write().unwrap().deathcounter = cleaned;
    }
    persist(&app)
}

// Réglages d'origine, pour un bouton « Valeurs par défaut » (rien n'est enregistré).
#[tauri::command]
pub fn bot_deathcounter_default_settings() -> DeathCounterSettings {
    DeathCounterSettings::default()
}

// Adresse à coller dans la source navigateur d'OBS (même port que l'overlay des paris).
#[tauri::command]
pub fn deathcounter_url(app: AppHandle) -> String {
    let port = app
        .state::<AppState>()
        .bot
        .config
        .read()
        .unwrap()
        .overlay
        .port;
    format!("http://127.0.0.1:{port}/deathcounter")
}
