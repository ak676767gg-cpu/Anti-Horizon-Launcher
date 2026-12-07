// Friends: people who play with Anti Horizon, added by name, who see each other online and on which server (with a
// Join button), through the Anti Horizon service. Both have to add each other; until then it's a request. Settings
// can turn off showing yourself.
use crate::cosmetics::call;
use crate::mc::Instance;
use reqwest::Method;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};

#[tauri::command]
pub async fn friends_get() -> Result<Value, String> {
    call(Method::GET, "/v1/friends", None).await
}

/// Asks someone to be friends (or says yes to their request): by their Minecraft name, or their player ID.
#[tauri::command]
pub async fn friend_add(name: String) -> Result<Value, String> {
    let name = name.trim();
    let body = if name.len() == 32 && name.chars().all(|c| c.is_ascii_hexdigit()) { json!({ "uuid": name }) } else { json!({ "name": name }) };
    call(Method::POST, "/v1/friends", Some(body)).await
}

/// Removes a friend, takes back a request, or turns one down.
#[tauri::command]
pub async fn friend_remove(uuid: String) -> Result<Value, String> {
    if uuid.len() != 32 || !uuid.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("That isn't a player ID.".into());
    }
    call(Method::DELETE, &format!("/v1/friends/{}", uuid.to_lowercase()), None).await
}

/// A game started: friends see you're playing (the client mod adds which server, once you join one).
pub fn online(inst: &Instance) {
    if !crate::store::load_settings().friends_presence {
        return;
    }
    let version = crate::discord::shown_name(inst);
    if LOOPING.swap(true, Ordering::SeqCst) {
        // Already saying so for another game: just the new version, once.
        tauri::async_runtime::spawn(async move {
            let _ = call(Method::POST, "/v1/presence", Some(json!({ "version": version }))).await;
        });
        return;
    }
    // Again every two minutes while a game is open: the service forgets a player after three. (The client mod says
    // it every minute too, with the server.)
    tauri::async_runtime::spawn(async move {
        loop {
            let _ = call(Method::POST, "/v1/presence", Some(json!({ "version": version }))).await;
            tokio::time::sleep(std::time::Duration::from_secs(120)).await;
            if !crate::mc::any_running() || !crate::store::load_settings().friends_presence {
                break;
            }
        }
        LOOPING.store(false, Ordering::SeqCst);
    });
}

static LOOPING: AtomicBool = AtomicBool::new(false);

/// Every game closed: friends see you offline straight away (otherwise it would take a couple of minutes).
pub fn offline() {
    tauri::async_runtime::spawn(async move {
        let _ = call(Method::DELETE, "/v1/presence", None).await;
    });
}
