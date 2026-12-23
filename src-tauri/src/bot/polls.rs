// Sondages : une question, 2 à 6 réponses, un vote gratuit et définitif par viewer.
// Comme pour les bets, toutes les actions (chat ET boutons de l'application) passent par les
// mêmes fonctions `do_*`. Chaque changement envoie un instantané à l'interface (`poll-updated`)
// et à l'overlay OBS.
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use super::bets::{clean, format_duration, letter_index, parse_duration, MAX_DURATION, MIN_DURATION};
use super::{log, Command, Kind};
use crate::db::{letter, PollSnapshot, PollVote};
use crate::outbox::Outgoing;
use crate::twitch::chat::ChatMessage;
use crate::AppState;

const MAX_OPTIONS: usize = 6;
const MAX_QUESTION: usize = 150;
const MAX_LABEL: usize = 60;

// --- Outils ---

fn say(app: &AppHandle, text: String) {
    let text: String = text.chars().take(500).collect();
    let state = app.state::<AppState>();
    let role = state.bot.config.read().unwrap().bets.reply_as;
    if state
        .outbox
        .try_send(Outgoing {
            role,
            text,
            queued_at: Instant::now(),
            urgent: true,
        })
        .is_err()
    {
        log(app, "Sondage : file d'envoi pleine, message abandonné");
    }
}

fn who(msg: &ChatMessage) -> &str {
    if msg.display_name.is_empty() {
        &msg.login
    } else {
        &msg.display_name
    }
}

fn vote_duration(app: &AppHandle) -> u32 {
    app.state::<AppState>().bot.config.read().unwrap().polls.vote_duration
}

fn vote_command_name(app: &AppHandle) -> String {
    let state = app.state::<AppState>();
    let config = state.bot.config.read().unwrap();
    config
        .commands
        .iter()
        .find(|c| c.kind == Kind::Vote)
        .map(|c| c.name.clone())
        .unwrap_or_else(|| "vote".to_string())
}

// Envoie l'état du sondage à l'interface et à l'overlay OBS.
pub fn emit_snapshot(app: &AppHandle) {
    if let Ok(snap) = app.state::<AppState>().db.poll_snapshot() {
        if let Some(poll) = &snap {
            super::overlay::update(app, &poll.to_overlay(), "poll", poll.winners.clone());
        }
        let _ = app.emit("poll-updated", snap);
    }
}

fn plural(n: i64) -> &'static str {
    if n > 1 { "votes" } else { "vote" }
}

// « A - Oui • B - Non »
fn options_text(snap: &PollSnapshot) -> String {
    snap.options
        .iter()
        .map(|o| format!("{} - {}", o.letter, o.label))
        .collect::<Vec<_>>()
        .join(" • ")
}

// « A - Oui : 62 % (5 votes) • B - Non : 38 % (3 votes) »
fn results_text(snap: &PollSnapshot) -> String {
    snap.options
        .iter()
        .map(|o| {
            format!(
                "{} - {} : {} % ({} {})",
                o.letter,
                o.label,
                o.percent.round() as i64,
                o.votes,
                plural(o.votes)
            )
        })
        .collect::<Vec<_>>()
        .join(" • ")
}

fn end_message(snap: &PollSnapshot) -> String {
    if snap.total == 0 {
        return format!("Sondage terminé : {} — personne n'a voté.", snap.question);
    }
    let head = match snap.winners.as_slice() {
        [one] => {
            let o = &snap.options[*one as usize];
            format!("Résultat : {} - {} l'emporte !", o.letter, o.label)
        }
        many => {
            let names: Vec<String> = many.iter().map(|i| letter(*i)).collect();
            format!("Résultat : égalité entre {} !", names.join(" et "))
        }
    };
    format!("{head} {}", results_text(snap))
}

// --- Actions (communes au chat et à l'interface) ---

// Découpe « [durée] Question ; Réponse A ; Réponse B ».
fn parse_poll(args: &str, cmd: &str) -> Result<(String, Vec<String>, Option<u32>), String> {
    let args = args.trim_start();
    let (first, rest) = args.split_once(char::is_whitespace).unwrap_or((args, ""));
    let (duration, args) = match parse_duration(first) {
        Some(d) => (Some(d), rest),
        None => (None, args),
    };
    let parts: Vec<String> = args
        .split(';')
        .map(clean)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() < 3 {
        return Err(format!(
            "Usage : !{cmd} [durée] Question ; Réponse A ; Réponse B (2 à {MAX_OPTIONS} réponses, séparées par des « ; », durée facultative : 90s ou 2m)."
        ));
    }
    Ok((parts[0].clone(), parts[1..].to_vec(), duration))
}

// `duration` : secondes de vote ; None = la durée des réglages ; 0 = pas de limite.
pub fn do_create(
    app: &AppHandle,
    question: String,
    options: Vec<String>,
    duration: Option<u32>,
) -> Result<(), String> {
    let duration = duration.unwrap_or_else(|| vote_duration(app));
    if duration != 0 && !(MIN_DURATION..=MAX_DURATION).contains(&duration) {
        return Err(format!(
            "La durée des votes doit être comprise entre {MIN_DURATION} s et {} min.",
            MAX_DURATION / 60
        ));
    }
    let question = clean(&question);
    let options: Vec<String> = options.iter().map(|o| clean(o)).collect();
    if question.is_empty() || question.chars().count() > MAX_QUESTION {
        return Err(format!("La question doit faire entre 1 et {MAX_QUESTION} caractères."));
    }
    if options.len() < 2 || options.len() > MAX_OPTIONS {
        return Err(format!("Il faut entre 2 et {MAX_OPTIONS} réponses."));
    }
    for (i, o) in options.iter().enumerate() {
        if o.is_empty() || o.chars().count() > MAX_LABEL {
            return Err(format!("Chaque réponse doit faire entre 1 et {MAX_LABEL} caractères."));
        }
        if options[..i].iter().any(|p| p.eq_ignore_ascii_case(o)) {
            return Err(format!("La réponse « {o} » est en double."));
        }
    }

    let state = app.state::<AppState>();
    // Un seul affichage à la fois sur l'overlay : pas de sondage pendant un pari.
    if state.db.bet_active()?.is_some() {
        return Err("Un pari est en cours : termine-le ou annule-le d'abord.".into());
    }
    let closes_at = (duration > 0).then(|| chrono::Utc::now().timestamp() + duration as i64);
    if state.db.poll_create(&question, &options, closes_at)?.is_none() {
        return Err("Un sondage est déjà en cours : termine-le ou annule-le d'abord.".into());
    }
    emit_snapshot(app);

    if let Some(snap) = state.db.poll_snapshot()? {
        say(app, format!("Sondage ! {}", snap.question));
        let mut how = format!("{} — Pour voter : !{} A", options_text(&snap), vote_command_name(app));
        if duration > 0 {
            how.push_str(&format!(" — Vous avez {} pour voter !", format_duration(duration)));
        }
        say(app, how);
    }
    log(app, format!("Sondage ouvert : {question}"));
    Ok(())
}

// Termine le sondage et affiche le résultat.
pub fn do_end(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let id = state.db.poll_open()?.ok_or("Aucun sondage en cours.")?;
    if !state.db.poll_end(id)? {
        return Err("Ce sondage est déjà terminé.".into());
    }
    emit_snapshot(app);
    if let Some(snap) = state.db.poll_snapshot()? {
        say(app, end_message(&snap));
    }
    log(app, "Sondage terminé");
    Ok(())
}

pub fn do_cancel(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let id = state.db.poll_open()?.ok_or("Aucun sondage en cours.")?;
    if !state.db.poll_cancel(id)? {
        return Err("Ce sondage est déjà terminé.".into());
    }
    emit_snapshot(app);
    say(app, "Sondage annulé.".into());
    log(app, "Sondage annulé");
    Ok(())
}

// Fin automatique : vérifiée chaque seconde (aussi après un redémarrage de l'application).
pub async fn deadline_loop(app: AppHandle) {
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        if matches!(app.state::<AppState>().db.poll_due(), Ok(Some(_))) {
            if let Err(e) = do_end(&app) {
                log(&app, format!("Sondage : fin automatique impossible ({e})"));
            }
        }
    }
}

// --- Vote (viewers) ---

// Réponse à un viewer : au plus une fois toutes les 10 s par viewer, pour ne pas inonder le chat.
fn reply_throttled(app: &AppHandle, command: &Command, msg: &ChatMessage, text: String) {
    let may = app.state::<AppState>().bot.try_use(
        &format!("{}:erreur", command.name),
        &msg.user_id,
        0,
        10,
        false,
    );
    if may {
        say(app, format!("@{} {}", who(msg), text));
    }
}

// Appelé par la commande de vote des paris : si un sondage est ouvert, c'est lui qui répond.
// Renvoie true quand le message a été traité ici.
pub fn try_vote(app: &AppHandle, command: &Command, msg: &ChatMessage, args: &str) -> bool {
    let state = app.state::<AppState>();
    let Ok(Some(id)) = state.db.poll_open() else {
        return false;
    };
    let reply = |text: String| reply_throttled(app, command, msg, text);

    let mut words = args.split_whitespace();
    let (Some(first), None) = (words.next(), words.next()) else {
        reply(format!("un sondage est en cours : écris !{} A (sans montant).", command.name));
        return true;
    };
    let Some(idx) = letter_index(first) else {
        reply(format!("usage : !{} A.", command.name));
        return true;
    };
    match state.db.poll_vote(id, &msg.user_id, idx) {
        Ok(PollVote::Placed(option)) => {
            log(app, format!("Sondage : {} vote {}", who(msg), letter(option)));
            emit_snapshot(app);
        }
        Ok(PollVote::NotOpen) => reply("le sondage est terminé.".into()),
        Ok(PollVote::UnknownOption) => {
            let n = state.db.poll_options(id).map(|o| o.len()).unwrap_or(0) as i64;
            let all = (0..n).map(letter).collect::<Vec<_>>().join(", ");
            reply(format!("réponse inconnue : choisis parmi {all}."));
        }
        Ok(PollVote::AlreadyVoted(o)) => {
            reply(format!("tu as déjà voté {} : ton vote est définitif.", letter(o)))
        }
        Err(e) => log(app, format!("Sondage : {e}")),
    }
    true
}

// Point d'entrée appelé par le moteur de commandes (création et fin par les modérateurs).
pub fn run(app: &AppHandle, command: &Command, _msg: &ChatMessage, args: &str) {
    let report = |r: Result<(), String>| {
        if let Err(e) = r {
            say(app, e);
        }
    };
    match command.kind {
        Kind::Poll => report(
            parse_poll(args, &command.name).and_then(|(q, o, d)| do_create(app, q, o, d)),
        ),
        Kind::PollEnd => report(do_end(app)),
        Kind::PollCancel => report(do_cancel(app)),
        _ => {}
    }
}

// --- Commandes appelées par l'interface ---

#[tauri::command]
pub fn poll_get_state(app: AppHandle) -> Result<Option<PollSnapshot>, String> {
    app.state::<AppState>().db.poll_snapshot()
}

#[tauri::command]
pub fn poll_create(
    app: AppHandle,
    question: String,
    options: Vec<String>,
    duration: Option<u32>,
) -> Result<(), String> {
    do_create(&app, question, options, duration)
}

#[tauri::command]
pub fn poll_end(app: AppHandle) -> Result<(), String> {
    do_end(&app)
}

#[tauri::command]
pub fn poll_cancel(app: AppHandle) -> Result<(), String> {
    do_cancel(&app)
}

// Durée des votes par défaut (secondes, 0 = pas de limite).
#[tauri::command]
pub fn poll_set_duration(app: AppHandle, vote_duration: u32) -> Result<(), String> {
    if vote_duration != 0 && !(MIN_DURATION..=MAX_DURATION).contains(&vote_duration) {
        return Err(format!(
            "La durée des votes doit être 0 (pas de limite) ou comprise entre {MIN_DURATION} s et {} min.",
            MAX_DURATION / 60
        ));
    }
    {
        let state = app.state::<AppState>();
        state.bot.config.write().unwrap().polls.vote_duration = vote_duration;
    }
    super::persist(&app)
}
