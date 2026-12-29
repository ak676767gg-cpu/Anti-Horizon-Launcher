// Party: friends start Minecraft together on one mod setup and one server, through the Anti Horizon service
// (cosmetics/service/src/party.js). The leader shares an instance as a share code; the others get it with the code,
// say they're ready, and every game starts when the leader presses Start.
use reqwest::Method;
use serde_json::{json, Value};

/// Asks the service about the party. Every answer says which voice call is the party's now, or that you're in none.
async fn call(method: Method, path: &str, body: Option<Value>) -> Result<Value, String> {
    let answer = crate::cosmetics::call(method, path, body).await?;
    crate::voice::party_is(&answer);
    Ok(answer)
}

fn player(uuid: &str) -> Result<String, String> {
    if uuid.len() == 32 && uuid.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(uuid.to_lowercase())
    } else {
        Err("That isn't a player ID.".into())
    }
}

fn party_id(id: &str) -> Result<&str, String> {
    if id.len() == 12 && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()) {
        Ok(id)
    } else {
        Err("That party isn't there any more.".into())
    }
}

#[tauri::command]
pub async fn party_get() -> Result<Value, String> {
    call(Method::GET, "/v1/party", None).await
}

/// Starts a party (or, as its leader, changes it): a name, the share code with the mod setup, and the server.
#[tauri::command]
pub async fn party_set(create: bool, label: String, share: String, server: String) -> Result<Value, String> {
    let body = json!({ "label": label.trim(), "share": share.trim(), "server": server.trim() });
    call(if create { Method::POST } else { Method::PUT }, "/v1/party", Some(body)).await
}

#[tauri::command]
pub async fn party_invite(uuid: String) -> Result<Value, String> {
    call(Method::POST, "/v1/party/invite", Some(json!({ "uuid": player(&uuid)? }))).await
}

#[tauri::command]
pub async fn party_remove(uuid: String) -> Result<Value, String> {
    call(Method::POST, "/v1/party/remove", Some(json!({ "uuid": player(&uuid)? }))).await
}

/// Says yes (or no) to an invite.
#[tauri::command]
pub async fn party_answer(party: String, yes: bool) -> Result<Value, String> {
    let path = if yes { "/v1/party/join" } else { "/v1/party/decline" };
    call(Method::POST, path, Some(json!({ "party": party_id(&party)? }))).await
}

#[tauri::command]
pub async fn party_leave() -> Result<Value, String> {
    // Out of the call straight away, even if the service can't be reached.
    crate::voice::party_is(&Value::Null);
    call(Method::POST, "/v1/party/leave", None).await
}

#[tauri::command]
pub async fn party_ready(ready: bool) -> Result<Value, String> {
    call(Method::POST, "/v1/party/ready", Some(json!({ "ready": ready }))).await
}

#[tauri::command]
pub async fn party_start() -> Result<Value, String> {
    call(Method::POST, "/v1/party/start", None).await
}
