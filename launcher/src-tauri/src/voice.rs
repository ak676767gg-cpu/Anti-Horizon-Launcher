// Voice chat with your party, through Discord (the Discord Social SDK, on the "Anti Horizon" Discord application).
//
// The launcher holds the call, so nothing native goes into Minecraft and it works on every version: the game asks for
// things by writing ~/.anti-horizon/voice-command.json ({"n": <count>, "do": "join"}) and shows what this writes to
// ~/.anti-horizon/voice.json (who's in the call and who's talking), as Now Playing does (media.rs). The launcher's own
// party panel uses the voice_get / voice_do commands and the "voice" event.
//
//   link      opens Discord (the app, or the browser) to let Anti Horizon use your Discord account for voice; the
//             refresh token is kept in discord.dat, encrypted like accounts.dat
//   unlink    forgets it and hangs up
//   join      the party's call: its lobby secret comes from the cosmetics service, only for those in the party
//   leave, mute, unmute, deafen, undeafen
//
// Discord's library is about 10 to 26 MB, so it isn't in the installer: the first time voice is used it comes from the
// cosmetics service (signed-in launchers only), and is loaded only if its SHA-256 is one of these. A newer SDK means a
// launcher update. In development builds, AH_VOICE_SDK can name a library file to use instead.
//
// Everything the SDK does happens on one thread of its own: commands go in through a channel, its callbacks are run
// there (Discord_RunCallbacks) and turned into events.
use serde_json::{json, Value};
use std::cell::RefCell;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

/// The Anti Horizon application on Discord (discord.rs uses it for "Playing Anti Horizon").
const APP_ID: u64 = 1566673172739268750;

/// This platform's library: its name on the service, its file name, and the SHA-256 it must have (SDK 1.11.25943).
fn platform() -> Option<(&'static str, &'static str, &'static str)> {
    if cfg!(all(windows, target_arch = "x86_64")) {
        Some(("windows-x64", "discord_partner_sdk.dll", "96844824070e933c4c5da5a61eda2c9e647877a2ef6eea95f2acac06236730f2"))
    } else if cfg!(all(windows, target_arch = "aarch64")) {
        Some(("windows-arm64", "discord_partner_sdk.dll", "a2a5704ec2f073df20b6d808918d1671403625ea7d0f759f7b7fb91096627094"))
    } else if cfg!(target_os = "macos") {
        Some(("macos", "libdiscord_partner_sdk.dylib", "a8b56eb39027a4064d286f640254b7d57d4d40f54f3064ee36c3e1f92572f049"))
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some(("linux-x64", "libdiscord_partner_sdk.so", "e37ceba78a5b102c99bb2dc635814d646966a872e1f9ba22c16c2fbee902ea37"))
    } else {
        None
    }
}

// ---------------------------------------------------------------- what the launcher and the game see

#[derive(Clone, PartialEq)]
struct Person {
    id: u64,
    name: String,
    me: bool,
    speaking: bool,
    muted: bool,
    deafened: bool,
}

#[derive(Clone, PartialEq)]
struct View {
    /// off (not started), loading, unlinked, linking, connecting, ready (signed in, not in a call), joining, call
    state: &'static str,
    linked: bool,
    me: String,
    muted: bool,
    deafened: bool,
    people: Vec<Person>,
    error: String,
}

impl View {
    fn json(&self) -> Value {
        json!({
            "state": self.state,
            "linked": self.linked,
            "me": self.me,
            "muted": self.muted,
            "deafened": self.deafened,
            "error": self.error,
            "people": self.people.iter().map(|p| json!({
                "id": p.id.to_string(), "name": p.name, "me": p.me, "speaking": p.speaking, "muted": p.muted, "deafened": p.deafened,
            })).collect::<Vec<_>>(),
            "at": SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0),
        })
    }
}

fn view() -> &'static Mutex<View> {
    static VIEW: OnceLock<Mutex<View>> = OnceLock::new();
    VIEW.get_or_init(|| {
        Mutex::new(View { state: "off", linked: token_path().exists(), me: String::new(), muted: false, deafened: false, people: vec![], error: String::new() })
    })
}

fn shared_dir() -> PathBuf {
    crate::platform::home().join(".anti-horizon")
}

fn token_path() -> PathBuf {
    crate::store::root().join("discord.dat")
}

/// Tells the launcher's window and the game.
fn publish(app: &AppHandle, v: &View) {
    let body = v.json();
    let _ = app.emit("voice", &body);
    let dir = shared_dir();
    let _ = std::fs::create_dir_all(&dir);
    let out = dir.join("voice.json");
    let tmp = dir.join("voice.json.tmp");
    if std::fs::write(&tmp, body.to_string()).is_ok() {
        let _ = std::fs::rename(&tmp, &out);
    }
}

fn set(app: &AppHandle, change: impl FnOnce(&mut View)) {
    let mut v = view().lock().unwrap();
    let before = v.clone();
    change(&mut v);
    if *v != before {
        publish(app, &v);
    }
}

// ---------------------------------------------------------------- commands

/// Mute and deafen pressed while voice was still getting ready: done before you're put in the call.
static WANT_MUTE: AtomicBool = AtomicBool::new(false);
static WANT_DEAF: AtomicBool = AtomicBool::new(false);
/// Unlinked while Discord's sign-in was still open: its answer doesn't count any more.
static UNLINKED: AtomicBool = AtomicBool::new(false);

enum Cmd {
    Link,
    Unlink,
    Join(String),
    /// The call's secret as the party has it now, or none when you aren't in a party any more.
    Party(Option<String>),
    Leave,
    Mute(bool),
    Deaf(bool),
}

/// Voice is being loaded; and whether Leave was pressed meanwhile.
static LOADING: AtomicBool = AtomicBool::new(false);
static CALLED_OFF: AtomicBool = AtomicBool::new(false);
/// What was pressed while voice was being loaded: it takes the first press's place.
static NEXT: Mutex<Option<Cmd>> = Mutex::new(None);
static APP: OnceLock<AppHandle> = OnceLock::new();
const NO_PARTY: &str = "Make or join a party in the launcher first: voice is for the friends in your party.";

fn sender() -> &'static Mutex<Option<Sender<Cmd>>> {
    static TX: OnceLock<Mutex<Option<Sender<Cmd>>>> = OnceLock::new();
    TX.get_or_init(|| Mutex::new(None))
}

#[tauri::command]
pub fn voice_get() -> Value {
    view().lock().unwrap().json()
}

#[tauri::command]
pub async fn voice_do(app: AppHandle, what: String) -> Result<Value, String> {
    dispatch(&app, &what).await?;
    Ok(voice_get())
}

async fn dispatch(app: &AppHandle, what: &str) -> Result<(), String> {
    let cmd = match what {
        "link" => Cmd::Link,
        "unlink" => Cmd::Unlink,
        "join" => {
            CALLED_OFF.store(false, Ordering::SeqCst);
            let party = crate::cosmetics::call(reqwest::Method::GET, "/v1/party", None).await?;
            match party.pointer("/party/voice").and_then(Value::as_str) {
                // Left again while the party was looked up.
                Some(_) if CALLED_OFF.load(Ordering::SeqCst) => return Ok(()),
                Some(secret) => Cmd::Join(secret.to_string()),
                None => {
                    set(app, |v| v.error = NO_PARTY.into());
                    return Err(NO_PARTY.into());
                }
            }
        }
        "leave" => Cmd::Leave,
        "mute" => Cmd::Mute(true),
        "unmute" => Cmd::Mute(false),
        "deafen" => Cmd::Deaf(true),
        "undeafen" => Cmd::Deaf(false),
        _ => return Err("Unknown voice command".into()),
    };
    match cmd {
        Cmd::Leave => CALLED_OFF.store(true, Ordering::SeqCst),
        Cmd::Unlink => tell_discord(),
        _ => {}
    }
    let mut cmd = cmd;
    // Leaving, muting and unlinking need nothing started.
    if sender().lock().unwrap().is_none() {
        match cmd {
            Cmd::Leave => return Ok(()),
            Cmd::Mute(on) => {
                WANT_MUTE.store(on, Ordering::SeqCst);
                set(app, |v| v.muted = on);
                return Ok(());
            }
            Cmd::Deaf(on) => {
                WANT_DEAF.store(on, Ordering::SeqCst);
                set(app, |v| v.deafened = on);
                return Ok(());
            }
            Cmd::Unlink => {
                let _ = std::fs::remove_file(token_path());
                set(app, |v| {
                    v.linked = false;
                    v.state = "off";
                });
                return Ok(());
            }
            _ => {
                CALLED_OFF.store(false, Ordering::SeqCst);
                // Pressed again while it's still getting ready: the first press goes on, with the newer wish. Joining
                // links too, so a Join is never replaced by a Link.
                if LOADING.swap(true, Ordering::SeqCst) {
                    if matches!(cmd, Cmd::Join(_)) {
                        *NEXT.lock().unwrap() = Some(cmd);
                    }
                    return Ok(());
                }
                *NEXT.lock().unwrap() = None;
                let started = start(app).await;
                LOADING.store(false, Ordering::SeqCst);
                started?;
                if let Some(newer) = NEXT.lock().unwrap().take() {
                    cmd = newer;
                }
                if let Some(tx) = sender().lock().unwrap().as_ref() {
                    for (want, cmd) in [(&WANT_MUTE, Cmd::Mute(true)), (&WANT_DEAF, Cmd::Deaf(true))] {
                        if want.swap(false, Ordering::SeqCst) {
                            let _ = tx.send(cmd);
                        }
                    }
                }
                // Left again before it was ready: signed in, but not in the call.
                if CALLED_OFF.load(Ordering::SeqCst) {
                    return Ok(());
                }
            }
        }
    }
    let tx = sender().lock().unwrap().clone();
    if let Some(tx) = tx {
        tx.send(cmd).map_err(|_| "Voice stopped. Try again.".to_string())?;
    }
    Ok(())
}

/// Every answer about the party comes by here: out of the party means out of its call, and when the party got a new
/// call (someone was removed from it), you move there with it.
pub(crate) fn party_is(answer: &Value) {
    if let Some(app) = APP.get().filter(|_| answer.pointer("/party/voice").is_some()) {
        set(app, |v| {
            if v.error == NO_PARTY {
                v.error.clear();
            }
        });
    }
    if let Some(tx) = sender().lock().unwrap().as_ref() {
        let _ = tx.send(Cmd::Party(answer.pointer("/party/voice").and_then(Value::as_str).map(String::from)));
    }
}

/// Watches for the game's requests (a cheap look at one file's time, four times a second).
pub fn watch(app: AppHandle) {
    let _ = APP.set(app.clone());
    tauri::async_runtime::spawn(async move {
        let file = shared_dir().join("voice-command.json");
        let mut seen: Option<SystemTime> = std::fs::metadata(&file).and_then(|m| m.modified()).ok();
        let number = |v: &Value| v.get("n").and_then(Value::as_u64).unwrap_or(0);
        // What the game asked before the launcher opened isn't done now.
        let mut done = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).map_or(0, |v| number(&v));
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let Ok(modified) = std::fs::metadata(&file).and_then(|m| m.modified()) else { continue };
            if seen == Some(modified) {
                continue;
            }
            seen = Some(modified);
            let Ok(text) = std::fs::read_to_string(&file) else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
            // The last few, so two pressed within one look are both done; an older client writes only the newest.
            let list = match v.get("last").and_then(Value::as_array) {
                Some(last) => last.iter().filter(|c| number(c) > done).cloned().collect(),
                None => vec![v.clone()],
            };
            done = number(&v);
            for c in list {
                let Some(what) = c.get("do").and_then(Value::as_str) else { continue };
                // Linking and joining can take a while (the first time, voice is downloaded): Leave and mute don't wait for it.
                let (app, what) = (app.clone(), what.to_string());
                let quick = !matches!(what.as_str(), "link" | "join");
                let work = async move {
                    if let Err(err) = dispatch(&app, &what).await {
                        set(&app, |v| v.error = err);
                    }
                };
                if quick {
                    work.await;
                } else {
                    tauri::async_runtime::spawn(work);
                }
            }
        }
    });
}

/// Gets the library if needed and starts the voice thread.
async fn start(app: &AppHandle) -> Result<(), String> {
    set(app, |v| {
        v.state = "loading";
        v.error.clear();
    });
    let lib = match library().await {
        Ok(lib) => lib,
        Err(err) => {
            set(app, |v| {
                v.state = "off";
                v.error = err.clone();
            });
            return Err(err);
        }
    };
    let (tx, rx) = channel();
    *sender().lock().unwrap() = Some(tx);
    let app2 = app.clone();
    std::thread::Builder::new()
        .name("voice".into())
        .spawn(move || {
            if let Err(err) = run(&app2, &lib, rx) {
                set(&app2, |v| {
                    v.state = "off";
                    v.error = err;
                    v.people.clear();
                });
            }
            *sender().lock().unwrap() = None;
        })
        .map_err(|err| err.to_string())?;
    Ok(())
}

async fn library() -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if let Some(p) = std::env::var_os("AH_VOICE_SDK") {
        return Ok(PathBuf::from(p));
    }
    let (name, file, sha) = platform().ok_or("Voice chat isn't available on this kind of computer yet.")?;
    let dir = crate::store::root().join("voice");
    let path = dir.join(file);
    if std::fs::read(&path).map(|b| sha256(&b) == sha).unwrap_or(false) {
        return Ok(path);
    }
    let bytes = crate::cosmetics::fetch_bytes(&format!("/v1/voice/sdk/{name}")).await.map_err(|err| format!("Couldn't get voice chat ({err})"))?;
    if sha256(&bytes) != sha {
        return Err("The voice download didn't match. Try again later.".into());
    }
    std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    let tmp = path.with_extension("part");
    std::fs::write(&tmp, &bytes).map_err(|err| err.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|err| err.to_string())?;
    Ok(path)
}

fn sha256(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

// ---------------------------------------------------------------- the C library

#[repr(C)]
#[derive(Clone, Copy)]
struct DStr {
    ptr: *mut u8,
    size: usize,
}

impl DStr {
    fn of(s: &str) -> DStr {
        DStr { ptr: s.as_ptr() as *mut u8, size: s.len() }
    }
    fn empty() -> DStr {
        DStr { ptr: std::ptr::null_mut(), size: 0 }
    }
}

#[repr(C)]
struct U64Span {
    ptr: *mut u64,
    size: usize,
}

/// Every handle but a call is one pointer.
#[repr(C)]
struct H {
    opaque: *mut c_void,
}

impl H {
    fn new() -> H {
        H { opaque: std::ptr::null_mut() }
    }
}

#[repr(C)]
struct CallH {
    opaque: [*mut c_void; 3],
}

type FreeFn = unsafe extern "C" fn(*mut c_void);
type AuthCb = unsafe extern "C" fn(*mut H, DStr, DStr, *mut c_void);
type TokenCb = unsafe extern "C" fn(*mut H, DStr, DStr, i32, i32, DStr, *mut c_void);
type ResultCb = unsafe extern "C" fn(*mut H, *mut c_void);
type StatusCb = unsafe extern "C" fn(i32, i32, i32, *mut c_void);
type LobbyCb = unsafe extern "C" fn(*mut H, u64, *mut c_void);
type DoneCb = unsafe extern "C" fn(*mut c_void);
type UserBoolCb = unsafe extern "C" fn(u64, bool, *mut c_void);
type UserCb = unsafe extern "C" fn(u64, *mut c_void);

struct Lib(*mut c_void);

impl Lib {
    #[cfg(windows)]
    fn open(path: &Path) -> Result<Lib, String> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::System::LibraryLoader::{LoadLibraryExW, LOAD_WITH_ALTERED_SEARCH_PATH};
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        // SAFETY: a NUL-terminated path; the library stays loaded for the rest of the launcher's life.
        let h = unsafe { LoadLibraryExW(wide.as_ptr(), std::ptr::null_mut(), LOAD_WITH_ALTERED_SEARCH_PATH) };
        if h.is_null() {
            return Err(format!("Windows couldn't load voice chat (error {}).", std::io::Error::last_os_error()));
        }
        Ok(Lib(h))
    }

    #[cfg(windows)]
    fn get(&self, name: &str) -> *const c_void {
        use windows_sys::Win32::System::LibraryLoader::GetProcAddress;
        let c = std::ffi::CString::new(name).unwrap();
        // SAFETY: a loaded module and a NUL-terminated name.
        unsafe { GetProcAddress(self.0, c.as_ptr() as *const u8).map_or(std::ptr::null(), |f| f as *const c_void) }
    }

    #[cfg(unix)]
    fn open(path: &Path) -> Result<Lib, String> {
        use std::os::unix::ffi::OsStrExt;
        let c = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|err| err.to_string())?;
        // SAFETY: a NUL-terminated path; the library stays loaded for the rest of the launcher's life.
        let h = unsafe { libc::dlopen(c.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
        if h.is_null() {
            return Err("Couldn't load voice chat.".into());
        }
        Ok(Lib(h))
    }

    #[cfg(unix)]
    fn get(&self, name: &str) -> *const c_void {
        let c = std::ffi::CString::new(name).unwrap();
        // SAFETY: a loaded library and a NUL-terminated name.
        unsafe { libc::dlsym(self.0, c.as_ptr()) as *const c_void }
    }
}

macro_rules! sdk {
    ($($field:ident = $sym:literal : $ty:ty;)*) => {
        struct Sdk {
            _lib: Lib,
            $($field: $ty,)*
        }
        impl Sdk {
            fn load(path: &Path) -> Result<Sdk, String> {
                let lib = Lib::open(path)?;
                $(
                    let p = lib.get($sym);
                    if p.is_null() {
                        return Err(format!("This voice library is missing {}.", $sym));
                    }
                    // SAFETY: the symbol has this signature in cdiscord.h (SDK 1.11).
                    let $field: $ty = unsafe { std::mem::transmute::<*const c_void, $ty>(p) };
                )*
                Ok(Sdk { _lib: lib, $($field,)* })
            }
        }
    };
}

sdk! {
    free = "Discord_Free": unsafe extern "C" fn(*mut c_void);
    run_callbacks = "Discord_RunCallbacks": unsafe extern "C" fn();
    client_init = "Discord_Client_Init": unsafe extern "C" fn(*mut H);
    set_app_id = "Discord_Client_SetApplicationId": unsafe extern "C" fn(*mut H, u64);
    on_status = "Discord_Client_SetStatusChangedCallback": unsafe extern "C" fn(*mut H, StatusCb, FreeFn, *mut c_void);
    comm_scopes = "Discord_Client_GetDefaultCommunicationScopes": unsafe extern "C" fn(*mut DStr);
    make_verifier = "Discord_Client_CreateAuthorizationCodeVerifier": unsafe extern "C" fn(*mut H, *mut H);
    verifier_drop = "Discord_AuthorizationCodeVerifier_Drop": unsafe extern "C" fn(*mut H);
    verifier_challenge = "Discord_AuthorizationCodeVerifier_Challenge": unsafe extern "C" fn(*mut H, *mut H);
    verifier_text = "Discord_AuthorizationCodeVerifier_Verifier": unsafe extern "C" fn(*mut H, *mut DStr);
    challenge_drop = "Discord_AuthorizationCodeChallenge_Drop": unsafe extern "C" fn(*mut H);
    args_init = "Discord_AuthorizationArgs_Init": unsafe extern "C" fn(*mut H);
    args_drop = "Discord_AuthorizationArgs_Drop": unsafe extern "C" fn(*mut H);
    args_client = "Discord_AuthorizationArgs_SetClientId": unsafe extern "C" fn(*mut H, u64);
    args_scopes = "Discord_AuthorizationArgs_SetScopes": unsafe extern "C" fn(*mut H, DStr);
    args_challenge = "Discord_AuthorizationArgs_SetCodeChallenge": unsafe extern "C" fn(*mut H, *mut H);
    authorize = "Discord_Client_Authorize": unsafe extern "C" fn(*mut H, *mut H, AuthCb, FreeFn, *mut c_void);
    get_token = "Discord_Client_GetToken": unsafe extern "C" fn(*mut H, u64, DStr, DStr, DStr, TokenCb, FreeFn, *mut c_void);
    refresh_token = "Discord_Client_RefreshToken": unsafe extern "C" fn(*mut H, u64, DStr, TokenCb, FreeFn, *mut c_void);
    update_token = "Discord_Client_UpdateToken": unsafe extern "C" fn(*mut H, i32, DStr, ResultCb, FreeFn, *mut c_void);
    connect = "Discord_Client_Connect": unsafe extern "C" fn(*mut H);
    disconnect = "Discord_Client_Disconnect": unsafe extern "C" fn(*mut H);
    join_lobby = "Discord_Client_CreateOrJoinLobby": unsafe extern "C" fn(*mut H, DStr, LobbyCb, FreeFn, *mut c_void);
    leave_lobby = "Discord_Client_LeaveLobby": unsafe extern "C" fn(*mut H, u64, ResultCb, FreeFn, *mut c_void);
    start_call = "Discord_Client_StartCall": unsafe extern "C" fn(*mut H, u64, *mut CallH) -> bool;
    end_call = "Discord_Client_EndCall": unsafe extern "C" fn(*mut H, u64, DoneCb, FreeFn, *mut c_void);
    mute_all = "Discord_Client_SetSelfMuteAll": unsafe extern "C" fn(*mut H, bool);
    deaf_all = "Discord_Client_SetSelfDeafAll": unsafe extern "C" fn(*mut H, bool);
    current_user = "Discord_Client_GetCurrentUserV2": unsafe extern "C" fn(*mut H, *mut H) -> bool;
    get_user = "Discord_Client_GetUser": unsafe extern "C" fn(*mut H, u64, *mut H) -> bool;
    user_drop = "Discord_UserHandle_Drop": unsafe extern "C" fn(*mut H);
    user_name = "Discord_UserHandle_DisplayName": unsafe extern "C" fn(*mut H, *mut DStr);
    user_id = "Discord_UserHandle_Id": unsafe extern "C" fn(*mut H) -> u64;
    call_drop = "Discord_Call_Drop": unsafe extern "C" fn(*mut CallH);
    call_people = "Discord_Call_GetParticipants": unsafe extern "C" fn(*mut CallH, *mut U64Span);
    call_on_speaking = "Discord_Call_SetSpeakingStatusChangedCallback": unsafe extern "C" fn(*mut CallH, UserBoolCb, FreeFn, *mut c_void);
    call_on_people = "Discord_Call_SetParticipantChangedCallback": unsafe extern "C" fn(*mut CallH, UserBoolCb, FreeFn, *mut c_void);
    call_on_voice = "Discord_Call_SetOnVoiceStateChangedCallback": unsafe extern "C" fn(*mut CallH, UserCb, FreeFn, *mut c_void);
    call_on_status = "Discord_Call_SetStatusChangedCallback": unsafe extern "C" fn(*mut CallH, StatusCb, FreeFn, *mut c_void);
    call_voice = "Discord_Call_GetVoiceStateHandle": unsafe extern "C" fn(*mut CallH, u64, *mut H) -> bool;
    voice_drop = "Discord_VoiceStateHandle_Drop": unsafe extern "C" fn(*mut H);
    voice_mute = "Discord_VoiceStateHandle_SelfMute": unsafe extern "C" fn(*mut H) -> bool;
    voice_deaf = "Discord_VoiceStateHandle_SelfDeaf": unsafe extern "C" fn(*mut H) -> bool;
    result_drop = "Discord_ClientResult_Drop": unsafe extern "C" fn(*mut H);
    result_ok = "Discord_ClientResult_Successful": unsafe extern "C" fn(*mut H) -> bool;
    result_error = "Discord_ClientResult_Error": unsafe extern "C" fn(*mut H, *mut DStr);
}

// Client statuses (Discord_Client_Status) and call statuses (Discord_Call_Status) this looks at.
const CLIENT_DISCONNECTED: i32 = 0;
const CLIENT_READY: i32 = 3;
const CALL_DISCONNECTED: i32 = 0;
const CALL_CONNECTED: i32 = 4;
const TOKEN_BEARER: i32 = 1;

// ---------------------------------------------------------------- callbacks: they only note what happened

enum Ev {
    Authorized(Result<(String, String), String>),
    Token(Result<(String, String), String>),
    TokenSet(Result<(), String>),
    Status(i32),
    Lobby(Result<u64, String>),
    Left,
    Speaking(u64, bool),
    People,
    VoiceState,
    CallStatus(i32),
}

thread_local! {
    static EVENTS: RefCell<Vec<Ev>> = const { RefCell::new(Vec::new()) };
    static SDK: RefCell<Option<&'static Sdk>> = const { RefCell::new(None) };
}

fn note(ev: Ev) {
    EVENTS.with(|e| e.borrow_mut().push(ev));
}

fn sdk() -> &'static Sdk {
    SDK.with(|s| s.borrow().expect("voice thread"))
}

/// Copies a string the SDK gave away and frees it.
unsafe fn take(s: DStr) -> String {
    if s.ptr.is_null() {
        return String::new();
    }
    let out = String::from_utf8_lossy(std::slice::from_raw_parts(s.ptr, s.size)).into_owned();
    (sdk().free)(s.ptr as *mut c_void);
    out
}

/// Ok, or the result's error; the result is dropped either way.
unsafe fn outcome(r: *mut H) -> Result<(), String> {
    let s = sdk();
    let ok = (s.result_ok)(r);
    let mut err = DStr::empty();
    if !ok {
        (s.result_error)(r, &mut err);
    }
    (s.result_drop)(r);
    if ok {
        Ok(())
    } else {
        let e = take(err);
        Err(if e.is_empty() { "Discord said no.".into() } else { e })
    }
}

unsafe extern "C" fn no_free(_: *mut c_void) {}

unsafe extern "C" fn on_authorized(r: *mut H, code: DStr, redirect: DStr, _: *mut c_void) {
    let (code, redirect) = (take(code), take(redirect));
    note(Ev::Authorized(outcome(r).map(|_| (code, redirect))));
}

unsafe extern "C" fn on_token(r: *mut H, access: DStr, refresh: DStr, _kind: i32, _expires: i32, scopes: DStr, _: *mut c_void) {
    let (access, refresh) = (take(access), take(refresh));
    let _ = take(scopes);
    note(Ev::Token(outcome(r).map(|_| (access, refresh))));
}

unsafe extern "C" fn on_token_set(r: *mut H, _: *mut c_void) {
    note(Ev::TokenSet(outcome(r)));
}

unsafe extern "C" fn on_status(status: i32, _error: i32, _detail: i32, _: *mut c_void) {
    note(Ev::Status(status));
}

unsafe extern "C" fn on_lobby(r: *mut H, id: u64, _: *mut c_void) {
    note(Ev::Lobby(outcome(r).map(|_| id)));
}

unsafe extern "C" fn on_left(r: *mut H, _: *mut c_void) {
    let _ = outcome(r);
    note(Ev::Left);
}

unsafe extern "C" fn on_call_ended(_: *mut c_void) {}

unsafe extern "C" fn on_speaking(user: u64, speaking: bool, _: *mut c_void) {
    note(Ev::Speaking(user, speaking));
}

unsafe extern "C" fn on_people(user: u64, added: bool, _: *mut c_void) {
    let _ = (user, added);
    note(Ev::People);
}

unsafe extern "C" fn on_voice(user: u64, _: *mut c_void) {
    let _ = user;
    note(Ev::VoiceState);
}

unsafe extern "C" fn on_call_status(status: i32, _error: i32, _detail: i32, _: *mut c_void) {
    note(Ev::CallStatus(status));
}

// ---------------------------------------------------------------- the voice thread

struct Voice {
    client: Box<H>,
    verifier: Option<Box<H>>,
    connected: bool,
    /// The call you want to be in, whether you're there yet or not.
    secret: Option<String>,
    /// The call Discord was asked to join and hasn't answered about.
    asked: Option<String>,
    /// Whether the call you're in has been up: only then does "disconnected" mean Discord dropped it.
    up: bool,
    /// Signing in with the saved link right now.
    signing: bool,
    /// The connection was lost: when to sign in again, and how many tries are left.
    retry: Option<Instant>,
    tries: u8,
    lobby: u64,
    call: Option<Box<CallH>>,
    names: std::collections::HashMap<u64, String>,
    me: u64,
}

fn run(app: &AppHandle, lib: &Path, rx: Receiver<Cmd>) -> Result<(), String> {
    // Kept for the launcher's life: callbacks may still point into it.
    let s: &'static Sdk = Box::leak(Box::new(Sdk::load(lib)?));
    SDK.with(|c| *c.borrow_mut() = Some(s));
    let mut v = Voice { client: Box::new(H::new()), verifier: None, connected: false, secret: None, asked: None, up: false, signing: false, retry: None, tries: 0, lobby: 0, call: None, names: Default::default(), me: 0 };
    // SAFETY: from here on every SDK call is on this thread, with handles this thread owns.
    unsafe {
        (s.client_init)(&mut *v.client);
        (s.set_app_id)(&mut *v.client, APP_ID);
        (s.on_status)(&mut *v.client, on_status, no_free, std::ptr::null_mut());
    }
    v.sign_in(app);
    let mut beat = Instant::now();
    loop {
        loop {
            match rx.try_recv() {
                Ok(cmd) => v.command(app, cmd),
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => return Ok(()),
            }
        }
        // SAFETY: the SDK runs its queued callbacks here, on this thread.
        unsafe { (s.run_callbacks)() };
        for ev in EVENTS.with(|e| std::mem::take(&mut *e.borrow_mut())) {
            v.event(app, ev);
        }
        if v.retry.is_some_and(|at| Instant::now() >= at) {
            v.sign_in(app);
        }
        // Every two seconds, so the game can tell the launcher is still there.
        if beat.elapsed() > Duration::from_secs(2) {
            beat = Instant::now();
            publish(app, &view().lock().unwrap());
        }
        std::thread::sleep(Duration::from_millis(16));
    }
}

/// Unlinking also takes this launcher off the account's list of apps at Discord. Without internet that isn't possible;
/// the link on this PC is gone either way.
fn tell_discord() {
    let Some(refresh) = saved_refresh() else { return };
    tauri::async_runtime::spawn(async move {
        let form = [("client_id", APP_ID.to_string()), ("token", refresh), ("token_type_hint", "refresh_token".to_string())];
        let _ = crate::net::client().post("https://discord.com/api/oauth2/token/revoke").form(&form).send().await;
    });
}

fn saved_refresh() -> Option<String> {
    let raw = crate::auth::load_sealed(&token_path())?;
    let v: Value = serde_json::from_slice(&raw).ok()?;
    v.get("refresh").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from)
}

/// How often a lost connection is tried again.
const AGAIN: u8 = 120;

impl Voice {
    /// Signs in to Discord with the saved link.
    fn sign_in(&mut self, app: &AppHandle) {
        self.retry = None;
        match saved_refresh() {
            Some(refresh) => {
                self.signing = true;
                set(app, |w| w.state = "connecting");
                // SAFETY: on the voice thread, with the client it owns; the string is copied by the call.
                unsafe { (sdk().refresh_token)(&mut *self.client, APP_ID, DStr::of(&refresh), on_token, no_free, std::ptr::null_mut()) };
            }
            None => set(app, |w| {
                w.state = "unlinked";
                w.linked = false;
            }),
        }
    }

    /// Joins the wanted call, unless you're in one, or Discord still has to answer about one (then it's looked at again).
    fn go(&mut self, app: &AppHandle) {
        if !self.connected || self.lobby != 0 || self.asked.is_some() {
            return;
        }
        let Some(secret) = self.secret.clone() else { return };
        set(app, |w| {
            w.state = "joining";
            w.error.clear();
        });
        // SAFETY: on the voice thread, with the client it owns; the string is copied by the call.
        unsafe { (sdk().join_lobby)(&mut *self.client, DStr::of(&secret), on_lobby, no_free, std::ptr::null_mut()) };
        self.asked = Some(secret);
    }

    fn command(&mut self, app: &AppHandle, cmd: Cmd) {
        let s = sdk();
        // SAFETY (whole match): SDK calls on the voice thread with handles it owns; strings are copied by each call.
        unsafe {
            match cmd {
                Cmd::Link => self.link(app),
                Cmd::Unlink => {
                    UNLINKED.store(true, Ordering::SeqCst);
                    self.secret = None;
                    self.retry = None;
                    self.hang_up();
                    (s.disconnect)(&mut *self.client);
                    self.connected = false;
                    let _ = std::fs::remove_file(token_path());
                    set(app, |w| {
                        w.linked = false;
                        w.state = "unlinked";
                        w.me.clear();
                        w.people.clear();
                    });
                }
                Cmd::Join(secret) => {
                    if self.lobby != 0 && self.secret.as_ref() != Some(&secret) {
                        self.hang_up();
                        set(app, |w| w.people.clear());
                    }
                    self.secret = Some(secret);
                    if self.connected {
                        self.go(app);
                    } else if !view().lock().unwrap().linked {
                        self.link(app);
                    } else if !self.signing {
                        self.sign_in(app);
                    }
                }
                Cmd::Party(now) => {
                    if self.secret.is_some() && self.secret != now {
                        self.command(app, now.map_or(Cmd::Leave, Cmd::Join));
                    }
                }
                Cmd::Leave => {
                    self.secret = None;
                    self.hang_up();
                    set(app, |w| {
                        w.people.clear();
                        if w.state == "call" || w.state == "joining" {
                            w.state = "ready";
                        }
                    });
                }
                Cmd::Mute(on) => {
                    (s.mute_all)(&mut *self.client, on);
                    set(app, |w| w.muted = on);
                }
                Cmd::Deaf(on) => {
                    (s.deaf_all)(&mut *self.client, on);
                    set(app, |w| w.deafened = on);
                }
            }
        }
    }

    /// Opens Discord to ask for the account (PKCE: no secret is needed, nor kept).
    unsafe fn link(&mut self, app: &AppHandle) {
        UNLINKED.store(false, Ordering::SeqCst);
        let s = sdk();
        if let Some(mut old) = self.verifier.take() {
            (s.verifier_drop)(&mut *old);
        }
        let mut verifier = Box::new(H::new());
        (s.make_verifier)(&mut *self.client, &mut *verifier);
        let mut challenge = H::new();
        (s.verifier_challenge)(&mut *verifier, &mut challenge);
        let mut scopes = DStr::empty();
        (s.comm_scopes)(&mut scopes);
        let scopes = take(scopes);
        let mut args = H::new();
        (s.args_init)(&mut args);
        (s.args_client)(&mut args, APP_ID);
        (s.args_scopes)(&mut args, DStr::of(&scopes));
        (s.args_challenge)(&mut args, &mut challenge);
        (s.authorize)(&mut *self.client, &mut args, on_authorized, no_free, std::ptr::null_mut());
        (s.args_drop)(&mut args);
        (s.challenge_drop)(&mut challenge);
        self.verifier = Some(verifier);
        set(app, |w| {
            w.state = "linking";
            w.error.clear();
        });
    }

    unsafe fn hang_up(&mut self) {
        let s = sdk();
        self.up = false;
        if let Some(mut call) = self.call.take() {
            (s.call_drop)(&mut *call);
        }
        if self.lobby != 0 {
            (s.end_call)(&mut *self.client, self.lobby, on_call_ended, no_free, std::ptr::null_mut());
            (s.leave_lobby)(&mut *self.client, self.lobby, on_left, no_free, std::ptr::null_mut());
            self.lobby = 0;
        }
    }

    unsafe fn name(&mut self, id: u64) -> String {
        if let Some(n) = self.names.get(&id) {
            return n.clone();
        }
        let s = sdk();
        let mut user = H::new();
        if !(s.get_user)(&mut *self.client, id, &mut user) {
            return "Someone".into();
        }
        let mut name = DStr::empty();
        (s.user_name)(&mut user, &mut name);
        (s.user_drop)(&mut user);
        let name = take(name);
        self.names.insert(id, name.clone());
        name
    }

    /// Everyone in the call as they are now.
    unsafe fn people(&mut self, app: &AppHandle) {
        let s = sdk();
        let Some(call) = self.call.as_mut() else { return };
        let call: *mut CallH = &mut **call;
        let mut span = U64Span { ptr: std::ptr::null_mut(), size: 0 };
        (s.call_people)(call, &mut span);
        let ids: Vec<u64> = if span.ptr.is_null() { vec![] } else { std::slice::from_raw_parts(span.ptr, span.size).to_vec() };
        if !span.ptr.is_null() {
            (s.free)(span.ptr as *mut c_void);
        }
        let speaking: std::collections::HashMap<u64, bool> = view().lock().unwrap().people.iter().map(|p| (p.id, p.speaking)).collect();
        let mut out = Vec::new();
        for id in ids {
            let mut state = H::new();
            let (muted, deafened) = if (s.call_voice)(call, id, &mut state) {
                let m = ((s.voice_mute)(&mut state), (s.voice_deaf)(&mut state));
                (s.voice_drop)(&mut state);
                m
            } else {
                (false, false)
            };
            let name = self.name(id);
            out.push(Person { id, name, me: id == self.me, speaking: *speaking.get(&id).unwrap_or(&false), muted, deafened });
        }
        set(app, |w| w.people = out);
    }

    fn event(&mut self, app: &AppHandle, ev: Ev) {
        let s = sdk();
        if UNLINKED.load(Ordering::SeqCst) && matches!(ev, Ev::Authorized(_) | Ev::Token(_)) {
            return;
        }
        // SAFETY (whole match): as in command().
        unsafe {
            match ev {
                Ev::Authorized(Ok((code, redirect))) => {
                    let Some(mut verifier) = self.verifier.take() else { return };
                    let mut text = DStr::empty();
                    (s.verifier_text)(&mut *verifier, &mut text);
                    let text = take(text);
                    (s.verifier_drop)(&mut *verifier);
                    set(app, |w| w.state = "connecting");
                    (s.get_token)(&mut *self.client, APP_ID, DStr::of(&code), DStr::of(&text), DStr::of(&redirect), on_token, no_free, std::ptr::null_mut());
                }
                Ev::Authorized(Err(err)) => {
                    self.secret = None;
                    set(app, |w| {
                        w.state = if w.linked { "ready" } else { "unlinked" };
                        w.error = format!("Discord didn't link: {err}");
                    });
                }
                Ev::Token(Ok((access, refresh))) => {
                    let _ = crate::auth::save_sealed(&token_path(), json!({ "refresh": refresh }).to_string().as_bytes());
                    set(app, |w| w.linked = true);
                    (s.update_token)(&mut *self.client, TOKEN_BEARER, DStr::of(&access), on_token_set, no_free, std::ptr::null_mut());
                }
                Ev::Token(Err(err)) => {
                    // Offline, or a link Discord no longer takes: the saved one is kept (offline it works again
                    // next time), and linking again replaces it.
                    self.signing = false;
                    if self.tries > 0 {
                        // It worked a moment ago, so it's most likely the internet: again in a while.
                        self.tries -= 1;
                        // Every 20 seconds at first, then every minute for up to two hours.
                        self.retry = Some(Instant::now() + Duration::from_secs(if self.tries >= AGAIN - 6 { 20 } else { 60 }));
                        set(app, |w| w.error = "No connection to Discord. You're back in as soon as there is one.".into());
                        return;
                    }
                    self.secret = None;
                    set(app, |w| {
                        w.state = "unlinked";
                        w.error = format!("Couldn't sign in to Discord. Link it again if this keeps happening ({err})");
                    });
                }
                Ev::TokenSet(Ok(())) => (s.connect)(&mut *self.client),
                Ev::TokenSet(Err(err)) => {
                    self.signing = false;
                    self.secret = None;
                    set(app, |w| {
                        w.state = "unlinked";
                        w.error = err;
                    });
                }
                Ev::Status(CLIENT_READY) => {
                    self.connected = true;
                    self.signing = false;
                    self.retry = None;
                    self.tries = 0;
                    set(app, |w| w.error.clear());
                    let mut user = H::new();
                    let mut me = String::new();
                    if (s.current_user)(&mut *self.client, &mut user) {
                        self.me = (s.user_id)(&mut user);
                        let mut name = DStr::empty();
                        (s.user_name)(&mut user, &mut name);
                        me = take(name);
                        (s.user_drop)(&mut user);
                    }
                    set(app, |w| {
                        w.me = me;
                        if w.state != "call" && w.state != "joining" {
                            w.state = "ready";
                        }
                    });
                    self.go(app);
                }
                Ev::Status(CLIENT_DISCONNECTED) => {
                    if self.connected {
                        self.tries = AGAIN;
                    }
                    self.connected = false;
                    self.signing = false;
                    // The call went with the connection. `secret` stays, so signing in again puts you back in it.
                    if let Some(mut call) = self.call.take() {
                        (s.call_drop)(&mut *call);
                    }
                    self.lobby = 0;
                    self.asked = None;
                    let linked = view().lock().unwrap().linked;
                    if linked {
                        self.retry = Some(Instant::now() + Duration::from_secs(5));
                    }
                    set(app, |w| {
                        w.people.clear();
                        if linked {
                            w.state = "connecting";
                        }
                    });
                }
                Ev::Status(_) => {}
                Ev::Lobby(Ok(id)) => {
                    // Left (or moved to another call) while Discord was still joining this one: out of it again.
                    if self.asked.take() != self.secret {
                        (s.leave_lobby)(&mut *self.client, id, on_left, no_free, std::ptr::null_mut());
                        self.go(app);
                        return;
                    }
                    self.lobby = id;
                    let mut call = Box::new(CallH { opaque: [std::ptr::null_mut(); 3] });
                    if (s.start_call)(&mut *self.client, id, &mut *call) {
                        (s.call_on_speaking)(&mut *call, on_speaking, no_free, std::ptr::null_mut());
                        (s.call_on_people)(&mut *call, on_people, no_free, std::ptr::null_mut());
                        (s.call_on_voice)(&mut *call, on_voice, no_free, std::ptr::null_mut());
                        (s.call_on_status)(&mut *call, on_call_status, no_free, std::ptr::null_mut());
                        self.call = Some(call);
                        let (muted, deafened) = {
                            let w = view().lock().unwrap();
                            (w.muted, w.deafened)
                        };
                        (s.mute_all)(&mut *self.client, muted);
                        (s.deaf_all)(&mut *self.client, deafened);
                    } else {
                        self.secret = None;
                        self.hang_up();
                        set(app, |w| {
                            w.state = "ready";
                            w.error = "Discord couldn't start the call. Try again in a moment.".into();
                        });
                        return;
                    }
                    set(app, |w| w.state = "call");
                    self.people(app);
                }
                Ev::Lobby(Err(err)) => {
                    if self.asked.take() != self.secret {
                        self.go(app);
                        return;
                    }
                    self.secret = None;
                    set(app, |w| {
                        w.state = "ready";
                        w.error = format!("Couldn't join the party's voice: {err}");
                    });
                }
                Ev::Left => {}
                Ev::Speaking(id, on) => set(app, |w| {
                    if let Some(p) = w.people.iter_mut().find(|p| p.id == id) {
                        p.speaking = on;
                    }
                }),
                Ev::People | Ev::VoiceState => self.people(app),
                Ev::CallStatus(CALL_CONNECTED) => {
                    self.up = true;
                    self.people(app);
                }
                Ev::CallStatus(CALL_DISCONNECTED) if self.up && self.lobby != 0 => {
                    self.secret = None;
                    self.hang_up();
                    set(app, |w| {
                        w.state = "ready";
                        w.people.clear();
                        w.error = "Discord dropped the call. Join again to come back.".into();
                    });
                }
                Ev::CallStatus(_) => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every function this uses is in the real library:  AH_VOICE_SDK=<path to discord_partner_sdk> cargo test voice -- --ignored
    #[test]
    #[ignore]
    fn library_has_everything() {
        let path = std::env::var("AH_VOICE_SDK").expect("AH_VOICE_SDK");
        let s = Sdk::load(Path::new(&path)).expect("loads");
        let mut scopes = DStr::empty();
        // SAFETY: a static function that only fills in a string, freed by the SDK's own free.
        let scopes = unsafe {
            (s.comm_scopes)(&mut scopes);
            let out = String::from_utf8_lossy(std::slice::from_raw_parts(scopes.ptr, scopes.size)).into_owned();
            (s.free)(scopes.ptr as *mut c_void);
            out
        };
        assert!(scopes.contains("sdk.social_layer"), "{scopes}");
        assert_eq!(sha256(&std::fs::read(&path).unwrap()), platform().unwrap().2);
    }
}
