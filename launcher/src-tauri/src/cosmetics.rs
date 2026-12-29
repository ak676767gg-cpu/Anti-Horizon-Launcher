// Anti-Horizon cosmetics: the cape, wings and head piece you wear, saved with the cosmetics service so other players
// with the Anti-Horizon client see them too.
//
// Signing in to the service uses the account's player certificate, the key pair Minecraft signs chat with: the
// launcher gets it from Mojang, signs the service's one-time challenge with the private key, and sends the
// certificate (the public key, with Mojang's signature saying whose it is) and that signature. The service checks
// both without asking Mojang anything. Your Minecraft token only ever goes to Mojang, and the private key never
// leaves this PC. The service's own token (cosmetics, friends, chat and the store, never your Minecraft account) lasts
// 30 days, is saved like the accounts are, and goes when the account is signed out.
//
// After a change the launcher also writes ~/.anti-horizon/cosmetics-me.json, which the client mod watches, so the
// new look shows in a game that's already open within a couple of seconds.
//
// Capes are free. Wings and head pieces are free, unlocked by a community goal, or bought in the store at
// anti-horizon.com/store: the service only lets an account wear a paid one it owns, and says which it owns.
use crate::net::{bytes_of, client, json_of};
use crate::store::{e, read_json, root, write_json, write_private};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

const SERVICE: &str = "https://cosmetics.anti-horizon.com";
const CERTIFICATES: &str = "https://api.minecraftservices.com/player/certificates";

pub(crate) fn service() -> String {
    // The development copy can be pointed at a local copy of the service; releases always use the real one.
    #[cfg(debug_assertions)]
    if let Ok(url) = std::env::var("AH_COSMETICS") {
        return url.trim_end_matches('/').to_string();
    }
    SERVICE.to_string()
}

fn certificates_url() -> String {
    #[cfg(debug_assertions)]
    if let Ok(url) = std::env::var("AH_MOJANG_CERTS") {
        return url;
    }
    CERTIFICATES.to_string()
}

/// Standard base64, as inside a PEM block (line breaks skipped).
pub(crate) fn unbase64(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// The base64 between a PEM block's BEGIN and END lines.
fn pem_body(text: &str) -> String {
    text.lines().map(str::trim).filter(|l| !l.starts_with("-----")).collect()
}

/// One player's cosmetics: the ID of each, or nothing.
#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
pub struct Look {
    #[serde(default)]
    pub cape: Option<String>,
    #[serde(default)]
    pub wings: Option<String>,
    #[serde(default)]
    pub head: Option<String>,
    #[serde(default)]
    pub trail: Option<String>,
    #[serde(default)]
    pub pet: Option<String>,
}

#[derive(Serialize)]
pub struct Mine {
    /// The account's name, or nothing when no account is added yet (the window then only previews).
    name: Option<String>,
    /// Why the cosmetics service didn't let this account in, when it didn't (the window shows it).
    problem: Option<String>,
    look: Look,
    /// The paid pieces this account owns: [{slot, id}].
    owned: Value,
    /// What the store says about each piece (free, paid, goal...), or null when it can't be reached.
    store: Value,
}

/// Why a call to the service didn't work: it couldn't be reached (keep going on this PC), or it said no.
enum Fail {
    Offline(String),
    Refused(String),
}

#[derive(Serialize, Deserialize, Clone)]
struct Token {
    token: String,
    expires: u64,
}

/// Held while the saved tokens are read, changed and saved.
static TOKENS: Mutex<()> = Mutex::new(());
/// The most the service sends in one file (the client mod and the voice library are both far smaller).
const FILE_MAX: usize = 128 << 20;

fn tokens_path() -> PathBuf {
    root().join("cosmetics-tokens.dat")
}

fn load_tokens() -> HashMap<String, Token> {
    let sealed = crate::auth::load_sealed(&tokens_path()).and_then(|raw| serde_json::from_slice(&raw).ok());
    // Launchers before 0.9.1 kept them unencrypted.
    sealed.or_else(|| read_json(&root().join("cosmetics-tokens.json"))).unwrap_or_default()
}

fn change_tokens(f: impl FnOnce(&mut HashMap<String, Token>)) -> Result<(), String> {
    let _one = TOKENS.lock().unwrap_or_else(|p| p.into_inner());
    let mut all = load_tokens();
    f(&mut all);
    crate::auth::save_sealed(&tokens_path(), &serde_json::to_vec(&all).map_err(e)?)?;
    let _ = std::fs::remove_file(root().join("cosmetics-tokens.json"));
    Ok(())
}

fn plain(uuid: &str) -> String {
    uuid.replace('-', "").to_lowercase()
}

/// The file the client mod reads its token from.
fn service_file() -> PathBuf {
    crate::platform::home().join(".anti-horizon").join("service.json")
}

/// Signs an account out of the service: its token goes from this PC, and the service stops taking it.
pub(crate) fn forget(uuid: &str) {
    let mut old = None;
    let _ = change_tokens(|all| old = all.remove(uuid));
    let shared = read_json::<Value>(&service_file());
    if shared.is_some_and(|v| v.get("uuid").and_then(Value::as_str) == Some(plain(uuid).as_str())) {
        let _ = std::fs::remove_file(service_file());
    }
    if let Some(t) = old {
        tauri::async_runtime::spawn(async move {
            let _ = client().post(format!("{}/v1/logout", service())).bearer_auth(t.token).send().await;
        });
    }
}

/// A service token for this account: the saved one while it has a day left, else a new sign-in.
async fn token(account: &crate::auth::Account, fresh: bool) -> Result<String, Fail> {
    if !fresh {
        if let Some(t) = load_tokens().get(&account.uuid) {
            if t.expires > crate::mc::now() + 86_400 {
                crate::console::hide(&t.token);
                return Ok(t.token.clone());
            }
        }
    }
    let svc = service();
    let offline = |err: reqwest::Error| Fail::Offline(format!("Couldn't reach the cosmetics service ({err})"));
    let refused = |msg: &str| Fail::Refused(msg.to_string());
    let start = client().post(format!("{svc}/v1/login/challenge")).send().await.map_err(offline)?;
    if !start.status().is_success() {
        return Err(Fail::Offline(format!("The cosmetics service had a problem (HTTP {}).", start.status().as_u16())));
    }
    let start: Value = json_of(start).await.map_err(Fail::Offline)?;
    let challenge = start.get("challenge").and_then(Value::as_str).ok_or_else(|| refused("The cosmetics service didn't answer properly."))?;

    // The account's player certificate, from Mojang.
    let got = client()
        .post(certificates_url())
        .bearer_auth(&account.mc_token)
        .body("")
        .send()
        .await
        .map_err(|err| Fail::Offline(format!("Couldn't reach Mojang ({err})")))?;
    // Only a refused sign-in is about the account; anything else is Mojang having trouble.
    if !got.status().is_success() && !matches!(got.status().as_u16(), 401 | 403) {
        return Err(Fail::Offline(format!("Mojang had a problem (HTTP {})", got.status().as_u16())));
    }
    if !got.status().is_success() {
        return Err(Fail::Refused(format!(
            "Mojang didn't hand over this account's player key (HTTP {}). Sign in to the account again from Accounts.",
            got.status().as_u16()
        )));
    }
    let cert: Value = json_of(got).await.map_err(Fail::Offline)?;
    let text = |path: &[&str]| path.iter().try_fold(&cert, |v, k| v.get(*k)).and_then(Value::as_str);
    let (Some(private), Some(public), Some(key_signature), Some(expires_at)) =
        (text(&["keyPair", "privateKey"]), text(&["keyPair", "publicKey"]), text(&["publicKeySignatureV2"]), text(&["expiresAt"]))
    else {
        return Err(refused("Mojang's player key came back incomplete."));
    };

    // The challenge, signed with the private key, in words that can't mean anything anywhere else.
    let uuid = plain(&account.uuid);
    let pair = unbase64(&pem_body(private))
        .and_then(|der| ring::signature::RsaKeyPair::from_pkcs8(&der).ok())
        .ok_or_else(|| refused("Mojang's player key couldn't be read."))?;
    let mut signature = vec![0u8; pair.public().modulus_len()];
    pair.sign(
        &ring::signature::RSA_PKCS1_SHA256,
        &ring::rand::SystemRandom::new(),
        format!("anti-horizon-cosmetics|{challenge}|{uuid}").as_bytes(),
        &mut signature,
    )
    .map_err(|_| refused("Couldn't sign with the player key."))?;

    let done = client()
        .post(format!("{svc}/v1/login/key"))
        .json(&json!({
            "uuid": uuid, "name": account.name, "challenge": challenge, "expiresAt": expires_at,
            "publicKey": pem_body(public), "keySignature": key_signature, "signature": crate::installed::base64(&signature),
        }))
        .send()
        .await
        .map_err(offline)?;
    let status = done.status();
    if status.is_server_error() {
        return Err(Fail::Offline(format!("The cosmetics service had a problem (HTTP {}).", status.as_u16())));
    }
    let v: Value = json_of(done).await.map_err(Fail::Offline)?;
    if !status.is_success() {
        let why = v.get("error").and_then(Value::as_str).unwrap_or("it said no");
        return Err(Fail::Refused(format!("The cosmetics service couldn't confirm your account: {why}.")));
    }
    let t = Token {
        token: v.get("token").and_then(Value::as_str).ok_or_else(|| refused("No token came back."))?.to_string(),
        expires: v.get("expires").and_then(Value::as_u64).unwrap_or(0),
    };
    crate::console::hide(&t.token);
    // Signed out while this was on its way: nothing is kept.
    if cfg!(test) || crate::auth::added(&account.uuid) {
        change_tokens(|all| {
            all.insert(account.uuid.clone(), t.clone());
        })
        .map_err(Fail::Offline)?;
    }
    Ok(t.token)
}

/// Calls the service as this account, signing in again once if the saved token was turned away. Its answer: the look,
/// and which paid pieces the account owns.
async fn signed(account: &crate::auth::Account, method: reqwest::Method, body: Option<&Look>) -> Result<(Look, Value), Fail> {
    for attempt in 0..2 {
        let t = token(account, attempt == 1).await?;
        let mut req = client().request(method.clone(), format!("{}/v1/me", service())).bearer_auth(&t);
        if let Some(b) = body {
            req = req.json(b);
        }
        let res = req.send().await.map_err(|err| Fail::Offline(format!("Couldn't reach the cosmetics service ({err})")))?;
        if res.status().as_u16() == 401 && attempt == 0 {
            continue;
        }
        if res.status().is_server_error() {
            return Err(Fail::Offline(format!("The cosmetics service had a problem (HTTP {}).", res.status().as_u16())));
        }
        if !res.status().is_success() {
            let msg = json_of::<Value>(res).await.ok().and_then(|v| v.get("error").and_then(Value::as_str).map(String::from));
            return Err(Fail::Refused(msg.unwrap_or_else(|| "The cosmetics service said no.".into())));
        }
        let v: Value = json_of(res).await.map_err(Fail::Offline)?;
        let owned = v.get("owned").cloned().unwrap_or_else(|| json!([]));
        let look = serde_json::from_value(v).map_err(|err| Fail::Offline(e(err)))?;
        return Ok((look, owned));
    }
    Err(Fail::Refused("The cosmetics service didn't accept the sign-in.".into()))
}

/// Any other call to the service as the selected account (friends, presence), signing in again once if needed.
pub(crate) async fn call(method: reqwest::Method, path: &str, body: Option<Value>) -> Result<Value, String> {
    call_as(None, method, path, body).await
}

/// The same as one account in particular (the one a running game plays as).
pub(crate) async fn call_as(who: Option<&str>, method: reqwest::Method, path: &str, body: Option<Value>) -> Result<Value, String> {
    let account = match who {
        Some(uuid) => crate::auth::account_of(uuid).await?,
        None => crate::auth::account_for_launch().await?,
    };
    for attempt in 0..2 {
        let t = token(&account, attempt == 1).await.map_err(|f| match f {
            Fail::Offline(m) | Fail::Refused(m) => m,
        })?;
        let mut req = client().request(method.clone(), format!("{}{path}", service())).bearer_auth(&t);
        if let Some(b) = &body {
            req = req.json(b);
        }
        let res = req.send().await.map_err(|err| format!("Couldn't reach the Anti Horizon service ({err})"))?;
        let status = res.status();
        if status.as_u16() == 401 && attempt == 0 {
            continue;
        }
        let v: Value = json_of(res).await.unwrap_or(Value::Null);
        if !status.is_success() {
            return Err(v.get("error").and_then(Value::as_str).map(String::from).unwrap_or_else(|| format!("The Anti Horizon service said no (HTTP {}).", status.as_u16())));
        }
        return Ok(v);
    }
    Err("The Anti Horizon service didn't accept the sign-in.".into())
}

/// A file from the service as the selected account (the client mod's jar), signing in again once if needed.
pub(crate) async fn fetch_bytes(path: &str) -> Result<Vec<u8>, String> {
    let account = crate::auth::account_for_launch().await?;
    for attempt in 0..2 {
        let t = token(&account, attempt == 1).await.map_err(|f| match f {
            Fail::Offline(m) | Fail::Refused(m) => m,
        })?;
        let res = client().get(format!("{}{path}", service())).bearer_auth(&t).send().await.map_err(e)?;
        if res.status().as_u16() == 401 && attempt == 0 {
            continue;
        }
        if !res.status().is_success() {
            return Err(format!("The Anti Horizon service said no (HTTP {}).", res.status().as_u16()));
        }
        return bytes_of(res, FILE_MAX).await;
    }
    Err("The Anti Horizon service didn't accept the sign-in.".into())
}

/// Hands the client mod a service token for this account (~/.anti-horizon/service.json), so its Presets tab can
/// change your cosmetics and it can tell friends which server you're on. It's the launcher's own token. Quietly does
/// nothing when the service can't be reached.
pub(crate) async fn share_token(account: &crate::auth::Account) {
    let _ = send_waiting(account).await;
    let Ok(t) = token(account, false).await else { return };
    if !crate::auth::added(&account.uuid) {
        return;
    }
    let expires = load_tokens().get(&account.uuid).map(|x| x.expires).unwrap_or(0);
    let share = crate::store::load_settings().friends_presence;
    let v = json!({ "uuid": plain(&account.uuid), "token": t, "expires": expires, "shareServer": share });
    let _ = write_private(&service_file(), v.to_string().as_bytes());
}

/// What the store says about each wing and head piece (public, no sign-in).
async fn store_items() -> Value {
    let res = client().get(format!("{}/v1/store", service())).send().await;
    match res {
        Ok(r) if r.status().is_success() => json_of::<Value>(r).await.unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

/// Tells an open game straight away (the client mod watches this file).
fn tell_game(uuid: &str, look: &Look) {
    tell_game_as(uuid, look, false);
}

/// waiting: the service doesn't have this look yet, so the game shouldn't take the service's older one for it.
fn tell_game_as(uuid: &str, look: &Look, waiting: bool) {
    let path = crate::platform::home().join(".anti-horizon").join("cosmetics-me.json");
    let mut v = serde_json::to_value(look).unwrap_or_default();
    v["uuid"] = json!(uuid);
    if waiting {
        v["waiting"] = json!(true);
    }
    let _ = write_json(&path, &v);
}

/// What each account owned when the service last said so, for when it doesn't answer.
fn owned_file() -> PathBuf {
    crate::store::root().join("owned.json")
}

fn owned_before(uuid: &str) -> Value {
    read_json::<Value>(&owned_file()).and_then(|v| v.get(uuid).cloned()).unwrap_or_else(|| json!([]))
}

fn remember_owned(uuid: &str, owned: &Value) {
    if owned_before(uuid) != *owned {
        let mut all = read_json::<Value>(&owned_file()).filter(Value::is_object).unwrap_or_else(|| json!({}));
        all[uuid] = owned.clone();
        let _ = write_json(&owned_file(), &all);
    }
}

/// Looks saved while the service couldn't be reached, by account: they still have to be sent.
fn waiting_file() -> PathBuf {
    crate::store::root().join("looks-to-send.json")
}

fn waiting() -> HashMap<String, Look> {
    read_json(&waiting_file()).unwrap_or_default()
}

fn wait_with(uuid: &str, look: Option<&Look>) {
    let mut all = waiting();
    let changed = match look {
        Some(l) => all.insert(uuid.to_string(), l.clone()).as_ref() != Some(l),
        None => all.remove(uuid).is_some(),
    };
    if changed {
        let _ = write_json(&waiting_file(), &all);
    }
}

/// Sends the look this account saved without the service. None when there's nothing to send, or when it was changed again
/// since (in the game): then the newer one counts.
async fn send_waiting(account: &crate::auth::Account) -> Option<Result<(Look, Value), Fail>> {
    let look = waiting().remove(&account.uuid)?;
    if here(&account.uuid).is_some_and(|now| now != look) {
        wait_with(&account.uuid, None);
        return None;
    }
    let sent = signed(account, reqwest::Method::PUT, Some(&look)).await;
    if !matches!(sent, Err(Fail::Offline(_))) {
        wait_with(&account.uuid, None);
        tell_game(&account.uuid, &look);
    }
    Some(sent)
}

/// The selected account's cosmetics. With no account yet, an empty look and no name: the window can still preview.
#[tauri::command]
pub async fn cosmetics_get() -> Result<Mine, String> {
    let (account, offline) = match crate::auth::account_to_play().await {
        Ok(got) => got,
        Err(why) => {
            // There may be an account all the same, whose sign-in ran out.
            let Some(a) = crate::auth::chosen() else {
                return Ok(Mine { name: None, problem: None, look: Look::default(), owned: json!([]), store: store_items().await });
            };
            return Ok(Mine { look: saved_here(&a.uuid), owned: owned_before(&a.uuid), store: store_items().await, name: Some(a.name), problem: Some(why) });
        }
    };
    if offline {
        let problem = Some("There's no connection. This is what this PC saved last".into());
        return Ok(Mine { look: saved_here(&account.uuid), owned: owned_before(&account.uuid), store: store_items().await, name: Some(account.name), problem });
    }
    let mut dropped = None;
    // From the service when it answers, else what was last saved on this PC.
    let mine = match send_waiting(&account).await {
        Some(Ok(sent)) => Ok(sent),
        Some(Err(Fail::Offline(why))) => Err(Fail::Offline(why)),
        Some(Err(Fail::Refused(why))) => {
            dropped = Some(format!("The look you saved while offline couldn't be worn. {why}"));
            signed(&account, reqwest::Method::GET, None).await
        }
        None => signed(&account, reqwest::Method::GET, None).await,
    };
    let store = store_items().await;
    let (look, owned, problem) = match mine {
        Ok((look, owned)) => {
            // The game reads this PC's copy first, so it follows what the service has.
            if look != saved_here(&account.uuid) {
                tell_game(&account.uuid, &look);
            }
            remember_owned(&account.uuid, &owned);
            (look, owned, dropped)
        }
        Err(Fail::Refused(why)) => (saved_here(&account.uuid), owned_before(&account.uuid), Some(why)),
        Err(Fail::Offline(why)) => (saved_here(&account.uuid), owned_before(&account.uuid), Some(format!("{why}. This is what this PC saved last."))),
    };
    Ok(Mine { name: Some(account.name), problem, look, owned, store })
}

/// The look last saved on this PC for this account (the file the client mod reads).
fn saved_here(uuid: &str) -> Look {
    here(uuid).or_else(|| waiting().remove(uuid)).unwrap_or_default()
}

/// The same, or None when the file is another account's.
fn here(uuid: &str) -> Option<Look> {
    let path = crate::platform::home().join(".anti-horizon").join("cosmetics-me.json");
    read_json::<Value>(&path).filter(|v| v.get("uuid").and_then(Value::as_str) == Some(uuid)).and_then(|v| serde_json::from_value(v).ok())
}

/// Wears these cosmetics on the selected account.
#[derive(Serialize)]
pub struct Saved {
    look: Look,
    /// Whether the cosmetics service has it too (so other players see it), or only this PC.
    shared: bool,
    owned: Value,
}

/// Wears these cosmetics on the selected account: in your own game straight away (the client mod reads the file this
/// writes), and for everyone else once the cosmetics service has it.
#[tauri::command]
pub async fn cosmetics_set(look: Look) -> Result<Saved, String> {
    let (account, offline) = crate::auth::account_to_play().await?;
    let before = saved_here(&account.uuid);
    if offline {
        tell_game_as(&account.uuid, &look, true);
        wait_with(&account.uuid, Some(&look));
        let owned = owned_before(&account.uuid);
        return Ok(Saved { look, shared: false, owned });
    }
    tell_game(&account.uuid, &look);
    match signed(&account, reqwest::Method::PUT, Some(&look)).await {
        Ok((saved, owned)) => {
            wait_with(&account.uuid, None);
            remember_owned(&account.uuid, &owned);
            Ok(Saved { look: saved, shared: true, owned })
        }
        // Not yours to wear (a paid piece not bought yet): put back what was on.
        Err(Fail::Refused(msg)) => {
            tell_game(&account.uuid, &before);
            Err(msg)
        }
        // Sent as soon as the service answers again: when the Wardrobe opens, or with the next Play.
        Err(Fail::Offline(_)) => {
            tell_game_as(&account.uuid, &look, true);
            wait_with(&account.uuid, Some(&look));
            let owned = owned_before(&account.uuid);
            Ok(Saved { look, shared: false, owned })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Against a local copy of the service and a stand-in for Mojang:
    ///   AH_COSMETICS=http://127.0.0.1:8787 AH_MOJANG_CERTS=http://127.0.0.1:8799/player/certificates \
    ///   cargo test cosmetics -- --ignored
    #[test]
    #[ignore]
    fn sign_in_and_wear() {
        let dir = std::env::temp_dir().join(format!("ah-cosmetics-test-{}", crate::mc::now()));
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("APPDATA", &dir);
        let account = crate::auth::Account {
            uuid: "0123456789abcdef0123456789abcdef".into(),
            name: "TestPlayer".into(),
            mc_token: "test-token".into(),
            ..Default::default()
        };
        tauri::async_runtime::block_on(async {
            let ok = |r: Result<(Look, Value), Fail>| match r {
                Ok((look, _)) => look,
                Err(Fail::Offline(m) | Fail::Refused(m)) => panic!("{m}"),
            };
            let want = Look { cape: None, wings: Some("angel".into()), head: Some("halo".into()), ..Default::default() };
            assert_eq!(ok(signed(&account, reqwest::Method::PUT, Some(&want)).await), want);
            assert_eq!(ok(signed(&account, reqwest::Method::GET, None).await), want);
            // A paid piece nobody bought is refused.
            let paid = Look { wings: Some("phoenix".into()), ..Default::default() };
            assert!(matches!(signed(&account, reqwest::Method::PUT, Some(&paid)).await, Err(Fail::Refused(_))));
            // A saved token is used again without signing in.
            assert!(load_tokens().contains_key(&account.uuid));
            let none = Look::default();
            assert_eq!(ok(signed(&account, reqwest::Method::PUT, Some(&none)).await), none);
        });
    }
}
