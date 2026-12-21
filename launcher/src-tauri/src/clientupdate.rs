// Client updates without a launcher release. The newest Anti-Horizon client comes from the Anti-Horizon service, which
// hands it only to signed-in launchers (it is never a public download). It is used only when it carries the
// launcher-update key's signature, like launcher updates, and is newer than the client built into this launcher.
// client-publish.py puts a new client on the service.
use crate::store::root;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::path::PathBuf;

/// The launcher-update key's public half (tauri.conf.json, plugins.updater.pubkey, read by build.rs).
const PUBKEY: &str = env!("AH_UPDATE_PUBKEY");
const JAR: &str = "anti-horizon-client.jar";
const DETAILS: &str = "client.json";

/// What the service says about its client (client.json, written by client-publish.py).
#[derive(Serialize, Deserialize)]
struct Details {
    built: u64,
    sha256: String,
    size: u64,
    /// The `tauri signer sign` signature of the jar (base64 of minisign's signature text).
    signature: String,
}

fn dir() -> PathBuf {
    root().join("client")
}

/// When a client jar was built (anti-horizon-build.json inside it, from build-all.py); 0 if it doesn't say.
fn built(jar: &[u8]) -> u64 {
    let Ok(mut z) = zip::ZipArchive::new(std::io::Cursor::new(jar)) else { return 0 };
    let Ok(mut f) = z.by_name("anti-horizon-build.json") else { return 0 };
    let mut text = String::new();
    if std::io::Read::read_to_string(&mut f, &mut text).is_err() {
        return 0;
    }
    serde_json::from_str::<serde_json::Value>(&text).ok().and_then(|v| v.get("built")?.as_u64()).unwrap_or(0)
}

fn text64(s: &str) -> Option<String> {
    String::from_utf8(crate::cosmetics::unbase64(s.trim())?).ok()
}

/// Whether the launcher-update key signed these bytes.
fn signed(jar: &[u8], signature: &str) -> bool {
    let (Some(key), Some(sig)) = (text64(PUBKEY), text64(signature)) else { return false };
    let (Ok(key), Ok(sig)) = (minisign_verify::PublicKey::decode(&key), minisign_verify::Signature::decode(&sig)) else {
        return false;
    };
    key.verify(jar, &sig, true).is_ok()
}

/// The client saved from the service, if it's still there whole and signed.
fn saved() -> Option<Vec<u8>> {
    let d: Details = serde_json::from_slice(&std::fs::read(dir().join(DETAILS)).ok()?).ok()?;
    let jar = std::fs::read(dir().join(JAR)).ok()?;
    signed(&jar, &d.signature).then_some(jar)
}

/// The client to put in instances: the one from the service when it's newer than the built-in one, else that.
pub(crate) fn best(builtin: &'static [u8]) -> Cow<'static, [u8]> {
    match saved() {
        Some(jar) if built(&jar) > built(builtin) => Cow::Owned(jar),
        _ => Cow::Borrowed(builtin),
    }
}

/// Asks the service for its newest client and saves it when it's newer than any client here and properly signed.
/// `downloading` runs just before a download. Quiet on every failure (offline, not signed in, nothing published,
/// a bad signature): the game then starts with the client it has.
pub(crate) async fn refresh(builtin: &'static [u8], downloading: impl Fn()) {
    let Ok(v) = crate::cosmetics::call(reqwest::Method::GET, "/v1/client", None).await else { return };
    let Ok(d) = serde_json::from_value::<Details>(v) else { return };
    let have = saved().map(|j| built(&j)).unwrap_or(0).max(built(builtin));
    if d.built <= have {
        return;
    }
    downloading();
    let Ok(jar) = crate::cosmetics::fetch_bytes("/v1/client/jar").await else { return };
    let sum = format!("{:x}", Sha256::digest(&jar));
    if jar.len() as u64 != d.size || !sum.eq_ignore_ascii_case(&d.sha256) || built(&jar) != d.built || !signed(&jar, &d.signature) {
        return;
    }
    let folder = dir();
    if std::fs::create_dir_all(&folder).is_err() {
        return;
    }
    // The jar first, then its details: a half-saved update fails the signature check and is ignored.
    let part = folder.join(format!("{JAR}.part"));
    if std::fs::write(&part, &jar).is_ok() && std::fs::rename(&part, folder.join(JAR)).is_ok() {
        if let Ok(text) = serde_json::to_vec(&d) {
            let _ = std::fs::write(folder.join(DETAILS), text);
        }
    }
}

#[cfg(test)]
mod tests {
    /// A client put on the service by client-publish.py passes the checks a launcher makes, and one changed byte fails
    /// them. Skipped when no client is staged there.
    #[test]
    fn staged_client_is_signed() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../cosmetics/service/client");
        let (Ok(jar), Ok(details)) = (std::fs::read(dir.join(super::JAR)), std::fs::read(dir.join(super::DETAILS))) else { return };
        let d: super::Details = serde_json::from_slice(&details).unwrap();
        assert_eq!(super::built(&jar), d.built);
        assert!(d.built > 0);
        assert!(super::signed(&jar, &d.signature));
        let mut bad = jar.clone();
        let n = bad.len() / 2;
        bad[n] ^= 1;
        assert!(!super::signed(&bad, &d.signature));
    }
}
