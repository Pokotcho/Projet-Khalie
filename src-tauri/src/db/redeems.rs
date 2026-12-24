// Redeems : commandes payantes utilisées par les viewers, gardées pour la fenêtre « Redeems ».
use serde::Serialize;

use super::Db;

const KEEP: i64 = 200; // on ne garde que les plus récents

#[derive(Serialize, Clone)]
pub struct Redeem {
    pub id: i64,
    pub at: i64,         // secondes
    pub viewer: String,  // pseudo affiché
    pub command: String, // nom de la commande, sans « ! »
    pub cost: i64,
}

impl Db {
    pub fn redeem_add(&self, viewer: &str, command: &str, cost: i64) -> Result<(), String> {
        self.with(|conn| {
            conn.execute(
                "INSERT INTO redeems (at, viewer, command, cost) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![chrono::Utc::now().timestamp(), viewer, command, cost],
            )?;
            conn.execute(
                "DELETE FROM redeems WHERE id <= (SELECT MAX(id) FROM redeems) - ?1",
                [KEEP],
            )?;
            Ok(())
        })
    }

    // Du plus récent au plus ancien.
    pub fn redeem_list(&self) -> Result<Vec<Redeem>, String> {
        self.with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, at, viewer, command, cost FROM redeems ORDER BY id DESC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(Redeem {
                    id: r.get(0)?,
                    at: r.get(1)?,
                    viewer: r.get(2)?,
                    command: r.get(3)?,
                    cost: r.get(4)?,
                })
            })?;
            rows.collect()
        })
    }

    pub fn redeem_delete(&self, id: i64) -> Result<(), String> {
        self.with(|conn| {
            conn.execute("DELETE FROM redeems WHERE id = ?1", [id])?;
            Ok(())
        })
    }

    pub fn redeem_clear(&self) -> Result<(), String> {
        self.with(|conn| {
            conn.execute("DELETE FROM redeems", [])?;
            Ok(())
        })
    }
}
