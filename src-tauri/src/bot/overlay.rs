// Overlay OBS : un petit serveur local (127.0.0.1, donc visible seulement depuis cet ordinateur)
// qui sert la page de l'overlay et l'état du bet.
// Dans OBS : « Source navigateur » avec l'adresse http://127.0.0.1:PORT/overlay (1920 x 1080).
// La page demande l'état deux fois par seconde ; les réglages (couleurs, position, durée,
// courbe) sont renvoyés avec chaque état, donc un changement dans l'application se voit tout de
// suite dans OBS, sans recharger la source.
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::{log, persist};
use crate::AppState;
use crate::db::{BetOutcome, BetSnapshot};

// La page de l'overlay est incluse dans le programme.
const PAGE: &str = include_str!("overlay.html");

// --- Réglages ---

// Courbe de l'animation d'entrée (les trois choix de l'éditeur).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Curve {
    Bounce,     // « Rebond doux »
    Linear,     // « Linéaire »
    Accelerate, // « Accélération »
}

// Apparence de l'overlay. La page a exactement la taille du bloc : on le place et on le
// redimensionne dans OBS (la source navigateur fait la taille du bloc).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct OverlaySettings {
    pub port: u16,       // port du serveur local (changement pris en compte au redémarrage)
    pub width: u32,      // largeur de référence du bloc, en pixels (plus large = texte plus petit)
    pub enter_secs: f64, // durée de l'animation d'entrée (0 à 3 s)
    pub curve: Curve,    // courbe de cette animation
    pub hide_after_secs: u32, // le résultat reste affiché ce temps après la fin (0 = jusqu'au prochain bet)
    pub hide_closed_secs: u32, // à la fin des votes, l'overlay reste ce temps puis disparaît jusqu'au résultat (0 = tout de suite)
    pub bar_colors: Vec<String>, // couleur de chaque réponse (A, B, C…), au format #RRGGBB
    pub bg_color: String,     // fond du bloc
    pub bg_opacity: u32,      // opacité du fond, de 0 à 100
    pub text_color: String,   // texte
    pub track_color: String,  // rail derrière les barres
    pub show_odds: bool,      // afficher les cotes
    pub effects: bool, // confettis et secousses
}

impl Default for OverlaySettings {
    fn default() -> Self {
        Self {
            port: 47821,
            width: 640,
            enter_secs: 0.6,
            curve: Curve::Bounce,
            hide_after_secs: 20,
            hide_closed_secs: 5,
            bar_colors: [
                "#B79CFF", "#D9BC8A", "#7FE0A0", "#8EC9FF", "#FF8A8A", "#E6E1F2",
            ]
            .iter()
            .map(|c| c.to_string())
            .collect(),
            bg_color: "#130B24".into(),
            bg_opacity: 88,
            text_color: "#EFEDF6".into(),
            track_color: "#2A1D4D".into(),
            show_odds: true,
            effects: true,
        }
    }
}

// "#RRGGBB" uniquement.
fn is_hex(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

// Vérifie les réglages et renvoie la version propre (couleurs en majuscules).
fn validate(mut s: OverlaySettings) -> Result<OverlaySettings, String> {
    if s.port < 1024 {
        return Err("Le port doit être compris entre 1024 et 65535.".into());
    }
    if !(320..=1200).contains(&s.width) {
        return Err("La largeur doit être comprise entre 320 et 1200.".into());
    }
    if !s.enter_secs.is_finite() || !(0.0..=3.0).contains(&s.enter_secs) {
        return Err("La durée d'entrée doit être comprise entre 0 et 3 secondes.".into());
    }
    if s.hide_after_secs > 600 {
        return Err(
            "Le temps d'affichage du résultat doit être compris entre 0 et 600 secondes.".into(),
        );
    }
    if s.hide_closed_secs > 600 {
        return Err(
            "Le temps d'affichage après la fin des votes doit être compris entre 0 et 600 secondes.".into(),
        );
    }
    if s.bg_opacity > 100 {
        return Err("L'opacité du fond doit être comprise entre 0 et 100.".into());
    }
    if s.bar_colors.is_empty() || s.bar_colors.len() > 6 {
        return Err("Il faut entre 1 et 6 couleurs de barres.".into());
    }
    for c in s
        .bar_colors
        .iter()
        .chain([&s.bg_color, &s.text_color, &s.track_color])
    {
        if !is_hex(c) {
            return Err(format!(
                "« {c} » n'est pas une couleur valide (format #RRGGBB)."
            ));
        }
    }
    for c in s.bar_colors.iter_mut() {
        *c = c.to_uppercase();
    }
    s.bg_color = s.bg_color.to_uppercase();
    s.text_color = s.text_color.to_uppercase();
    s.track_color = s.track_color.to_uppercase();
    Ok(s)
}

// --- État du bet vu par l'overlay ---

#[derive(Default)]
struct Inner {
    rev: u64,                      // augmente à chaque changement du bet
    snapshot: Option<BetSnapshot>, // dernier état connu
    ended_at: Option<Instant>,     // moment où le bet s'est terminé (pendant cette exécution)
    closed_at: Option<Instant>,    // moment où les votes se sont terminés (bet en attente du gagnant)
    kind: String,      // "bet" ou "poll" : ce que montre l'overlay
    winning: Vec<i64>, // sondage terminé : réponse(s) en tête
    outcome: Option<(i64, BetOutcome)>, // résultat du dernier bet résolu (id du bet, gagnants)
}

pub struct Runtime {
    inner: Mutex<Inner>,
}

impl Runtime {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner::default()),
        }
    }
}

// Garde les gagnants du bet qui vient d'être résolu, pour l'animation de l'overlay.
// À appeler AVANT `bets::emit_snapshot`.
pub fn set_outcome(app: &AppHandle, id: i64, outcome: &BetOutcome) {
    let state = app.state::<AppState>();
    let mut inner = state.bot.overlay.inner.lock().unwrap();
    inner.outcome = Some((id, outcome.clone()));
}

// Appelé à chaque changement du bet (voir `bets::emit_snapshot`).
pub fn update(app: &AppHandle, snap: &BetSnapshot, kind: &str, winning: Vec<i64>) {
    let state = app.state::<AppState>();
    let mut inner = state.bot.overlay.inner.lock().unwrap();
    let finished = snap.status == "resolved" || snap.status == "cancelled";
    let was_live = inner
        .snapshot
        .as_ref()
        .map(|p| p.id == snap.id && (p.status == "open" || p.status == "closed"))
        .unwrap_or(false);
    if !finished {
        inner.ended_at = None;
    } else if was_live {
        inner.ended_at = Some(Instant::now());
    }
    let was_closed = inner
        .snapshot
        .as_ref()
        .map(|p| p.id == snap.id && p.status == "closed")
        .unwrap_or(false);
    if snap.status != "closed" {
        inner.closed_at = None;
    } else if !was_closed {
        inner.closed_at = Some(Instant::now());
    }
    inner.snapshot = Some(snap.clone());
    inner.kind = kind.to_string();
    inner.winning = winning;
    inner.rev += 1;
}

// L'overlay est-il affiché ?
// - Votes ouverts : oui.
// - Votes terminés (on attend le gagnant) : seulement pendant `hide_closed_secs`, puis il disparaît
//   (0 = tout de suite).
// - Résultat ou annulation : il réapparaît pendant `hide_after_secs` (0 = jusqu'au prochain bet).
// Un bet déjà terminé quand l'application démarre n'est pas affiché.
fn visible(
    status: &str,
    closed_secs: Option<f64>,
    ended_secs: Option<f64>,
    hide_closed_secs: u32,
    hide_after_secs: u32,
) -> bool {
    match status {
        "open" => true,
        "closed" => closed_secs.map(|c| c < hide_closed_secs as f64).unwrap_or(true),
        "resolved" | "cancelled" => match ended_secs {
            None => false,
            Some(_) if hide_after_secs == 0 => true,
            Some(e) => e < hide_after_secs as f64,
        },
        _ => false,
    }
}

fn state_json(app: &AppHandle) -> String {
    let state = app.state::<AppState>();
    let (settings, points_name) = {
        let config = state.bot.config.read().unwrap();
        (config.overlay.clone(), config.points.name.clone())
    };
    let (rev, snapshot, ended, closed, outcome, kind, winning) = {
        let inner = state.bot.overlay.inner.lock().unwrap();
        let id = inner.snapshot.as_ref().map(|s| s.id);
        let outcome = inner
            .outcome
            .as_ref()
            .filter(|(oid, _)| Some(*oid) == id)
            .map(|(_, o)| o.clone());
        (
            inner.rev,
            inner.snapshot.clone(),
            inner.ended_at.map(|t| t.elapsed().as_secs_f64()),
            inner.closed_at.map(|t| t.elapsed().as_secs_f64()),
            outcome,
            if inner.kind.is_empty() { "bet".to_string() } else { inner.kind.clone() },
            inner.winning.clone(),
        )
        
    };
    let shown = snapshot
        .as_ref()
        .map(|s| {
            visible(
                &s.status,
                closed,
                ended,
                settings.hide_closed_secs,
                settings.hide_after_secs,
            )
        })
        .unwrap_or(false);
    serde_json::json!({
        "rev": rev,
        "visible": shown,
        "ended_secs": ended,
        "bet": snapshot,
        "outcome": outcome,
        "kind": kind,
        "winning": winning,
        "points_name": points_name,
        "settings": settings,
    })
    .to_string()
}

// --- Serveur HTTP minimal ---

// (méthode, chemin sans les paramètres) de la première ligne de la requête.
fn parse_request(head: &str) -> Option<(String, String)> {
    let line = head.lines().next()?;
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?;
    let path = target.split('?').next()?.to_string();
    Some((method, path))
}

fn response(status: &str, content_type: &str, body: &[u8]) -> Vec<u8> {
    let head = format!(
        "HTTP/1.1 {status}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; \
         style-src 'unsafe-inline'; connect-src 'self'\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    let mut out = head.into_bytes();
    out.extend_from_slice(body);
    out
}

// Lit l'en-tête de la requête (jusqu'à la ligne vide).
async fn read_head(sock: &mut TcpStream) -> Option<String> {
    let mut buf: Vec<u8> = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = sock.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 8192 {
            return Some(String::from_utf8_lossy(&buf).into_owned());
        }
    }
}

async fn handle(app: AppHandle, mut sock: TcpStream) {
    let head = match tokio::time::timeout(Duration::from_secs(5), read_head(&mut sock)).await {
        Ok(Some(h)) => h,
        _ => return,
    };
    let out = match parse_request(&head) {
        Some((method, path)) if method == "GET" => match path.as_str() {
            "/overlay" => response("200 OK", "text/html; charset=utf-8", PAGE.as_bytes()),
            "/overlay/state" => response(
                "200 OK",
                "application/json; charset=utf-8",
                state_json(&app).as_bytes(),
            ),
            "/deathcounter" => response(
                "200 OK",
                "text/html; charset=utf-8",
                super::deathcounter::PAGE.as_bytes(),
            ),
            "/deathcounter/state" => response(
                "200 OK",
                "application/json; charset=utf-8",
                super::deathcounter::state_json(&app).as_bytes(),
            ),
            _ => response("404 Not Found", "text/plain; charset=utf-8", b"Introuvable"),
        },
        Some(_) => response(
            "405 Method Not Allowed",
            "text/plain; charset=utf-8",
            b"Methode non autorisee",
        ),
        None => response(
            "400 Bad Request",
            "text/plain; charset=utf-8",
            b"Requete invalide",
        ),
    };
    let _ = sock.write_all(&out).await;
    let _ = sock.shutdown().await;
}

// Lance le serveur (tâche lancée au démarrage de l'application).
pub async fn serve(app: AppHandle) {
    // Si un bet est déjà en cours au démarrage, l'overlay le reprend.
    if let Ok(Some(snap)) = app.state::<AppState>().db.bet_snapshot() {
        update(&app, &snap, "bet", Vec::new());
    }
    if let Ok(Some(poll)) = app.state::<AppState>().db.poll_snapshot() {
        if poll.status == "open" {
            update(&app, &poll.to_overlay(), "poll", poll.winners.clone());
        }
    }
    let port = app
        .state::<AppState>()
        .bot
        .config
        .read()
        .unwrap()
        .overlay
        .port;
    let listener = match TcpListener::bind(("127.0.0.1", port)).await {
        Ok(l) => l,
        Err(e) => {
            log(
                &app,
                format!(
                    "Overlay OBS indisponible : le port {port} est déjà utilisé ou refusé ({e})"
                ),
            );
            return;
        }
    };
    log(
        &app,
        format!("Overlay OBS : http://127.0.0.1:{port}/overlay (source navigateur de 640 x 460)"),
    );
    loop {
        match listener.accept().await {
            Ok((sock, _)) => {
                tauri::async_runtime::spawn(handle(app.clone(), sock));
            }
            Err(_) => tokio::time::sleep(Duration::from_secs(1)).await,
        }
    }
}

// --- Commandes appelées par l'interface ---

#[tauri::command]
pub fn bot_overlay_set_settings(app: AppHandle, settings: OverlaySettings) -> Result<(), String> {
    let cleaned = validate(settings)?;
    {
        let state = app.state::<AppState>();
        state.bot.config.write().unwrap().overlay = cleaned;
    }
    persist(&app)
}

// Réglages d'origine, pour un bouton « Remettre par défaut » (rien n'est enregistré).
#[tauri::command]
pub fn bot_overlay_default_settings() -> OverlaySettings {
    OverlaySettings::default()
}

// Adresse à coller dans la source navigateur d'OBS (bouton « Copier le lien OBS »).
#[tauri::command]
pub fn overlay_url(app: AppHandle) -> String {
    let port = app
        .state::<AppState>()
        .bot
        .config
        .read()
        .unwrap()
        .overlay
        .port;
    format!("http://127.0.0.1:{port}/overlay")
}