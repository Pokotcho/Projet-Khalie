// Base de données SQLite : viewers, points, séries de streams.
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::twitch::Role;
use crate::AppState;

mod polls;
pub use polls::{PollSnapshot, PollVote};

mod redeems;
pub use redeems::Redeem;

// Nombre de sauvegardes journalières conservées.
const KEEP_BACKUPS: usize = 10;

// Ce qui attend en mémoire avant d'être écrit dans la base.
struct Pending {
    login: String,
    display_name: String,
    messages: i64,
    stream: i64, // stream auquel ce viewer a assisté via un message (0 = aucun)
}

// Un don Throne (montant en centimes).
pub struct Donation {
    pub event_id: String,
    pub received_at: i64,
    pub kind: String, // gift_purchased, contribution_purchased ou gift_crowdfunded
    pub donor: Option<String>,
    pub item: Option<String>,
    pub amount: Option<i64>,
    pub currency: Option<String>,
    pub message: Option<String>,
    pub surprise: bool,
}

// Un bonus de série à journaliser.
pub struct StreakReward {
    pub display_name: String,
    pub streak: i64,
    pub bonus: i64,
}

pub struct Db {
    conn: Mutex<Option<Connection>>,
    pending: Mutex<HashMap<String, Pending>>,
    current_stream: AtomicI64, // numéro du stream en cours (0 = pas de stream)
}

// Crée la fiche du viewer, ou la met à jour s'il existe déjà.
const UPSERT_VIEWER: &str = "
    INSERT INTO viewers (twitch_id, login, display_name, first_seen, last_seen, messages)
    VALUES (?1, ?2, ?3, ?4, ?4, ?5)
    ON CONFLICT(twitch_id) DO UPDATE SET
        login        = excluded.login,
        display_name = excluded.display_name,
        last_seen    = excluded.last_seen,
        messages     = viewers.messages + excluded.messages";

// Donne des points et du temps de présence (crée la fiche si le viewer n'existe pas encore).
const UPSERT_PRESENCE: &str = "
    INSERT INTO viewers (twitch_id, login, display_name, first_seen, last_seen, minutes_present, points)
    VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6)
    ON CONFLICT(twitch_id) DO UPDATE SET
        login           = excluded.login,
        display_name    = excluded.display_name,
        last_seen       = excluded.last_seen,
        minutes_present = viewers.minutes_present + excluded.minutes_present,
        points          = viewers.points + excluded.points";

// Le stream juste avant celui-ci (None s'il n'y en a pas).
fn previous_stream(conn: &Connection, stream_id: i64) -> rusqlite::Result<Option<i64>> {
    conn.query_row(
        "SELECT MAX(id) FROM streams WHERE id < ?1",
        [stream_id],
        |r| r.get::<_, Option<i64>>(0),
    )
}

// Enregistre qu'un viewer a assisté à ce stream (une seule fois par stream),
// met à jour sa série, et donne le bonus si la série atteint un multiple de `every`.
fn apply_attendance(
    tx: &rusqlite::Transaction,
    stream_id: i64,
    prev: Option<i64>,
    twitch_id: &str,
    every: i64,
    bonus: i64,
) -> rusqlite::Result<Option<StreakReward>> {
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO attendance (stream_id, twitch_id) VALUES (?1, ?2)",
        rusqlite::params![stream_id, twitch_id],
    )?;
    if inserted == 0 {
        return Ok(None); // déjà compté pour ce stream
    }

    let (streak, last, name): (i64, Option<i64>, String) = tx.query_row(
        "SELECT streak, last_stream_id, display_name FROM viewers WHERE twitch_id = ?1",
        [twitch_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;

    // La série continue seulement si le viewer était au stream précédent.
    let new_streak = if last.is_some() && last == prev { streak + 1 } else { 1 };
    let reward = if every > 0 && new_streak % every == 0 { bonus } else { 0 };

    tx.execute(
        "UPDATE viewers SET
             streak = ?2,
             best_streak = MAX(best_streak, ?2),
             streams_attended = streams_attended + 1,
             last_stream_id = ?3,
             points = points + ?4
         WHERE twitch_id = ?1",
        rusqlite::params![twitch_id, new_streak, stream_id, reward],
    )?;

    Ok(if reward > 0 {
        Some(StreakReward {
            display_name: name,
            streak: new_streak,
            bonus: reward,
        })
    } else {
        None
    })
}

impl Db {
    pub fn new() -> Self {
        Self {
            conn: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            current_stream: AtomicI64::new(0),
        }
    }

    // Exécute une opération sur la base (verrou gardé très peu de temps).
    pub fn with<T>(
        &self,
        f: impl FnOnce(&Connection) -> rusqlite::Result<T>,
    ) -> Result<T, String> {
        let guard = self.conn.lock().unwrap();
        let conn = guard.as_ref().ok_or("Base de données non disponible.")?;
        f(conn).map_err(|e| format!("Erreur base de données : {e}"))
    }

    pub fn current_stream_id(&self) -> i64 {
        self.current_stream.load(Ordering::Relaxed)
    }

    // Note un message d'un viewer en mémoire (l'écriture se fait par groupe, voir flush).
    // `attend` : ce message compte comme une présence au stream en cours.
    pub fn record_message(&self, twitch_id: &str, login: &str, display_name: &str, attend: bool) {
        let stream = if attend { self.current_stream_id() } else { 0 };
        let mut map = self.pending.lock().unwrap();
        let entry = map.entry(twitch_id.to_string()).or_insert(Pending {
            login: String::new(),
            display_name: String::new(),
            messages: 0,
            stream: 0,
        });
        entry.login = login.to_string();
        entry.display_name = display_name.to_string();
        entry.messages += 1;
        if stream != 0 {
            entry.stream = stream;
        }
    }

    // Écrit tout ce qui attend en mémoire, en une seule opération.
    // Renvoie le nombre de viewers écrits et les bonus de série donnés.
    pub fn flush(&self, every: i64, bonus: i64) -> Result<(usize, Vec<StreakReward>), String> {
        let batch: HashMap<String, Pending> = std::mem::take(&mut *self.pending.lock().unwrap());
        if batch.is_empty() {
            return Ok((0, Vec::new()));
        }
        let now = chrono::Utc::now().timestamp();
        let count = batch.len();

        let result = self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            {
                let mut stmt = tx.prepare(UPSERT_VIEWER)?;
                for (id, p) in &batch {
                    stmt.execute(rusqlite::params![id, p.login, p.display_name, now, p.messages])?;
                }
            }
            let mut rewards = Vec::new();
            for (id, p) in &batch {
                if p.stream != 0 {
                    let prev = previous_stream(&tx, p.stream)?;
                    if let Some(r) = apply_attendance(&tx, p.stream, prev, id, every, bonus)? {
                        rewards.push(r);
                    }
                }
            }
            tx.commit()?;
            Ok(rewards)
        });

        match result {
            Ok(rewards) => Ok((count, rewards)),
            Err(e) => {
                // En cas d'échec, on remet tout en attente pour ne rien perdre.
                let mut map = self.pending.lock().unwrap();
                for (id, p) in batch {
                    let entry = map.entry(id).or_insert(Pending {
                        login: p.login,
                        display_name: p.display_name,
                        messages: 0,
                        stream: 0,
                    });
                    entry.messages += p.messages;
                    if p.stream != 0 {
                        entry.stream = p.stream;
                    }
                }
                Err(e)
            }
        }
    }

    // Donne `points` points et `minutes` minutes de présence à chaque viewer de la liste,
    // et les compte comme présents au stream en cours.
    pub fn award_presence(
        &self,
        chatters: &[crate::twitch::api::Chatter],
        points: i64,
        minutes: i64,
        stream_id: i64,
        every: i64,
        bonus: i64,
    ) -> Result<(usize, Vec<StreakReward>), String> {
        if chatters.is_empty() {
            return Ok((0, Vec::new()));
        }
        let now = chrono::Utc::now().timestamp();
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            {
                let mut stmt = tx.prepare(UPSERT_PRESENCE)?;
                for c in chatters {
                    stmt.execute(rusqlite::params![c.id, c.login, c.name, now, minutes, points])?;
                }
            }
            let mut rewards = Vec::new();
            if stream_id != 0 {
                let prev = previous_stream(&tx, stream_id)?;
                for c in chatters {
                    if let Some(r) = apply_attendance(&tx, stream_id, prev, &c.id, every, bonus)? {
                        rewards.push(r);
                    }
                }
            }
            tx.commit()?;
            Ok((chatters.len(), rewards))
        })
    }

    // Début de direct : reprend le stream précédent s'il s'est terminé il y a moins de
    // `gap_secs` secondes, sinon en crée un nouveau. Renvoie son numéro.
    pub fn stream_start(&self, gap_secs: i64) -> Result<i64, String> {
        let now = chrono::Utc::now().timestamp();
        let id = self.with(|conn| {
            let last: Option<(i64, i64)> = conn
                .query_row(
                    "SELECT id, ended_at FROM streams ORDER BY id DESC LIMIT 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            match last {
                Some((id, ended)) if now - ended < gap_secs => {
                    conn.execute(
                        "UPDATE streams SET ended_at = ?1 WHERE id = ?2",
                        rusqlite::params![now, id],
                    )?;
                    Ok(id)
                }
                _ => {
                    conn.execute(
                        "INSERT INTO streams (started_at, ended_at) VALUES (?1, ?1)",
                        [now],
                    )?;
                    Ok(conn.last_insert_rowid())
                }
            }
        })?;
        self.current_stream.store(id, Ordering::Relaxed);
        Ok(id)
    }

    // Note « la chaîne était encore en direct à cet instant » pour le stream en cours.
    pub fn stream_touch(&self) -> Result<(), String> {
        let id = self.current_stream_id();
        if id == 0 {
            return Ok(());
        }
        let now = chrono::Utc::now().timestamp();
        self.with(|conn| {
            conn.execute(
                "UPDATE streams SET ended_at = ?1 WHERE id = ?2",
                rusqlite::params![now, id],
            )
            .map(|_| ())
        })
    }

    // Fin de direct.
    pub fn stream_end(&self) {
        if let Err(e) = self.stream_touch() {
            ::log::warn!("{e}");
        }
        self.current_stream.store(0, Ordering::Relaxed);
    }

    // Enregistre un follow reçu en direct. Renvoie true s'il s'agit d'un NOUVEAU follower
    // (aucune date de follow connue pour lui), false pour un refollow.
    pub fn follow_seen(
        &self,
        id: &str,
        login: &str,
        name: &str,
        followed_at: i64,
    ) -> Result<bool, String> {
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            ensure_viewer(&tx, id, login, name)?;
            let known: bool = tx.query_row(
                "SELECT first_follow IS NOT NULL FROM viewers WHERE twitch_id = ?1",
                [id],
                |r| r.get(0),
            )?;
            tx.execute(
                "UPDATE viewers SET last_follow = ?2, first_follow = COALESCE(first_follow, ?2)
                 WHERE twitch_id = ?1",
                rusqlite::params![id, followed_at],
            )?;
            tx.commit()?;
            Ok(!known)
        })
    }
    
    // Petites informations de fonctionnement (ex. : « l'import des followers est fait »).
    pub fn meta_get(&self, key: &str) -> Result<Option<String>, String> {
        self.with(|conn| {
            conn.query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
                .optional()
        })
    }

    pub fn meta_set(&self, key: &str, value: &str) -> Result<(), String> {
        self.with(|conn| {
            conn.execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                rusqlite::params![key, value],
            )
            .map(|_| ())
        })
    }

    // Enregistre un don. Renvoie false s'il était déjà enregistré (même event_id).
    pub fn record_donation(&self, d: &Donation) -> Result<bool, String> {
        self.with(|conn| {
            let n = conn.execute(
                "INSERT OR IGNORE INTO donations
                     (event_id, received_at, kind, donor, item, amount, currency, message, surprise)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                rusqlite::params![
                    d.event_id,
                    d.received_at,
                    d.kind,
                    d.donor,
                    d.item,
                    d.amount,
                    d.currency,
                    d.message,
                    d.surprise as i64
                ],
            )?;
            Ok(n > 0)
        })
    }

    // Import des followers. NE MODIFIE JAMAIS une donnée existante : une fiche inconnue est
    // créée, et pour une fiche existante, seules les dates de follow VIDES sont remplies.
    pub fn import_followers(&self, rows: &[crate::twitch::api::FollowerRow]) -> Result<(), String> {
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            {
                let mut stmt = tx.prepare(
                    "INSERT INTO viewers
                         (twitch_id, login, display_name, first_seen, last_seen,
                          first_follow, last_follow)
                     VALUES (?1, ?2, ?3, ?4, ?4, ?4, ?4)
                     ON CONFLICT(twitch_id) DO UPDATE SET
                         first_follow = COALESCE(viewers.first_follow, excluded.first_follow),
                         last_follow  = COALESCE(viewers.last_follow, excluded.last_follow)",
                )?;
                for r in rows {
                    stmt.execute(rusqlite::params![r.id, r.login, r.name, r.followed_at])?;
                }
            }
            tx.commit()
        })
    }
}

fn db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("khalie.db"))
}

fn backups_dir(db_file: &Path) -> PathBuf {
    db_file.with_file_name("backups-db")
}

// Ouvre la base et vérifie qu'elle n'est pas abîmée.
fn open_checked(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    let verdict: String = conn
        .query_row("PRAGMA quick_check", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if verdict != "ok" {
        return Err(format!("base abîmée : {verdict}"));
    }
    Ok(conn)
}

// Version de la structure de la base que cette application sait gérer.
// À augmenter à chaque nouvelle étape ajoutée dans `migrate` (le dernier "PRAGMA user_version = N").
const SCHEMA_VERSION: i64 = 7;

// Une base créée par une version plus récente de l'application ne doit pas être ouverte
// par celle-ci : elle ne connaît pas toutes ses colonnes et risquerait de l'abîmer.
fn check_not_newer(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if version > SCHEMA_VERSION {
        return Err(format!(
            "la base est en version {version}, cette application ne connaît que la version \
             {SCHEMA_VERSION} : mets l'application à jour"
        ));
    }
    Ok(())
}

// Crée / met à jour les tables. "user_version" permet de faire évoluer la base.
fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version < 1 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE viewers (
                 twitch_id       TEXT PRIMARY KEY,
                 login           TEXT NOT NULL,
                 display_name    TEXT NOT NULL,
                 first_seen      INTEGER NOT NULL,
                 last_seen       INTEGER NOT NULL,
                 first_follow    INTEGER,
                 last_follow     INTEGER,
                 messages        INTEGER NOT NULL DEFAULT 0,
                 minutes_present INTEGER NOT NULL DEFAULT 0,
                 points          INTEGER NOT NULL DEFAULT 0
             );
             CREATE INDEX idx_viewers_points ON viewers(points DESC);
             CREATE INDEX idx_viewers_login ON viewers(login);
             PRAGMA user_version = 1;
             COMMIT;",
        )?;
    }
    if version < 2 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE streams (
                 id         INTEGER PRIMARY KEY AUTOINCREMENT,
                 started_at INTEGER NOT NULL,
                 ended_at   INTEGER NOT NULL
             );
             CREATE TABLE attendance (
                 stream_id INTEGER NOT NULL,
                 twitch_id TEXT NOT NULL,
                 PRIMARY KEY (stream_id, twitch_id)
             );
             ALTER TABLE viewers ADD COLUMN streak INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE viewers ADD COLUMN best_streak INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE viewers ADD COLUMN streams_attended INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE viewers ADD COLUMN last_stream_id INTEGER;
             PRAGMA user_version = 2;
             COMMIT;",
        )?;
    }
    if version < 3 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE meta (
                 key   TEXT PRIMARY KEY,
                 value TEXT NOT NULL
             );
             PRAGMA user_version = 3;
             COMMIT;",
        )?;
    }
    if version < 4 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE donations (
                 event_id    TEXT PRIMARY KEY,
                 received_at INTEGER NOT NULL,
                 kind        TEXT NOT NULL,
                 donor       TEXT,
                 item        TEXT,
                 amount      INTEGER,
                 currency    TEXT,
                 message     TEXT,
                 surprise    INTEGER NOT NULL DEFAULT 0
             );
             CREATE INDEX idx_donations_received ON donations(received_at);
             PRAGMA user_version = 4;
             COMMIT;",
        )?;
    }
    if version < 5 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE bets (
                 id          INTEGER PRIMARY KEY AUTOINCREMENT,
                 question    TEXT NOT NULL,
                 status      TEXT NOT NULL,
                 created_at  INTEGER NOT NULL,
                 closed_at   INTEGER,
                 resolved_at INTEGER,
                 closes_at   INTEGER,
                 winner      INTEGER
             );
             CREATE TABLE bet_options (
                 bet_id INTEGER NOT NULL,
                 idx    INTEGER NOT NULL,
                 label  TEXT NOT NULL,
                 PRIMARY KEY (bet_id, idx)
             );
             CREATE TABLE bet_votes (
                 bet_id     INTEGER NOT NULL,
                 twitch_id  TEXT NOT NULL,
                 option_idx INTEGER NOT NULL,
                 stake      INTEGER NOT NULL,
                 first_at   INTEGER NOT NULL,
                 payout     INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY (bet_id, twitch_id)
             );
             CREATE INDEX idx_bet_votes_bet ON bet_votes(bet_id);
             PRAGMA user_version = 5;
             COMMIT;",
        )?;
    }
    if version < 6 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE polls (
                 id         INTEGER PRIMARY KEY AUTOINCREMENT,
                 question   TEXT NOT NULL,
                 status     TEXT NOT NULL,
                 created_at INTEGER NOT NULL,
                 closes_at  INTEGER,
                 ended_at   INTEGER
             );
             CREATE TABLE poll_options (
                 poll_id INTEGER NOT NULL,
                 idx     INTEGER NOT NULL,
                 label   TEXT NOT NULL,
                 PRIMARY KEY (poll_id, idx)
             );
             CREATE TABLE poll_votes (
                 poll_id    INTEGER NOT NULL,
                 twitch_id  TEXT NOT NULL,
                 option_idx INTEGER NOT NULL,
                 voted_at   INTEGER NOT NULL,
                 PRIMARY KEY (poll_id, twitch_id)
             );
             PRAGMA user_version = 6;
             COMMIT;",
        )?;
    }
    if version < 7 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE redeems (
                 id      INTEGER PRIMARY KEY AUTOINCREMENT,
                 at      INTEGER NOT NULL,
                 viewer  TEXT NOT NULL,
                 command TEXT NOT NULL,
                 cost    INTEGER NOT NULL
             );
             PRAGMA user_version = 7;
             COMMIT;",
        )?;
    }
    Ok(())
}

// Sauvegardes, de la plus récente à la plus ancienne (la date est dans le nom).
fn list_backups(db_file: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(backups_dir(db_file))
        .map(|dir| {
            dir.filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| p.extension().map_or(false, |x| x == "db"))
                .collect::<Vec<PathBuf>>()
        })
        .unwrap_or_default();
    files.sort();
    files.reverse();
    files
}

// Une sauvegarde par jour (au premier lancement du jour), les plus récentes sont gardées.
fn daily_backup(conn: &Connection, db_file: &Path) {
    let dir = backups_dir(db_file);
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let today = chrono::Local::now().format("%Y%m%d");
    let target = dir.join(format!("khalie-{today}.db"));
    if target.exists() {
        return;
    }
    // VACUUM INTO produit une copie cohérente, même si la base est ouverte.
    let escaped = target.to_string_lossy().replace('\'', "''");
    if let Err(e) = conn.execute_batch(&format!("VACUUM INTO '{escaped}'")) {
        ::log::warn!("Sauvegarde de la base impossible : {e}");
        return;
    }
    for old in list_backups(db_file).into_iter().skip(KEEP_BACKUPS) {
        let _ = fs::remove_file(old);
    }
}

// Base abîmée : on la met de côté, puis on remonte les sauvegardes, de la plus récente à la plus ancienne.
fn recover(path: &Path, problem: &str) -> Option<Connection> {
    ::log::warn!("Base de données inutilisable ({problem})");
    if path.exists() {
        let aside = path.with_extension(format!("db.corrompu-{}", chrono::Utc::now().timestamp()));
        if let Err(e) = fs::rename(path, &aside) {
            ::log::error!("Mise de côté de la base impossible : {e}");
            return None;
        }
    }
    for backup in list_backups(path) {
        if fs::copy(&backup, path).is_ok() {
            if let Ok(conn) = open_checked(path) {
                ::log::warn!("Base restaurée depuis {}", backup.display());
                return Some(conn);
            }
            let _ = fs::remove_file(path);
        }
    }
    // Rien de récupérable : on repart d'une base neuve.
    match open_checked(path) {
        Ok(conn) => Some(conn),
        Err(e) => {
            ::log::error!("Création de la base impossible : {e}");
            None
        }
    }
}

// Appelée au démarrage de l'application.
pub fn init(app: &AppHandle) {
    let path = match db_path(app) {
        Ok(p) => p,
        Err(e) => {
            ::log::error!("Base de données : dossier introuvable : {e}");
            return;
        }
    };

    let conn = match open_checked(&path) {
        Ok(c) => c,
        Err(problem) => match recover(&path, &problem) {
            Some(c) => c,
            None => return,
        },
    };

    // Base plus récente que l'application : on n'y touche pas (ni sauvegarde, ni migration).
    if let Err(problem) = check_not_newer(&conn) {
        ::log::error!("Base de données non ouverte : {problem}");
        crate::bot::log(app, format!("Base de données non ouverte : {problem}"));
        return;
    }

    // La sauvegarde du jour est faite AVANT toute modification de la structure.
    daily_backup(&conn, &path);

    if let Err(e) = migrate(&conn) {
        ::log::error!("Préparation de la base impossible : {e}");
        return;
    }

    let state = app.state::<AppState>();
    *state.db.conn.lock().unwrap() = Some(conn);

    match state
        .db
        .with(|c| c.query_row("SELECT COUNT(*) FROM viewers", [], |r| r.get::<_, i64>(0)))
    {
        Ok(n) => ::log::info!("Base de données prête : {n} viewer(s) ({})", path.display()),
        Err(e) => ::log::warn!("{e}"),
    }
}

// Journalise les bonus de série.
pub fn announce(app: &AppHandle, rewards: Vec<StreakReward>) {
    if rewards.is_empty() {
        return;
    }
    let name = {
        let state = app.state::<AppState>();
        let n = state.bot.config.read().unwrap().points.name.clone();
        n
    };
    for r in rewards {
        crate::bot::log(
            app,
            format!(
                "Série : {} atteint {} streams d'affilée (+{} {})",
                r.display_name, r.streak, r.bonus, name
            ),
        );
    }
}

// Écrit les messages en attente toutes les 5 secondes.
pub async fn flusher(app: AppHandle) {
    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let (every, bonus) = {
            let state = app.state::<AppState>();
            let p = state.bot.config.read().unwrap().points.clone();
            (p.streak_every as i64, p.streak_bonus as i64)
        };
        let result = {
            let state = app.state::<AppState>();
            state.db.flush(every, bonus)
        };
        match result {
            Ok((_, rewards)) => announce(&app, rewards),
            Err(e) => ::log::warn!("{e}"),
        }
    }
}

// --- Liste des viewers pour l'interface ---

#[derive(Serialize)]
pub struct ViewerRow {
    twitch_id: String,
    login: String,
    display_name: String,
    first_seen: i64,
    last_seen: i64,
    first_follow: Option<i64>,
    last_follow: Option<i64>,
    messages: i64,
    minutes_present: i64,
    points: i64,
    streak: i64,           // série en cours (0 si elle est cassée)
    best_streak: i64,
    streams_attended: i64,
}

#[derive(Serialize)]
pub struct ViewersPage {
    rows: Vec<ViewerRow>,
    total: i64, // nombre total de viewers (hors streamer et bot)
}

#[tauri::command]
pub fn db_list_viewers(
    state: State<'_, AppState>,
    search: String,
    sort: String,
    limit: u32,
) -> Result<ViewersPage, String> {
    // Le streamer et le bot ne sont pas des viewers.
    let streamer_id = state.user_id_of(Role::Streamer).unwrap_or_default();
    let bot_id = state.user_id_of(Role::Bot).unwrap_or_default();
    let current = state.db.current_stream_id();

    // Le tri est choisi dans une liste fermée : jamais de texte venant de l'interface dans la requête.
    let order = match sort.as_str() {
        "messages" => "messages DESC",
        "presence" => "minutes_present DESC",
        "recent" => "last_seen DESC",
        "streak" => "streak_now DESC",
        "streams" => "streams_attended DESC",
        "name" => "login ASC",
        _ => "points DESC",
    };

    let escaped = search
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    let pattern = format!("%{escaped}%");
    let limit = limit.clamp(1, 500) as i64;

    let sql = format!(
        "SELECT twitch_id, login, display_name, first_seen, last_seen, first_follow,
                last_follow, messages, minutes_present, points,
                CASE WHEN last_stream_id IS NOT NULL AND last_stream_id >= ?5
                     THEN streak ELSE 0 END AS streak_now,
                best_streak, streams_attended
         FROM viewers
         WHERE twitch_id NOT IN (?1, ?2)
           AND (login LIKE ?3 ESCAPE '\\' OR display_name LIKE ?3 ESCAPE '\\')
         ORDER BY {order}, login ASC
         LIMIT ?4"
    );

    state.db.with(|conn| {
        // Une série est « vivante » si le viewer était au dernier stream terminé,
        // ou, pendant un direct, au stream précédent ou au stream en cours.
        let threshold: i64 = if current != 0 {
            previous_stream(conn, current)?.unwrap_or(0)
        } else {
            conn.query_row("SELECT COALESCE(MAX(id), 0) FROM streams", [], |r| r.get(0))?
        };

        let total: i64 = conn.query_row(
            "SELECT COUNT(*) FROM viewers WHERE twitch_id NOT IN (?1, ?2)",
            rusqlite::params![streamer_id, bot_id],
            |r| r.get(0),
        )?;

        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(
                rusqlite::params![streamer_id, bot_id, pattern, limit, threshold],
                |r| {
                    Ok(ViewerRow {
                        twitch_id: r.get(0)?,
                        login: r.get(1)?,
                        display_name: r.get(2)?,
                        first_seen: r.get(3)?,
                        last_seen: r.get(4)?,
                        first_follow: r.get(5)?,
                        last_follow: r.get(6)?,
                        messages: r.get(7)?,
                        minutes_present: r.get(8)?,
                        points: r.get(9)?,
                        streak: r.get(10)?,
                        best_streak: r.get(11)?,
                        streams_attended: r.get(12)?,
                    })
                },
            )?
            .collect::<rusqlite::Result<Vec<ViewerRow>>>()?;

        Ok(ViewersPage { rows, total })
    })
}

// --- Fonctions utilisées par les commandes de points ---

pub struct ViewerStats {
    pub points: i64,
    pub streak: i64, // série en cours (0 si elle est cassée)
    pub best_streak: i64,
    pub streams: i64,
    pub first_follow: Option<i64>,
    pub last_follow: Option<i64>,
}

// Crée la fiche du viewer si elle n'existe pas encore.
fn ensure_viewer(conn: &Connection, id: &str, login: &str, name: &str) -> rusqlite::Result<()> {
    let now = chrono::Utc::now().timestamp();
    conn.execute(
        "INSERT OR IGNORE INTO viewers (twitch_id, login, display_name, first_seen, last_seen)
         VALUES (?1, ?2, ?3, ?4, ?4)",
        rusqlite::params![id, login, name, now],
    )?;
    Ok(())
}

impl Db {
    // Solde d'un viewer (0 s'il n'est pas dans la base).
    pub fn balance(&self, id: &str) -> Result<i64, String> {
        self.with(|conn| {
            Ok(conn
                .query_row("SELECT points FROM viewers WHERE twitch_id = ?1", [id], |r| {
                    r.get::<_, i64>(0)
                })
                .optional()?
                .unwrap_or(0))
        })
    }

    // Débite `cost` points seulement si le solde suffit (une seule opération, sans risque
    // de passer sous zéro). Renvoie false si le solde est insuffisant.
    pub fn try_spend(&self, id: &str, cost: i64) -> Result<bool, String> {
        self.with(|conn| {
            let changed = conn.execute(
                "UPDATE viewers SET points = points - ?2 WHERE twitch_id = ?1 AND points >= ?2",
                rusqlite::params![id, cost],
            )?;
            Ok(changed == 1)
        })
    }

    pub fn refund(&self, id: &str, cost: i64) -> Result<(), String> {
        self.with(|conn| {
            conn.execute(
                "UPDATE viewers SET points = points + ?2 WHERE twitch_id = ?1",
                rusqlite::params![id, cost],
            )
            .map(|_| ())
        })
    }

    // Donne (delta > 0) ou retire (delta < 0) des points. Un retrait ne descend jamais sous 0.
    // Renvoie (variation réellement appliquée, nouveau solde).
    pub fn adjust_points(
        &self,
        id: &str,
        login: &str,
        name: &str,
        delta: i64,
    ) -> Result<(i64, i64), String> {
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            ensure_viewer(&tx, id, login, name)?;
            let balance: i64 = tx.query_row(
                "SELECT points FROM viewers WHERE twitch_id = ?1",
                [id],
                |r| r.get(0),
            )?;
            let applied = if delta < 0 { -(balance.min(-delta)) } else { delta };
            tx.execute(
                "UPDATE viewers SET points = points + ?2 WHERE twitch_id = ?1",
                rusqlite::params![id, applied],
            )?;
            tx.commit()?;
            Ok((applied, balance + applied))
        })
    }

    // Retrouve un viewer connu par son pseudo : (identifiant, nom affiché).
    pub fn find_by_login(&self, login: &str) -> Result<Option<(String, String)>, String> {
        self.with(|conn| {
            conn.query_row(
                "SELECT twitch_id, display_name FROM viewers WHERE login = ?1 COLLATE NOCASE",
                [login],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
        })
    }

    // Solde, séries et dates de follow d'un viewer.
    pub fn stats(&self, id: &str) -> Result<ViewerStats, String> {
        let current = self.current_stream_id();
        self.with(|conn| {
            // Même règle que dans la liste : une série est « vivante » si le viewer était
            // au dernier stream terminé (ou au précédent / en cours pendant un direct).
            let threshold: i64 = if current != 0 {
                previous_stream(conn, current)?.unwrap_or(0)
            } else {
                conn.query_row("SELECT COALESCE(MAX(id), 0) FROM streams", [], |r| r.get(0))?
            };
            let found = conn
                .query_row(
                    "SELECT points, streak, best_streak, streams_attended, last_stream_id,
                            first_follow, last_follow
                     FROM viewers WHERE twitch_id = ?1",
                    [id],
                    |r| {
                        let streak: i64 = r.get(1)?;
                        let last_stream: Option<i64> = r.get(4)?;
                        Ok(ViewerStats {
                            points: r.get(0)?,
                            streak: if last_stream.map_or(false, |s| s >= threshold) {
                                streak
                            } else {
                                0
                            },
                            best_streak: r.get(2)?,
                            streams: r.get(3)?,
                            first_follow: r.get(5)?,
                            last_follow: r.get(6)?,
                        })
                    },
                )
                .optional()?;
            Ok(found.unwrap_or(ViewerStats {
                points: 0,
                streak: 0,
                best_streak: 0,
                streams: 0,
                first_follow: None,
                last_follow: None,
            }))
        })
    }

    // Enregistre la date de follow actuelle (donnée par Twitch). Le premier follow est la plus
    // ancienne date connue. Renvoie (premier follow, dernier follow).
    pub fn record_follow(
        &self,
        id: &str,
        login: &str,
        name: &str,
        followed_at: i64,
    ) -> Result<(i64, i64), String> {
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            ensure_viewer(&tx, id, login, name)?;
            tx.execute(
                "UPDATE viewers SET
                     last_follow = ?2,
                     first_follow = CASE WHEN first_follow IS NULL OR ?2 < first_follow
                                         THEN ?2 ELSE first_follow END
                 WHERE twitch_id = ?1",
                rusqlite::params![id, followed_at],
            )?;
            let dates: (i64, i64) = tx.query_row(
                "SELECT first_follow, last_follow FROM viewers WHERE twitch_id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            tx.commit()?;
            Ok(dates)
        })
    }
}


// ===================== Bets (paris avec les points de chaîne) =====================

// Un des meilleurs parieurs d'une réponse.
#[derive(Serialize, Clone)]
pub struct TopBettor {
    pub name: String,
    pub stake: i64,
}

// Une réponse du bet, avec ses chiffres du moment.
#[derive(Serialize, Clone)]
pub struct BetOptionSnap {
    pub idx: i64,
    pub letter: String,
    pub label: String,
    pub total: i64,         // points misés sur cette réponse
    pub voters: i64,        // nombre de votants
    pub percent: f64,       // part de la cagnotte (0 à 100)
    pub odds: Option<f64>,  // cote = cagnotte / total (None tant que personne n'a voté dessus)
    pub top: Vec<TopBettor>, // les 3 plus grosses mises
}

// État complet d'un bet : sert à l'interface et, plus tard, à l'overlay OBS.
#[derive(Serialize, Clone)]
pub struct BetSnapshot {
    pub id: i64,
    pub question: String,
    pub status: String, // open, closed, resolved, cancelled
    pub created_at: i64,
    pub closes_at: Option<i64>, // réservé (fermeture automatique, compte à rebours)
    pub pot: i64,
    pub voters: i64,
    pub winner: Option<i64>,
    pub options: Vec<BetOptionSnap>,
}

pub enum VoteResult {
    Placed { option: i64, added: i64, stake: i64 },
    NotOpen,
    UnknownOption,
    OtherOption(i64), // le viewer a déjà misé sur une autre réponse
    TooLow,
    NoFunds(i64), // solde actuel
}

#[derive(Serialize, Clone)]
pub struct BetWinner {
    pub name: String,
    pub stake: i64,
    pub payout: i64,
}

#[derive(Serialize, Clone)]
pub struct BetOutcome {
    pub pot: i64,
    pub refunded: bool, // personne n'avait misé sur la réponse gagnante : tout est rendu
    pub winners: Vec<BetWinner>, // du plus gros parieur au plus petit
}

// 0 -> "A", 1 -> "B"…
pub fn letter(idx: i64) -> String {
    ((b'A' + idx.clamp(0, 25) as u8) as char).to_string()
}

// Partage la cagnotte entre les gagnants, proportionnellement à leur mise, en nombres entiers.
// `stakes` : (mise, ordre d'arrivée). Le total distribué est EXACTEMENT la cagnotte : les points
// restants après l'arrondi vers le bas vont à ceux dont la partie décimale perdue est la plus
// grande (à égalité, à celui qui a misé le premier).
pub fn split_pot(pot: i64, stakes: &[(i64, i64)]) -> Vec<i64> {
    let total: u128 = stakes.iter().map(|s| s.0 as u128).sum();
    if total == 0 {
        return vec![0; stakes.len()];
    }
    let mut out: Vec<i64> = Vec::with_capacity(stakes.len());
    let mut rest: Vec<u128> = Vec::with_capacity(stakes.len());
    for (stake, _) in stakes {
        let num = *stake as u128 * pot as u128;
        out.push((num / total) as i64);
        rest.push(num % total);
    }
    let mut left = pot - out.iter().sum::<i64>();
    let mut order: Vec<usize> = (0..stakes.len()).collect();
    order.sort_by(|&a, &b| {
        rest[b]
            .cmp(&rest[a])
            .then(stakes[a].1.cmp(&stakes[b].1))
            .then(a.cmp(&b))
    });
    for i in order {
        if left <= 0 {
            break;
        }
        out[i] += 1;
        left -= 1;
    }
    out
}

impl Db {
    // Crée un bet. Renvoie None s'il y en a déjà un en cours (ouvert ou fermé, pas terminé).
    pub fn bet_create(
        &self,
        question: &str,
        options: &[String],
        closes_at: Option<i64>,
    ) -> Result<Option<i64>, String> {
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            let active: i64 = tx.query_row(
                "SELECT COUNT(*) FROM bets WHERE status IN ('open', 'closed')",
                [],
                |r| r.get(0),
            )?;
            if active > 0 {
                return Ok(None);
            }
            let now = chrono::Utc::now().timestamp();
            tx.execute(
                "INSERT INTO bets (question, status, created_at, closes_at) VALUES (?1, 'open', ?2, ?3)",
                rusqlite::params![question, now, closes_at],
            )?;
            let id = tx.last_insert_rowid();
            for (i, label) in options.iter().enumerate() {
                tx.execute(
                    "INSERT INTO bet_options (bet_id, idx, label) VALUES (?1, ?2, ?3)",
                    rusqlite::params![id, i as i64, label],
                )?;
            }
            tx.commit()?;
            Ok(Some(id))
        })
    }

    // Le bet ouvert dont l'heure de fin est passée (fermeture automatique des votes).
    pub fn bet_due(&self) -> Result<Option<i64>, String> {
        self.with(|conn| {
            let now = chrono::Utc::now().timestamp();
            conn.query_row(
                "SELECT id FROM bets
                 WHERE status = 'open' AND closes_at IS NOT NULL AND closes_at <= ?1
                 ORDER BY id DESC LIMIT 1",
                [now],
                |r| r.get(0),
            )
            .optional()
        })
    }

    // Le bet en cours (ouvert ou fermé) : (identifiant, état).
    pub fn bet_active(&self) -> Result<Option<(i64, String)>, String> {
        self.with(|conn| {
            conn.query_row(
                "SELECT id, status FROM bets WHERE status IN ('open', 'closed')
                 ORDER BY id DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
        })
    }

    // Textes des réponses, dans l'ordre (A, B, C…).
    pub fn bet_options(&self, bet_id: i64) -> Result<Vec<String>, String> {
        self.with(|conn| {
            let mut stmt =
                conn.prepare("SELECT label FROM bet_options WHERE bet_id = ?1 ORDER BY idx")?;
            let rows = stmt.query_map([bet_id], |r| r.get::<_, String>(0))?;
            rows.collect()
        })
    }

    // Mise d'un viewer sur ce bet : (réponse, total misé).
    pub fn bet_vote_of(&self, bet_id: i64, id: &str) -> Result<Option<(i64, i64)>, String> {
        self.with(|conn| {
            conn.query_row(
                "SELECT option_idx, stake FROM bet_votes WHERE bet_id = ?1 AND twitch_id = ?2",
                rusqlite::params![bet_id, id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
        })
    }

    // Un vote. `amount` None = « tout ». Le débit des points et l'enregistrement de la mise se
    // font dans la même transaction : jamais de points perdus.
    pub fn bet_vote(
        &self,
        bet_id: i64,
        id: &str,
        option: i64,
        amount: Option<i64>,
        min_stake: i64,
    ) -> Result<VoteResult, String> {
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            // Ouvert, et pas passé l'heure de fin s'il y en a une.
            let state: Option<(String, Option<i64>)> = tx
                .query_row(
                    "SELECT status, closes_at FROM bets WHERE id = ?1",
                    [bet_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let now_s = chrono::Utc::now().timestamp();
            match state {
                Some((status, closes_at))
                    if status == "open" && closes_at.map_or(true, |c| now_s < c) => {}
                _ => return Ok(VoteResult::NotOpen),
            }
            let count: i64 = tx.query_row(
                "SELECT COUNT(*) FROM bet_options WHERE bet_id = ?1",
                [bet_id],
                |r| r.get(0),
            )?;
            if option < 0 || option >= count {
                return Ok(VoteResult::UnknownOption);
            }
            let existing: Option<i64> = tx
                .query_row(
                    "SELECT option_idx FROM bet_votes WHERE bet_id = ?1 AND twitch_id = ?2",
                    rusqlite::params![bet_id, id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(o) = existing {
                if o != option {
                    return Ok(VoteResult::OtherOption(o));
                }
            }
            let balance: i64 = tx
                .query_row("SELECT points FROM viewers WHERE twitch_id = ?1", [id], |r| {
                    r.get(0)
                })
                .optional()?
                .unwrap_or(0);
            let amount = amount.unwrap_or(balance);
            if amount < min_stake.max(1) {
                return Ok(VoteResult::TooLow);
            }
            if amount > balance {
                return Ok(VoteResult::NoFunds(balance));
            }
            let spent = tx.execute(
                "UPDATE viewers SET points = points - ?2 WHERE twitch_id = ?1 AND points >= ?2",
                rusqlite::params![id, amount],
            )?;
            if spent != 1 {
                return Ok(VoteResult::NoFunds(balance));
            }
            let now = chrono::Utc::now().timestamp_millis();
            tx.execute(
                "INSERT INTO bet_votes (bet_id, twitch_id, option_idx, stake, first_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(bet_id, twitch_id) DO UPDATE SET stake = stake + excluded.stake",
                rusqlite::params![bet_id, id, option, amount, now],
            )?;
            let stake: i64 = tx.query_row(
                "SELECT stake FROM bet_votes WHERE bet_id = ?1 AND twitch_id = ?2",
                rusqlite::params![bet_id, id],
                |r| r.get(0),
            )?;
            tx.commit()?;
            Ok(VoteResult::Placed {
                option,
                added: amount,
                stake,
            })
        })
    }

    // Ferme les votes. Renvoie false si le bet n'était pas ouvert.
    pub fn bet_close(&self, bet_id: i64) -> Result<bool, String> {
        self.with(|conn| {
            let now = chrono::Utc::now().timestamp();
            let n = conn.execute(
                "UPDATE bets SET status = 'closed', closed_at = ?2
                 WHERE id = ?1 AND status = 'open'",
                rusqlite::params![bet_id, now],
            )?;
            Ok(n == 1)
        })
    }

    // Annule le bet et rend toutes les mises. Renvoie le total rendu (None si déjà terminé).
    pub fn bet_cancel(&self, bet_id: i64) -> Result<Option<i64>, String> {
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            let status: Option<String> = tx
                .query_row("SELECT status FROM bets WHERE id = ?1", [bet_id], |r| r.get(0))
                .optional()?;
            if !matches!(status.as_deref(), Some("open") | Some("closed")) {
                return Ok(None);
            }
            let mut total = 0i64;
            {
                let mut stmt = tx.prepare(
                    "SELECT twitch_id, stake FROM bet_votes WHERE bet_id = ?1",
                )?;
                let votes: Vec<(String, i64)> = stmt
                    .query_map([bet_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<_, _>>()?;
                for (id, stake) in votes {
                    tx.execute(
                        "UPDATE viewers SET points = points + ?2 WHERE twitch_id = ?1",
                        rusqlite::params![id, stake],
                    )?;
                    tx.execute(
                        "UPDATE bet_votes SET payout = ?3 WHERE bet_id = ?1 AND twitch_id = ?2",
                        rusqlite::params![bet_id, id, stake],
                    )?;
                    total += stake;
                }
            }
            let now = chrono::Utc::now().timestamp();
            tx.execute(
                "UPDATE bets SET status = 'cancelled', resolved_at = ?2 WHERE id = ?1",
                rusqlite::params![bet_id, now],
            )?;
            tx.commit()?;
            Ok(Some(total))
        })
    }

    // Désigne la réponse gagnante et paie. None si le bet était déjà terminé ou annulé.
    pub fn bet_resolve(&self, bet_id: i64, winner: i64) -> Result<Option<BetOutcome>, String> {
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            let status: Option<String> = tx
                .query_row("SELECT status FROM bets WHERE id = ?1", [bet_id], |r| r.get(0))
                .optional()?;
            if !matches!(status.as_deref(), Some("open") | Some("closed")) {
                return Ok(None);
            }

            // (identifiant, nom, réponse, mise, ordre d'arrivée)
            let votes: Vec<(String, String, i64, i64, i64)> = {
                let mut stmt = tx.prepare(
                    "SELECT bv.twitch_id,
                            COALESCE(NULLIF(v.display_name, ''), v.login, bv.twitch_id),
                            bv.option_idx, bv.stake, bv.first_at
                     FROM bet_votes bv
                     LEFT JOIN viewers v ON v.twitch_id = bv.twitch_id
                     WHERE bv.bet_id = ?1
                     ORDER BY bv.stake DESC, bv.first_at ASC",
                )?;
                stmt.query_map([bet_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })?
                .collect::<Result<_, _>>()?
            };
            let pot: i64 = votes.iter().map(|v| v.3).sum();
            let winning: Vec<&(String, String, i64, i64, i64)> =
                votes.iter().filter(|v| v.2 == winner).collect();
            let win_total: i64 = winning.iter().map(|v| v.3).sum();

            let mut outcome = BetOutcome {
                pot,
                refunded: false,
                winners: Vec::new(),
            };
            if win_total == 0 {
                // Personne sur la bonne réponse : chacun récupère sa mise.
                outcome.refunded = true;
                for v in &votes {
                    tx.execute(
                        "UPDATE viewers SET points = points + ?2 WHERE twitch_id = ?1",
                        rusqlite::params![v.0, v.3],
                    )?;
                    tx.execute(
                        "UPDATE bet_votes SET payout = ?3 WHERE bet_id = ?1 AND twitch_id = ?2",
                        rusqlite::params![bet_id, v.0, v.3],
                    )?;
                }
            } else {
                let stakes: Vec<(i64, i64)> = winning.iter().map(|v| (v.3, v.4)).collect();
                let payouts = split_pot(pot, &stakes);
                for (v, payout) in winning.iter().zip(payouts) {
                    tx.execute(
                        "UPDATE viewers SET points = points + ?2 WHERE twitch_id = ?1",
                        rusqlite::params![v.0, payout],
                    )?;
                    tx.execute(
                        "UPDATE bet_votes SET payout = ?3 WHERE bet_id = ?1 AND twitch_id = ?2",
                        rusqlite::params![bet_id, v.0, payout],
                    )?;
                    outcome.winners.push(BetWinner {
                        name: v.1.clone(),
                        stake: v.3,
                        payout,
                    });
                }
            }
            let now = chrono::Utc::now().timestamp();
            tx.execute(
                "UPDATE bets SET status = 'resolved', winner = ?2, resolved_at = ?3,
                        closed_at = COALESCE(closed_at, ?3)
                 WHERE id = ?1",
                rusqlite::params![bet_id, winner, now],
            )?;
            tx.commit()?;
            Ok(Some(outcome))
        })
    }

    // État du dernier bet (en cours ou terminé), None s'il n'y en a jamais eu.
    pub fn bet_snapshot(&self) -> Result<Option<BetSnapshot>, String> {
        self.with(|conn| {
            let bet = conn
                .query_row(
                    "SELECT id, question, status, created_at, closes_at, winner
                     FROM bets ORDER BY id DESC LIMIT 1",
                    [],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                            r.get::<_, Option<i64>>(4)?,
                            r.get::<_, Option<i64>>(5)?,
                        ))
                    },
                )
                .optional()?;
            let Some((id, question, status, created_at, closes_at, winner)) = bet else {
                return Ok(None);
            };

            let labels: Vec<(i64, String)> = {
                let mut stmt = conn
                    .prepare("SELECT idx, label FROM bet_options WHERE bet_id = ?1 ORDER BY idx")?;
                stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<_, _>>()?
            };
            // (réponse, mise, nom), du plus gros au plus petit
            let votes: Vec<(i64, i64, String)> = {
                let mut stmt = conn.prepare(
                    "SELECT bv.option_idx, bv.stake,
                            COALESCE(NULLIF(v.display_name, ''), v.login, bv.twitch_id)
                     FROM bet_votes bv
                     LEFT JOIN viewers v ON v.twitch_id = bv.twitch_id
                     WHERE bv.bet_id = ?1
                     ORDER BY bv.stake DESC, bv.first_at ASC",
                )?;
                stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                    .collect::<Result<_, _>>()?
            };

            let pot: i64 = votes.iter().map(|v| v.1).sum();
            let options = labels
                .into_iter()
                .map(|(idx, label)| {
                    let mine: Vec<&(i64, i64, String)> =
                        votes.iter().filter(|v| v.0 == idx).collect();
                    let total: i64 = mine.iter().map(|v| v.1).sum();
                    BetOptionSnap {
                        idx,
                        letter: letter(idx),
                        label,
                        total,
                        voters: mine.len() as i64,
                        percent: if pot > 0 { total as f64 * 100.0 / pot as f64 } else { 0.0 },
                        odds: if total > 0 { Some(pot as f64 / total as f64) } else { None },
                        top: mine
                            .iter()
                            .take(3)
                            .map(|v| TopBettor {
                                name: v.2.clone(),
                                stake: v.1,
                            })
                            .collect(),
                    }
                })
                .collect();

            Ok(Some(BetSnapshot {
                id,
                question,
                status,
                created_at,
                closes_at,
                pot,
                voters: votes.len() as i64,
                winner,
                options,
            }))
        })
    }
}
