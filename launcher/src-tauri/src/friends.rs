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
    call(Method::DELETE, &format!("/v1/friends/{}", player(&uuid)?), None).await
}

fn player(uuid: &str) -> Result<String, String> {
    if uuid.len() != 32 || !uuid.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("That isn't a player ID.".into());
    }
    Ok(uuid.to_lowercase())
}

// Messages with friends: the same conversations as the game's Friends page, through the same service.

/// Who wrote last, what's unread, and whether messages are off or stopped by our team.
#[tauri::command]
pub async fn chat_get() -> Result<Value, String> {
    call(Method::GET, "/v1/chat", None).await
}

/// One conversation, 50 messages at a time: the newest, or the ones before a message.
#[tauri::command]
pub async fn chat_history(uuid: String, before: Option<u64>) -> Result<Value, String> {
    let id = player(&uuid)?;
    let path = match before {
        Some(b) => format!("/v1/chat/{id}?before={b}"),
        None => format!("/v1/chat/{id}"),
    };
    call(Method::GET, &path, None).await
}

/// Writes to a friend. The token makes sending again after a lost answer safe: the service keeps one copy.
#[tauri::command]
pub async fn chat_send(uuid: String, text: String, token: String) -> Result<Value, String> {
    let id = player(&uuid)?;
    call(Method::POST, &format!("/v1/chat/{id}"), Some(json!({ "text": text, "token": token }))).await
}

#[tauri::command]
pub async fn chat_seen(uuid: String, upto: u64) -> Result<Value, String> {
    let id = player(&uuid)?;
    call(Method::POST, &format!("/v1/chat/{id}/seen"), Some(json!({ "upto": upto }))).await
}

#[tauri::command]
pub async fn chat_off(off: bool) -> Result<Value, String> {
    call(Method::PUT, "/v1/chat", Some(json!({ "off": off }))).await
}

/// Blocks a player: no longer friends, and nothing of theirs reaches you.
#[tauri::command]
pub async fn chat_block(uuid: String) -> Result<Value, String> {
    call(Method::POST, "/v1/blocks", Some(json!({ "uuid": player(&uuid)? }))).await
}

/// Tells our team about a player, with the last 30 messages between you, and blocks them too if asked.
#[tauri::command]
pub async fn chat_report(uuid: String, reason: String, block: bool) -> Result<Value, String> {
    call(Method::POST, "/v1/reports", Some(json!({ "uuid": player(&uuid)?, "reason": reason, "block": block }))).await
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
