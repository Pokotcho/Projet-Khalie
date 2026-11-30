use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};
use tokio::sync::mpsc;

use crate::bot::log;
use crate::twitch::{chat, Role};
use crate::AppState;

// Fenêtre de comptage de la limite de Twitch (nombre de messages par 30 secondes).
const WINDOW: Duration = Duration::from_secs(30);

// Un message en attente d'envoi.
pub struct Outgoing {
    pub role: Role, // compte qui écrit
    pub text: String,
    pub queued_at: Instant,
    pub urgent: bool, // true : ignore le délai minimum entre deux messages (ex. : les bets)
}

// Un message qui commence par « / » ou « . » pourrait être pris pour une commande de chat
// (/ban, .timeout...). Le bot ne doit jamais en envoyer, même si le texte vient d'un champ
// rempli par quelqu'un d'autre (nom d'un donateur, par exemple).
fn looks_like_chat_command(text: &str) -> bool {
    text.trim_start().starts_with(['/', '.'])
}

// Temps qu'il reste à attendre avant d'envoyer un message normal.
fn gap_wait(since_last: Option<Duration>, gap: Duration) -> Duration {
    match since_last {
        Some(elapsed) => gap.saturating_sub(elapsed),
        None => Duration::ZERO,
    }
}

// Tâche de fond : envoie les messages un par un en respectant les limites.
pub async fn worker(app: AppHandle, mut rx: mpsc::Receiver<Outgoing>) {
    let client = reqwest::Client::new();
    // Heures d'envoi récentes, par compte.
    let mut windows: HashMap<&'static str, VecDeque<Instant>> = HashMap::new();
    // Heure du dernier envoi, tous comptes confondus.
    let mut last_sent: Option<Instant> = None;

    while let Some(msg) = rx.recv().await {
        // Garde de sécurité : on n'envoie jamais un message qui ressemble à une commande.
        if looks_like_chat_command(&msg.text) {
            let apercu: String = msg.text.chars().take(40).collect();
            log(
                &app,
                format!("Message bloqué (commence par / ou .) : {apercu}"),
            );
            continue;
        }

        // Réglages relus à chaque message : un changement dans Paramètres s'applique tout de suite.
        let (gap, max_per_window, max_age) = {
            let state = app.state::<AppState>();
            let config = state.bot.config.read().unwrap();
            (
                Duration::try_from_secs_f64(config.send_limits.gap_secs)
                    .unwrap_or(Duration::from_millis(1100)),
                (config.send_limits.max_per_window as usize).max(1),
                Duration::from_secs(u64::from(config.send_limits.max_wait_secs)),
            )
        };

        let window = windows.entry(msg.role.key()).or_default();

        // On attend qu'il y ait de la place dans la fenêtre glissante (limite de Twitch :
        // elle s'applique à tous les messages, urgents ou non).
        loop {
            let now = Instant::now();
            while window
                .front()
                .map_or(false, |t| now.duration_since(*t) >= WINDOW)
            {
                window.pop_front();
            }
            if window.len() < max_per_window {
                break;
            }
            let Some(&oldest) = window.front() else {
                break;
            };
            let wait = WINDOW.saturating_sub(now.duration_since(oldest)) + Duration::from_millis(100);
            tokio::time::sleep(wait).await;
        }

        // Délai minimum entre deux messages (anti-spam). Un message urgent passe sans attendre.
        if !msg.urgent {
            let wait = gap_wait(last_sent.map(|t| t.elapsed()), gap);
            if !wait.is_zero() {
                tokio::time::sleep(wait).await;
            }
        }

        // Un message resté trop longtemps en attente est effacé (0 = jamais).
        if !max_age.is_zero() && msg.queued_at.elapsed() > max_age {
            log(
                &app,
                format!(
                    "Message abandonné : plus de {} s en attente",
                    max_age.as_secs()
                ),
            );
            continue;
        }

        let (sender, streamer) = {
            let state = app.state::<AppState>();
            let a = state.session(msg.role);
            let b = state.session(Role::Streamer);
            (a, b)
        };
        let (Some(sender), Some(streamer)) = (sender, streamer) else {
            log(
                &app,
                format!("Message non envoyé : compte {} non connecté", msg.role.key()),
            );
            continue;
        };

        // On compte l'envoi avant de le faire : si Twitch refuse, la limite reste respectée.
        window.push_back(Instant::now());
        if let Err(e) = chat::send_message(&client, &sender, &streamer.user_id, &msg.text).await {
            log(&app, format!("Envoi impossible : {e}"));
        }
        last_sent = Some(Instant::now());
    }
}