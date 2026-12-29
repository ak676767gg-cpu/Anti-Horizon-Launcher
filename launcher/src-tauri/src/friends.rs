// Friends: people who play with Anti Horizon, added by name, who see each other online and on which server (with a
// Join button), through the Anti Horizon service. Both have to add each other; until then it's a request. Settings
// can turn off showing yourself.
use crate::cosmetics::{call, call_as};
use crate::mc::Instance;
use reqwest::Method;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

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

/// A game that's open: its instance, the account it plays as, and what friends see ("Fabric 1.21.11").
struct Playing {
    id: String,
    uuid: String,
    version: String,
}

static PLAYING: Mutex<Vec<Playing>> = Mutex::new(Vec::new());
static LOOPING: AtomicBool = AtomicBool::new(false);

/// Each account that has a game open, with its newest game.
fn playing() -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for p in PLAYING.lock().unwrap().iter().rev() {
        if !out.iter().any(|(uuid, _)| *uuid == p.uuid) {
            out.push((p.uuid.clone(), p.version.clone()));
        }
    }
    out
}

fn who(uuid: &str) -> Option<&str> {
    Some(uuid).filter(|u| !u.is_empty())
}

async fn say() {
    if !crate::store::load_settings().friends_presence {
        return;
    }
    for (uuid, version) in playing() {
        let _ = call_as(who(&uuid), Method::POST, "/v1/presence", Some(json!({ "version": version }))).await;
    }
}

/// A game started: friends see you're playing (the client mod adds which server, once you join one). It's said as the
/// account that plays, whichever is picked in the launcher meanwhile.
pub fn online(id: &str, inst: &Instance, uuid: &str) {
    {
        let mut all = PLAYING.lock().unwrap();
        all.retain(|p| p.id != id);
        all.push(Playing { id: id.into(), uuid: uuid.into(), version: crate::discord::shown_name(inst) });
    }
    tauri::async_runtime::spawn(say());
    if LOOPING.swap(true, Ordering::SeqCst) {
        return;
    }
    // Again every two minutes while a game is open: the service forgets a player after three. (The client mod says
    // it every minute too, with the server.)
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(120)).await;
            if playing().is_empty() {
                LOOPING.store(false, Ordering::SeqCst);
                // One that started this very moment saw the loop still going.
                if playing().is_empty() || LOOPING.swap(true, Ordering::SeqCst) {
                    break;
                }
            }
            say().await;
        }
    });
}

/// A game closed. Once its account has no other open, friends see it offline straight away (otherwise it would take a
/// couple of minutes).
pub fn stopped(id: &str) {
    let uuid = {
        let mut all = PLAYING.lock().unwrap();
        let Some(i) = all.iter().position(|p| p.id == id) else { return };
        let gone = all.remove(i);
        if all.iter().any(|p| p.uuid == gone.uuid) { None } else { Some(gone.uuid) }
    };
    tauri::async_runtime::spawn(async move {
        match uuid {
            Some(uuid) => {
                let _ = call_as(who(&uuid), Method::DELETE, "/v1/presence", None).await;
            }
            None => say().await,
        }
    });
}

/// "Friends see you" was switched while playing: it counts now, not from the next game. The client mod is told too, or it
/// would go on saying which server you're on.
pub fn sharing_changed(on: bool) {
    tauri::async_runtime::spawn(async move {
        for (uuid, _) in playing() {
            if let Ok(account) = crate::auth::account_of(&uuid).await {
                crate::cosmetics::share_token(&account).await;
            }
            if !on {
                let _ = call_as(who(&uuid), Method::DELETE, "/v1/presence", None).await;
            }
        }
        say().await;
    });
}
