// Fenêtre « Redeems » : liste des commandes payantes utilisées par les viewers.
// Fenêtre séparée et minimaliste, pour le streamer seulement (elle n'apparaît pas sur le stream).
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::db::Redeem;
use crate::AppState;

const WINDOW: &str = "redeems";

fn send_list(app: &AppHandle) {
    if let Ok(list) = app.state::<AppState>().db.redeem_list() {
        let _ = app.emit("redeems-updated", list);
    }
}

// Appelé par le moteur quand une commande payante réussit.
pub fn record(app: &AppHandle, viewer: &str, command: &str, cost: i64) {
    if let Err(e) = app.state::<AppState>().db.redeem_add(viewer, command, cost) {
        super::log(app, format!("Redeems : {e}"));
        return;
    }
    send_list(app);
}

// Ferme la fenêtre des redeems en même temps que la fenêtre principale.
pub fn watch_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let handle = app.clone();
        main.on_window_event(move |event| {
            if let tauri::WindowEvent::Destroyed = event {
                handle.exit(0);
            }
        });
    }
}

#[tauri::command]
pub fn redeems_list(app: AppHandle) -> Result<Vec<Redeem>, String> {
    app.state::<AppState>().db.redeem_list()
}

#[tauri::command]
pub fn redeem_dismiss(app: AppHandle, id: i64) -> Result<(), String> {
    app.state::<AppState>().db.redeem_delete(id)?;
    send_list(&app);
    Ok(())
}

#[tauri::command]
pub fn redeems_clear(app: AppHandle) -> Result<(), String> {
    app.state::<AppState>().db.redeem_clear()?;
    send_list(&app);
    Ok(())
}

// Ouvre la fenêtre (ou la ferme si elle est déjà ouverte). Renvoie true si elle est ouverte ensuite.
// `async` : sous Windows, créer une fenêtre depuis une commande synchrone peut bloquer l'application.
#[tauri::command]
pub async fn redeems_toggle_window(app: AppHandle) -> Result<bool, String> {
    if let Some(window) = app.get_webview_window(WINDOW) {
        window.close().map_err(|e| e.to_string())?;
        return Ok(false);
    }
    WebviewWindowBuilder::new(&app, WINDOW, WebviewUrl::App("redeems.html".into()))
        .title("Redeems")
        .decorations(false) // barre de titre à nous, comme la fenêtre principale
        .inner_size(320.0, 440.0)
        .min_inner_size(220.0, 140.0)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(true)
}
