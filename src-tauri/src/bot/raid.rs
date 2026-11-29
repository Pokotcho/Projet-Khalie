// Raids : quand une autre chaîne raide la nôtre, on lui envoie un shoutout officiel Twitch
// (avec le compte du streamer, sans message dans le chat).

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use super::log;
use crate::twitch::{api, Role};
use crate::AppState;

pub struct RaidEvent {
    pub user_id: String, // la chaîne qui raide
    pub name: String,
    pub viewers: u32,
}

// Twitch autorise un shoutout toutes les 2 minutes : on garde une petite marge.
const SHOUTOUT_SPACING: Duration = Duration::from_secs(121);
// Si le prochain créneau est trop loin, on renonce plutôt que d'attendre indéfiniment.
const MAX_WAIT: Duration = Duration::from_secs(180);
// Twitch peut livrer deux fois le même événement : on ignore le doublon.
const DUPLICATE_WINDOW: Duration = Duration::from_secs(60);

static NEXT_SHOUTOUT: Mutex<Option<Instant>> = Mutex::new(None);
static LAST_RAID: Mutex<Option<(String, Instant)>> = Mutex::new(None);

// Réserve le prochain créneau de shoutout. Renvoie l'attente à respecter, ou None si c'est trop long.
fn reserve_slot(slot: &mut Option<Instant>, now: Instant) -> Option<Duration> {
    let at = match *slot {
        Some(t) if t > now => t,
        _ => now,
    };
    let delay = at.duration_since(now);
    if delay > MAX_WAIT {
        None
    } else {
        *slot = Some(at + SHOUTOUT_SPACING);
        Some(delay)
    }
}

// Vrai si ce raid vient d'être traité (même chaîne, moins d'une minute plus tôt).
fn is_duplicate(last: &mut Option<(String, Instant)>, user_id: &str, now: Instant) -> bool {
    if let Some((id, at)) = last.as_ref() {
        if id == user_id && now.duration_since(*at) < DUPLICATE_WINDOW {
            return true;
        }
    }
    *last = Some((user_id.to_string(), now));
    false
}

// Appelée à chaque raid reçu de Twitch.
pub async fn on_raid(app: AppHandle, ev: RaidEvent) {
    let duplicate = is_duplicate(&mut LAST_RAID.lock().unwrap(), &ev.user_id, Instant::now());
    if duplicate {
        return;
    }

    let (settings, streamer, client) = {
        let state = app.state::<AppState>();
        let r = state.bot.config.read().unwrap().raid.clone();
        let s = state.session(Role::Streamer);
        let c = state.bot.client.clone();
        (r, s, c)
    };

    log(&app, format!("Raid de {} : {} viewer(s)", ev.name, ev.viewers));

    if !settings.enabled {
        return;
    }
    if ev.viewers < settings.min_viewers {
        log(
            &app,
            format!(
                "Raid de {} trop petit (minimum {}) : pas de shoutout",
                ev.name, settings.min_viewers
            ),
        );
        return;
    }
    let Some(streamer) = streamer else {
        log(&app, "Raid : le compte du streamer n'est pas connecté");
        return;
    };

    let wait = reserve_slot(&mut NEXT_SHOUTOUT.lock().unwrap(), Instant::now());
    let Some(wait) = wait else {
        log(
            &app,
            format!("Trop de raids d'affilée : pas de shoutout pour {}", ev.name),
        );
        return;
    };

    // Un petit délai laisse les raiders arriver avant que la carte de shoutout s'affiche.
    tokio::time::sleep(wait + Duration::from_secs(u64::from(settings.delay_secs))).await;

    match api::shoutout(&client, &streamer, &ev.user_id).await {
        Ok(()) => log(&app, format!("Shoutout de raid envoyé à {}", ev.name)),
        Err(e) => log(&app, format!("Shoutout de raid pour {} impossible : {e}", ev.name)),
    }
}

// Bouton « Envoyer un shoutout de test » : envoie un vrai shoutout à la chaîne indiquée.
// (Twitch exige que la chaîne du streamer et la chaîne ciblée soient en direct.)
#[tauri::command]
pub async fn raid_test(app: AppHandle, login: String) -> Result<String, String> {
    let login = login.trim().trim_start_matches('@').to_string();
    if login.is_empty() {
        return Err("Indique le pseudo d'une chaîne en direct.".into());
    }

    let (streamer, client) = {
        let state = app.state::<AppState>();
        let s = state.session(Role::Streamer);
        let c = state.bot.client.clone();
        (s, c)
    };
    let streamer = streamer.ok_or("Le compte du streamer n'est pas connecté.")?;

    let (id, name) = api::get_user(&client, &streamer, &login).await?;
    api::shoutout(&client, &streamer, &id)
        .await
        .map_err(|e| format!("Shoutout impossible : {e}"))?;

    log(&app, format!("Test de raid : shoutout envoyé à {name}"));
    Ok(format!("Shoutout envoyé à {name}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slot_is_free_then_spaced() {
        let now = Instant::now();
        let mut slot = None;
        assert_eq!(reserve_slot(&mut slot, now), Some(Duration::ZERO));
        // Un second raid tout de suite attend le créneau suivant.
        let wait = reserve_slot(&mut slot, now).unwrap();
        assert_eq!(wait, SHOUTOUT_SPACING);
        // Un troisième serait trop loin : on renonce.
        assert_eq!(reserve_slot(&mut slot, now), None);
    }

    #[test]
    fn slot_expires() {
        let now = Instant::now();
        let mut slot = Some(now);
        let later = now + Duration::from_secs(500);
        assert_eq!(reserve_slot(&mut slot, later), Some(Duration::ZERO));
    }

    #[test]
    fn duplicate_detection() {
        let now = Instant::now();
        let mut last = None;
        assert!(!is_duplicate(&mut last, "42", now));
        assert!(is_duplicate(&mut last, "42", now + Duration::from_secs(5)));
        assert!(!is_duplicate(&mut last, "43", now + Duration::from_secs(6)));
        assert!(!is_duplicate(&mut last, "43", now + Duration::from_secs(120)));
    }
}
