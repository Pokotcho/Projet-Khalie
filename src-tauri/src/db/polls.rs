// Sondages : base de données. Un sondage est gratuit (pas de points), un viewer = un vote définitif.
use rusqlite::OptionalExtension;
use serde::Serialize;

use super::{letter, BetOptionSnap, BetSnapshot, Db};

#[derive(Serialize, Clone)]
pub struct PollOptionSnap {
    pub idx: i64,
    pub letter: String,
    pub label: String,
    pub votes: i64,
    pub percent: f64, // part des votes (0 à 100)
}

// État d'un sondage, envoyé à l'interface (`poll-updated`).
#[derive(Serialize, Clone)]
pub struct PollSnapshot {
    pub id: i64,
    pub question: String,
    pub status: String, // open, ended, cancelled
    pub created_at: i64,
    pub closes_at: Option<i64>, // fin des votes (secondes), None = pas de limite
    pub total: i64,             // nombre de votes
    pub options: Vec<PollOptionSnap>,
    pub winners: Vec<i64>, // réponses en tête (plusieurs = égalité), vide s'il n'y a aucun vote
}

impl PollSnapshot {
    // Même forme qu'un bet pour l'overlay OBS : « total » = nombre de votes. Le sondage terminé
    // devient « resolved » (l'overlay affiche alors le résultat).
    pub fn to_overlay(&self) -> BetSnapshot {
        BetSnapshot {
            id: self.id,
            question: self.question.clone(),
            status: if self.status == "ended" { "resolved".into() } else { self.status.clone() },
            created_at: self.created_at,
            closes_at: self.closes_at,
            pot: self.total,
            voters: self.total,
            winner: None,
            options: self
                .options
                .iter()
                .map(|o| BetOptionSnap {
                    idx: o.idx,
                    letter: o.letter.clone(),
                    label: o.label.clone(),
                    total: o.votes,
                    voters: o.votes,
                    percent: o.percent,
                    odds: None,
                    top: Vec::new(),
                })
                .collect(),
        }
    }
}

pub enum PollVote {
    Placed(i64),        // vote enregistré (réponse)
    NotOpen,            // sondage fini ou heure de fin passée
    UnknownOption,      // cette réponse n'existe pas
    AlreadyVoted(i64),  // le viewer a déjà voté : sa réponse
}

impl Db {
    // Crée un sondage. Renvoie None s'il y en a déjà un ouvert.
    pub fn poll_create(
        &self,
        question: &str,
        options: &[String],
        closes_at: Option<i64>,
    ) -> Result<Option<i64>, String> {
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            let open: i64 = tx.query_row(
                "SELECT COUNT(*) FROM polls WHERE status = 'open'",
                [],
                |r| r.get(0),
            )?;
            if open > 0 {
                return Ok(None);
            }
            let now = chrono::Utc::now().timestamp();
            tx.execute(
                "INSERT INTO polls (question, status, created_at, closes_at) VALUES (?1, 'open', ?2, ?3)",
                rusqlite::params![question, now, closes_at],
            )?;
            let id = tx.last_insert_rowid();
            for (i, label) in options.iter().enumerate() {
                tx.execute(
                    "INSERT INTO poll_options (poll_id, idx, label) VALUES (?1, ?2, ?3)",
                    rusqlite::params![id, i as i64, label],
                )?;
            }
            tx.commit()?;
            Ok(Some(id))
        })
    }

    // Le sondage ouvert, s'il y en a un.
    pub fn poll_open(&self) -> Result<Option<i64>, String> {
        self.with(|conn| {
            conn.query_row(
                "SELECT id FROM polls WHERE status = 'open' ORDER BY id DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()
        })
    }

    // Le sondage ouvert dont l'heure de fin est passée.
    pub fn poll_due(&self) -> Result<Option<i64>, String> {
        self.with(|conn| {
            let now = chrono::Utc::now().timestamp();
            conn.query_row(
                "SELECT id FROM polls
                 WHERE status = 'open' AND closes_at IS NOT NULL AND closes_at <= ?1
                 ORDER BY id DESC LIMIT 1",
                [now],
                |r| r.get(0),
            )
            .optional()
        })
    }

    pub fn poll_options(&self, poll_id: i64) -> Result<Vec<String>, String> {
        self.with(|conn| {
            let mut stmt =
                conn.prepare("SELECT label FROM poll_options WHERE poll_id = ?1 ORDER BY idx")?;
            let rows = stmt.query_map([poll_id], |r| r.get::<_, String>(0))?;
            rows.collect()
        })
    }

    // Un vote. Définitif : revoter ne change rien et renvoie la réponse déjà choisie.
    pub fn poll_vote(&self, poll_id: i64, id: &str, option: i64) -> Result<PollVote, String> {
        self.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            let state: Option<(String, Option<i64>)> = tx
                .query_row(
                    "SELECT status, closes_at FROM polls WHERE id = ?1",
                    [poll_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let now_s = chrono::Utc::now().timestamp();
            match state {
                Some((status, closes_at))
                    if status == "open" && closes_at.map_or(true, |c| now_s < c) => {}
                _ => return Ok(PollVote::NotOpen),
            }
            let count: i64 = tx.query_row(
                "SELECT COUNT(*) FROM poll_options WHERE poll_id = ?1",
                [poll_id],
                |r| r.get(0),
            )?;
            if option < 0 || option >= count {
                return Ok(PollVote::UnknownOption);
            }
            let existing: Option<i64> = tx
                .query_row(
                    "SELECT option_idx FROM poll_votes WHERE poll_id = ?1 AND twitch_id = ?2",
                    rusqlite::params![poll_id, id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(o) = existing {
                return Ok(PollVote::AlreadyVoted(o));
            }
            tx.execute(
                "INSERT INTO poll_votes (poll_id, twitch_id, option_idx, voted_at)
                 VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![poll_id, id, option, chrono::Utc::now().timestamp_millis()],
            )?;
            tx.commit()?;
            Ok(PollVote::Placed(option))
        })
    }

    // Termine le sondage (résultat affiché). Renvoie false s'il n'était pas ouvert.
    pub fn poll_end(&self, poll_id: i64) -> Result<bool, String> {
        self.with(|conn| {
            let n = conn.execute(
                "UPDATE polls SET status = 'ended', ended_at = ?2 WHERE id = ?1 AND status = 'open'",
                rusqlite::params![poll_id, chrono::Utc::now().timestamp()],
            )?;
            Ok(n == 1)
        })
    }

    pub fn poll_cancel(&self, poll_id: i64) -> Result<bool, String> {
        self.with(|conn| {
            let n = conn.execute(
                "UPDATE polls SET status = 'cancelled', ended_at = ?2 WHERE id = ?1 AND status = 'open'",
                rusqlite::params![poll_id, chrono::Utc::now().timestamp()],
            )?;
            Ok(n == 1)
        })
    }

    // État du dernier sondage (en cours ou terminé), None s'il n'y en a jamais eu.
    pub fn poll_snapshot(&self) -> Result<Option<PollSnapshot>, String> {
        self.with(|conn| {
            let poll = conn
                .query_row(
                    "SELECT id, question, status, created_at, closes_at
                     FROM polls ORDER BY id DESC LIMIT 1",
                    [],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                            r.get::<_, Option<i64>>(4)?,
                        ))
                    },
                )
                .optional()?;
            let Some((id, question, status, created_at, closes_at)) = poll else {
                return Ok(None);
            };
            let labels: Vec<(i64, String)> = {
                let mut stmt = conn.prepare(
                    "SELECT idx, label FROM poll_options WHERE poll_id = ?1 ORDER BY idx",
                )?;
                stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<_, _>>()?
            };
            let counts: Vec<(i64, i64)> = {
                let mut stmt = conn.prepare(
                    "SELECT option_idx, COUNT(*) FROM poll_votes WHERE poll_id = ?1 GROUP BY option_idx",
                )?;
                stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<_, _>>()?
            };
            let votes_of = |idx: i64| counts.iter().find(|c| c.0 == idx).map_or(0, |c| c.1);
            let total: i64 = counts.iter().map(|c| c.1).sum();
            let best = labels.iter().map(|(idx, _)| votes_of(*idx)).max().unwrap_or(0);
            let winners = if best > 0 {
                labels
                    .iter()
                    .filter(|(idx, _)| votes_of(*idx) == best)
                    .map(|(idx, _)| *idx)
                    .collect()
            } else {
                Vec::new()
            };
            let options = labels
                .into_iter()
                .map(|(idx, label)| {
                    let votes = votes_of(idx);
                    PollOptionSnap {
                        idx,
                        letter: letter(idx),
                        label,
                        votes,
                        percent: if total > 0 { votes as f64 * 100.0 / total as f64 } else { 0.0 },
                    }
                })
                .collect();
            Ok(Some(PollSnapshot {
                id,
                question,
                status,
                created_at,
                closes_at,
                total,
                options,
                winners,
            }))
        })
    }
}
