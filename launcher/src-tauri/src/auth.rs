// Microsoft sign-in for Minecraft: a device code (sign in from any browser), then Xbox Live, XSTS and Minecraft's
// own services. On Windows the tokens are stored encrypted with DPAPI, so only this Windows user can read them; on
// macOS and Linux the account file can only be opened by this user (like the file Minecraft's own launcher keeps).
use crate::net::{client, is_no_way, no_way, why};
use crate::store::{e, root, text};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const DEVICE_CODE: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode";
const TOKEN: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
const SCOPE: &str = "XboxLive.signin offline_access";
const NOT_APPROVED: &str =
    "Minecraft turned this app ID away. New Azure apps need Mojang's approval first: apply at aka.ms/mce-reviewappid.";

/// Bumped to stop a sign-in that is still waiting on the browser.
static LOGIN: AtomicU64 = AtomicU64::new(0);
/// Held while the account file is read, changed and saved: sign-ins renew in the background while the window adds and
/// removes accounts.
static BOOK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct Account {
    pub uuid: String,
    pub name: String,
    pub xuid: String,
    pub refresh_token: String,
    pub mc_token: String,
    pub mc_expires: u64,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Book {
    selected: String,
    accounts: Vec<Account>,
}

/// What the window may see: never a token.
#[derive(Serialize)]
pub struct AccountView {
    uuid: String,
    name: String,
    selected: bool,
}

#[cfg(windows)]
mod sealed {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB};

    const UI_FORBIDDEN: u32 = 1;

    fn run(data: &[u8], seal: bool) -> Option<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        // SAFETY: the input blob points at live memory for the call; Windows allocates the output, freed below.
        unsafe {
            let ok = if seal {
                CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), UI_FORBIDDEN, &mut out)
            } else {
                CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), UI_FORBIDDEN, &mut out)
            };
            if ok == 0 || out.pbData.is_null() {
                return None;
            }
            let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            LocalFree(out.pbData as _);
            Some(bytes)
        }
    }

    pub fn seal(data: &[u8]) -> Option<Vec<u8>> {
        run(data, true)
    }

    pub fn open(data: &[u8]) -> Option<Vec<u8>> {
        run(data, false)
    }
}

// The files themselves are created readable by this user only (store::write_private).
#[cfg(not(windows))]
mod sealed {
    pub fn seal(data: &[u8]) -> Option<Vec<u8>> {
        Some(data.to_vec())
    }
    pub fn open(data: &[u8]) -> Option<Vec<u8>> {
        Some(data.to_vec())
    }
}

fn book_path() -> PathBuf {
    root().join("accounts.dat")
}

fn open_book(raw: &[u8]) -> Option<Book> {
    serde_json::from_slice(&sealed::open(raw)?).ok()
}

fn load() -> Book {
    std::fs::read(book_path()).ok().and_then(|raw| open_book(&raw)).unwrap_or_default()
}

/// Changes the accounts, one change at a time.
fn change<R>(f: impl FnOnce(&mut Book) -> Result<R, String>) -> Result<R, String> {
    change_at(&book_path(), f)
}

fn change_at<R>(path: &Path, f: impl FnOnce(&mut Book) -> Result<R, String>) -> Result<R, String> {
    let _one = BOOK.lock().unwrap_or_else(|p| p.into_inner());
    let mut book = match std::fs::read(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Book::default(),
        Err(err) => return Err(format!("Couldn't open the account file ({err}). Try again.")),
        Ok(raw) => match open_book(&raw) {
            Some(book) => book,
            // Damaged, or sealed for another Windows user: kept beside the new one, never written over.
            None => {
                std::fs::rename(path, path.with_file_name(format!("accounts-unreadable-{}.dat", crate::mc::now()))).map_err(e)?;
                Book::default()
            }
        },
    };
    let out = f(&mut book)?;
    save_sealed(path, &serde_json::to_vec(&book).map_err(e)?)?;
    Ok(out)
}

/// Saves a small file for this user only: encrypted on Windows, and elsewhere readable by nobody else.
pub(crate) fn save_sealed(path: &Path, plain: &[u8]) -> Result<(), String> {
    crate::store::write_private(path, &sealed::seal(plain).ok_or("Windows couldn't encrypt the file.")?)
}

/// What save_sealed wrote, or None.
pub(crate) fn load_sealed(path: &Path) -> Option<Vec<u8>> {
    std::fs::read(path).ok().and_then(|raw| sealed::open(&raw))
}

/// Whether this account is still added: it can be signed out while something for it is on its way.
pub(crate) fn added(uuid: &str) -> bool {
    load().accounts.iter().any(|a| a.uuid == uuid)
}

fn views(book: &Book) -> Vec<AccountView> {
    book.accounts
        .iter()
        .map(|a| AccountView { uuid: a.uuid.clone(), name: a.name.clone(), selected: a.uuid == book.selected })
        .collect()
}

/// The launcher's own Azure app ID, approved by Mojang for Minecraft sign-in. It isn't in the source: release.ps1 builds
/// it in from a file kept outside the repo, so copies built from the public code can't sign in as this launcher.
pub const CLIENT_ID: &str = match option_env!("AH_MSA_CLIENT_ID") {
    Some(id) => id,
    None => "",
};

fn client_id() -> Result<String, String> {
    if CLIENT_ID.is_empty() {
        return Err("This copy of the launcher was built without its Microsoft sign-in ID, so it can't sign in. Get the launcher from anti-horizon.com.".into());
    }
    Ok(CLIENT_ID.to_string())
}

fn first_line(s: &str) -> String {
    s.lines().next().unwrap_or(s).trim().to_string()
}

#[tauri::command]
pub fn list_accounts() -> Vec<AccountView> {
    views(&load())
}

/// The name of the account in use, or "".
pub(crate) fn selected_name() -> String {
    let book = load();
    book.accounts.iter().find(|a| a.uuid == book.selected).map(|a| a.name.clone()).unwrap_or_default()
}

#[tauri::command]
pub fn select_account(uuid: String) -> Result<Vec<AccountView>, String> {
    change(|book| {
        if !book.accounts.iter().any(|a| a.uuid == uuid) {
            return Err("That account is gone.".into());
        }
        book.selected = uuid;
        Ok(views(book))
    })
}

/// Signs an account out: its Microsoft and Minecraft sign-in go from this PC, and its cosmetics service tokens with them.
#[tauri::command]
pub fn remove_account(uuid: String) -> Result<Vec<AccountView>, String> {
    let left = change(|book| {
        book.accounts.retain(|a| a.uuid != uuid);
        if book.selected == uuid {
            book.selected = book.accounts.first().map(|a| a.uuid.clone()).unwrap_or_default();
        }
        Ok(views(book))
    })?;
    crate::cosmetics::forget(&uuid);
    Ok(left)
}

#[derive(Serialize)]
pub struct DeviceCode {
    user_code: String,
    verification_uri: String,
    device_code: String,
    interval: u64,
    expires_in: u64,
}

#[tauri::command]
pub async fn login_start() -> Result<DeviceCode, String> {
    let cid = client_id()?;
    LOGIN.fetch_add(1, Ordering::SeqCst);
    let v: Value = client()
        .post(DEVICE_CODE)
        .form(&[("client_id", cid.as_str()), ("scope", SCOPE)])
        .send()
        .await
        .map_err(|err| format!("Couldn't reach Microsoft ({err})"))?
        .json()
        .await
        .map_err(e)?;
    if let Some(msg) = v.get("error_description").and_then(Value::as_str) {
        return Err(first_line(msg));
    }
    Ok(DeviceCode {
        user_code: text(&v, "user_code"),
        verification_uri: text(&v, "verification_uri"),
        device_code: text(&v, "device_code"),
        interval: v.get("interval").and_then(Value::as_u64).unwrap_or(5),
        expires_in: v.get("expires_in").and_then(Value::as_u64).unwrap_or(900),
    })
}

#[tauri::command]
pub fn login_cancel() {
    LOGIN.fetch_add(1, Ordering::SeqCst);
}

#[tauri::command]
pub async fn login_poll(device_code: String, interval: u64, expires_in: u64) -> Result<Vec<AccountView>, String> {
    let cid = client_id()?;
    let ticket = LOGIN.load(Ordering::SeqCst);
    let deadline = Instant::now() + Duration::from_secs(expires_in.clamp(60, 1800));
    let mut wait = interval.clamp(1, 30);
    let (access, refresh) = loop {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        if LOGIN.load(Ordering::SeqCst) != ticket {
            return Err("cancelled".into());
        }
        if Instant::now() > deadline {
            return Err("The code expired. Close this and try again.".into());
        }
        let form = [
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ("client_id", cid.as_str()),
            ("device_code", device_code.as_str()),
        ];
        // A dropped connection while waiting is not a failure; just ask again.
        let Ok(resp) = client().post(TOKEN).form(&form).send().await else { continue };
        let Ok(v) = resp.json::<Value>().await else { continue };
        if let Some(token) = v.get("access_token").and_then(Value::as_str) {
            break (token.to_string(), text(&v, "refresh_token"));
        }
        match v.get("error").and_then(Value::as_str) {
            Some("authorization_pending") => {}
            Some("slow_down") => wait += 5,
            Some("authorization_declined") => return Err("Sign-in was declined.".into()),
            Some("expired_token") => return Err("The code expired. Close this and try again.".into()),
            _ => return Err(v.get("error_description").and_then(Value::as_str).map(first_line).unwrap_or_else(|| "Microsoft sign-in failed.".into())),
        }
    };
    let account = minecraft(&access, refresh).await?;
    change(|book| {
        // Closed at the last moment, while Xbox and Minecraft were still answering: nothing is added.
        if LOGIN.load(Ordering::SeqCst) != ticket {
            return Err("cancelled".into());
        }
        book.accounts.retain(|a| a.uuid != account.uuid);
        book.selected = account.uuid.clone();
        book.accounts.push(account);
        Ok(views(book))
    })
}

async fn xbox(url: &str, body: Value) -> Result<Value, String> {
    let resp = client()
        .post(url)
        .header("Accept", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|err| why(err, "Xbox Live"))?;
    let status = resp.status();
    if status.is_server_error() {
        return Err(no_way("Xbox Live"));
    }
    let v: Value = resp.json().await.unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(v);
    }
    Err(match v.get("XErr").and_then(Value::as_u64) {
        Some(2148916233) => "This Microsoft account has no Xbox profile yet. Sign in once at xbox.com, then try again.".into(),
        Some(2148916235) => "Xbox Live isn't available in this account's country.".into(),
        Some(2148916236) | Some(2148916237) => "This account needs adult verification on xbox.com first.".into(),
        Some(2148916238) => "This is a child account: an adult has to add it to a Microsoft family first.".into(),
        _ => format!("Xbox sign-in failed ({status})."),
    })
}

/// Reads one claim from a JWT's payload (base64url JSON) without checking it; used only for the Xbox user id.
fn jwt_claim(token: &str, key: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    let mut bytes = Vec::with_capacity(payload.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in payload.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' => break,
            _ => return None,
        } as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    let v: Value = serde_json::from_slice(&bytes).ok()?;
    v.get(key).map(|x| x.as_str().map(String::from).unwrap_or_else(|| x.to_string()))
}

/// Microsoft token -> Xbox Live -> XSTS -> Minecraft token -> the player's profile.
async fn minecraft(ms_access: &str, refresh: String) -> Result<Account, String> {
    let xbl = xbox(
        "https://user.auth.xboxlive.com/user/authenticate",
        json!({
            "Properties": { "AuthMethod": "RPS", "SiteName": "user.auth.xboxlive.com", "RpsTicket": format!("d={ms_access}") },
            "RelyingParty": "http://auth.xboxlive.com",
            "TokenType": "JWT"
        }),
    )
    .await?;
    let xsts = xbox(
        "https://xsts.auth.xboxlive.com/xsts/authorize",
        json!({
            "Properties": { "SandboxId": "RETAIL", "UserTokens": [text(&xbl, "Token")] },
            "RelyingParty": "rp://api.minecraftservices.com/",
            "TokenType": "JWT"
        }),
    )
    .await?;
    let uhs = xsts.pointer("/DisplayClaims/xui/0/uhs").and_then(Value::as_str).unwrap_or_default();
    let resp = client()
        .post("https://api.minecraftservices.com/authentication/login_with_xbox")
        .json(&json!({ "identityToken": format!("XBL3.0 x={uhs};{}", text(&xsts, "Token")) }))
        .send()
        .await
        .map_err(|err| why(err, "Minecraft's servers"))?;
    if resp.status().is_server_error() {
        return Err(no_way("Minecraft's servers"));
    }
    if resp.status().as_u16() == 403 {
        return Err(NOT_APPROVED.into());
    }
    if !resp.status().is_success() {
        return Err(format!("Minecraft sign-in failed ({}).", resp.status()));
    }
    let mc: Value = resp.json().await.map_err(e)?;
    let token = text(&mc, "access_token");
    let expires = crate::mc::now() + mc.get("expires_in").and_then(Value::as_u64).unwrap_or(86_400);

    let resp = client()
        .get("https://api.minecraftservices.com/minecraft/profile")
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|err| why(err, "Minecraft's servers"))?;
    if resp.status().is_server_error() {
        return Err(no_way("Minecraft's servers"));
    }
    if resp.status().as_u16() == 404 {
        return Err("This Microsoft account doesn't own Minecraft: Java Edition.".into());
    }
    if !resp.status().is_success() {
        return Err(format!("Couldn't read the Minecraft profile ({}).", resp.status()));
    }
    let profile: Value = resp.json().await.map_err(e)?;
    Ok(Account {
        uuid: text(&profile, "id"),
        name: text(&profile, "name"),
        xuid: jwt_claim(&token, "xuid").unwrap_or_default(),
        refresh_token: refresh,
        mc_token: token,
        mc_expires: expires,
    })
}

/// One renewal at a time: the window asks for several things at once when it opens, and each used to renew on its own.
static RENEW: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// How the last renewal failed, and when: whoever was waiting for it gets the same answer instead of asking again.
static FAILED: Mutex<Option<(Instant, String)>> = Mutex::new(None);

/// The selected account with a Minecraft token good for the session, refreshed quietly when it is near expiry.
pub async fn account_for_launch() -> Result<Account, String> {
    fresh(None).await
}

/// The same for one account, selected or not (the one a running game plays as).
pub async fn account_of(uuid: &str) -> Result<Account, String> {
    fresh(Some(uuid)).await
}

async fn fresh(who: Option<&str>) -> Result<Account, String> {
    let find = || {
        let book = load();
        let found = match who {
            Some(uuid) => book.accounts.iter().find(|a| a.uuid == uuid).cloned(),
            None => in_use(&book),
        };
        found.ok_or_else(|| "Add your Microsoft account (the account button at the top right) before playing.".to_string())
    };
    // Renewed well before it ends: a game keeps the sign-in it started with, and joining servers needs it. When it can't
    // be renewed, one that still works is used all the same.
    let good = |a: &Account| a.mc_expires > crate::mc::now() + 6 * 3600;
    let works = |a: &Account| a.mc_expires > crate::mc::now() + 60;
    let lately = |s: u64| FAILED.lock().unwrap().as_ref().is_some_and(|(at, _)| at.elapsed() < Duration::from_secs(s));
    let account = find()?;
    if good(&account) || works(&account) && lately(60) {
        return Ok(account);
    }
    let (_one, waited) = match RENEW.try_lock() {
        Ok(lock) => (lock, false),
        Err(_) => (RENEW.lock().await, true),
    };
    let account = find()?;
    if good(&account) {
        return Ok(account);
    }
    if waited && works(&account) && lately(60) {
        return Ok(account);
    }
    if waited {
        if let Some((_, err)) = FAILED.lock().unwrap().as_ref().filter(|(at, _)| at.elapsed() < Duration::from_secs(5)) {
            return Err(err.clone());
        }
    }
    let done = renewed(account.clone()).await;
    *FAILED.lock().unwrap() = done.as_ref().err().map(|err| (Instant::now(), err.clone()));
    done.or_else(|err| if works(&account) { Ok(account) } else { Err(err) })
}

/// Why Microsoft gave no new sign-in: only some answers mean the old one is over.
fn turned_down(error: &str) -> String {
    match error {
        "invalid_grant" | "interaction_required" | "login_required" | "consent_required" => {
            "Your Microsoft sign-in has expired. Sign out of the account (top right) and add it again.".into()
        }
        "" => "Microsoft couldn't renew your sign-in right now. Try again in a minute.".into(),
        code => format!("Microsoft couldn't renew your sign-in right now ({code}). Try again in a minute."),
    }
}

async fn renewed(old: Account) -> Result<Account, String> {
    let Account { uuid, refresh_token: refresh, .. } = old;
    let cid = client_id()?;
    let form = [("grant_type", "refresh_token"), ("client_id", cid.as_str()), ("refresh_token", refresh.as_str()), ("scope", SCOPE)];
    let resp = client().post(TOKEN).form(&form).send().await.map_err(|err| why(err, "Microsoft"))?;
    if resp.status().is_server_error() {
        return Err(no_way("Microsoft"));
    }
    // Not even an answer in Microsoft's own form (a hotel's Wi-Fi page, say): nobody was reached.
    let v: Value = resp.json().await.map_err(|_| no_way("Microsoft"))?;
    let Some(access) = v.get("access_token").and_then(Value::as_str) else {
        return Err(turned_down(v.get("error").and_then(Value::as_str).unwrap_or_default()));
    };
    let fresh = minecraft(access, opt_refresh(&v).unwrap_or(refresh)).await?;
    change(|book| renew(book, &uuid, &fresh))?;
    Ok(fresh)
}

/// The account that's picked, whether its sign-in still works or not.
pub fn chosen() -> Option<Account> {
    in_use(&load())
}

/// The selected account, or the first when none is.
fn in_use(book: &Book) -> Option<Account> {
    book.accounts.iter().find(|a| a.uuid == book.selected).or(book.accounts.first()).cloned()
}

/// Puts a renewed sign-in in the old one's place. The accounts may have changed while Microsoft answered: one that was
/// signed out stays out, and the one picked meanwhile stays picked.
fn renew(book: &mut Book, uuid: &str, fresh: &Account) -> Result<(), String> {
    let old = book.accounts.iter_mut().find(|a| a.uuid == uuid).ok_or("That account was signed out.")?;
    *old = fresh.clone();
    if !book.accounts.iter().any(|a| a.uuid == book.selected) {
        book.selected = fresh.uuid.clone();
    }
    Ok(())
}

fn opt_refresh(v: &Value) -> Option<String> {
    v.get("refresh_token").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from)
}

/// The account to play with, and whether it's without internet. An account is only ever kept after Minecraft's servers
/// said it owns the game, so when nobody can be asked again (no connection, or their servers are down) it can still play
/// its own worlds. Microsoft or Minecraft saying no is never skipped.
pub async fn account_to_play() -> Result<(Account, bool), String> {
    let answer = account_for_launch().await;
    to_play(answer, in_use(&load()))
}

fn to_play(answer: Result<Account, String>, kept: Option<Account>) -> Result<(Account, bool), String> {
    match answer {
        Ok(a) => Ok((a, false)),
        Err(err) if is_no_way(&err) => match kept {
            Some(a) if !a.uuid.is_empty() && !a.name.is_empty() && !a.mc_token.is_empty() => Ok((a, true)),
            _ => Err(err),
        },
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_some_answers_mean_expired() {
        assert!(turned_down("invalid_grant").contains("has expired"));
        assert!(!turned_down("temporarily_unavailable").contains("expired"));
        assert!(!turned_down("").contains("expired"));
    }

    #[test]
    fn plays_offline_only_after_owning_it() {
        let owner = Account { uuid: "u".into(), name: "Player".into(), mc_token: "old".into(), ..Default::default() };
        let away = || Err::<Account, String>(no_way("Microsoft"));
        // Online: as always.
        assert!(!to_play(Ok(owner.clone()), Some(owner.clone())).unwrap().1);
        // Nobody to ask: the account that was checked before plays.
        let (a, offline) = to_play(away(), Some(owner.clone())).unwrap();
        assert!(offline && a.name == "Player");
        // Never signed in, or never got as far as owning the game.
        assert!(to_play(away(), None).is_err());
        assert!(to_play(away(), Some(Account { mc_token: String::new(), ..owner.clone() })).is_err());
        // A real no stays a no.
        assert!(to_play(Err("Your Microsoft sign-in has expired.".into()), Some(owner.clone())).is_err());
        assert!(to_play(Err("This Microsoft account doesn't own Minecraft: Java Edition.".into()), Some(owner)).is_err());
    }

    fn account(uuid: &str, token: &str) -> Account {
        Account { uuid: uuid.into(), name: uuid.into(), mc_token: token.into(), ..Default::default() }
    }

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ah-auth-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn renewing_keeps_what_changed_meanwhile() {
        // b was signed out and c picked while a's and b's sign-ins were being renewed.
        let mut book = Book { selected: "c".into(), accounts: vec![account("a", "old"), account("c", "c")] };
        renew(&mut book, "a", &account("a", "new")).unwrap();
        assert!(renew(&mut book, "b", &account("b", "new")).is_err());
        assert_eq!(book.selected, "c");
        assert_eq!(book.accounts.iter().map(|a| (a.uuid.as_str(), a.mc_token.as_str())).collect::<Vec<_>>(), [("a", "new"), ("c", "c")]);
        // Nothing valid picked: the one that was just used.
        book.selected = String::new();
        renew(&mut book, "a", &account("a", "newer")).unwrap();
        assert_eq!(book.selected, "a");
    }

    #[test]
    fn changes_at_the_same_time_all_count() {
        let dir = folder("many");
        let path = dir.join("accounts.dat");
        std::thread::scope(|s| {
            for i in 0..16 {
                let path = &path;
                s.spawn(move || {
                    change_at(path, |b| {
                        b.accounts.push(account(&i.to_string(), "t"));
                        Ok(())
                    })
                    .unwrap()
                });
            }
        });
        assert_eq!(change_at(&path, |b| Ok(b.accounts.len())).unwrap(), 16);
        // A change that's refused leaves the file as it was.
        assert!(change_at(&path, |b| { b.accounts.clear(); Err::<(), _>("no".into()) }).is_err());
        assert_eq!(open_book(&std::fs::read(&path).unwrap()).unwrap().accounts.len(), 16);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unreadable_file_is_kept() {
        let dir = folder("unreadable");
        let path = dir.join("accounts.dat");
        std::fs::write(&path, b"not something this user sealed").unwrap();
        change_at(&path, |b| {
            assert!(b.accounts.is_empty());
            b.accounts.push(account("a", "t"));
            Ok(())
        })
        .unwrap();
        assert_eq!(open_book(&std::fs::read(&path).unwrap()).unwrap().accounts.len(), 1);
        let kept: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().filter(|f| f.file_name().to_string_lossy().starts_with("accounts-unreadable-")).collect();
        assert_eq!(kept.len(), 1);
        assert_eq!(std::fs::read(kept[0].path()).unwrap(), b"not something this user sealed");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
