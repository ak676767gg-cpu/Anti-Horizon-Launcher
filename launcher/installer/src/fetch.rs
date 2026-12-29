// Finds the newest launcher, downloads it and checks it. The version file on anti-horizon.com is the one installed
// launchers update from, and the download has to carry a signature from the same key they check. This program is meant
// to stay the same for years: only the version file changes.
use minisign_verify::{PublicKey, Signature};
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const FEED: &str = "https://anti-horizon.com/launcher/latest.json";
const KEY: &str = "RWRjlFiZm9WZJb7ASRw/1wYgffyFN+ytLomo+9WbQ2rm7aOGP0q1aPl0";
/// A signed launcher older than this is never installed, so an old copy can't be passed off as the newest.
const OLDEST: [u64; 3] = [0, 9, 2];
const MOST: u64 = 400 * 1024 * 1024;

pub enum Stop {
    Cancelled,
    Failed(String),
}

pub fn failed(text: impl Into<String>) -> Stop {
    Stop::Failed(text.into())
}

fn platform() -> &'static str {
    if cfg!(windows) {
        "windows-x86_64"
    } else if cfg!(target_os = "macos") {
        "darwin-aarch64"
    } else {
        "linux-x86_64-appimage"
    }
}

fn feed() -> String {
    #[cfg(feature = "trial")]
    if let Ok(url) = std::env::var("AH_INSTALLER_FEED") {
        return url;
    }
    FEED.into()
}

fn numbers(version: &str) -> Option<[u64; 3]> {
    let mut parts = version.split('.').map(|p| p.parse().ok());
    let v = [parts.next()??, parts.next()??, parts.next()??];
    parts.next().is_none().then_some(v)
}

/// The signature in the version file is a whole minisign signature file, in base64.
fn base64(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let (mut hold, mut bits) = (0u32, 0);
    for c in text.trim().trim_end_matches('=').bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        hold = (hold << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((hold >> bits) as u8);
            hold &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// The bytes are the launcher this version file names, signed with the launcher's update key.
pub fn check(bytes: &[u8], signature: &str, version: &str) -> Result<(), Stop> {
    let wrong = || failed("The download didn't pass its safety check, so nothing was installed.");
    let text = base64(signature).and_then(|b| String::from_utf8(b).ok()).ok_or_else(wrong)?;
    let sig = Signature::decode(&text).map_err(|_| wrong())?;
    PublicKey::from_base64(KEY).map_err(|_| wrong())?.verify(bytes, &sig, false).map_err(|_| wrong())?;
    // Part of what is signed, so an older launcher can't carry a newer number.
    let named = sig.trusted_comment().split_whitespace().any(|w| w.strip_prefix("version:") == Some(version));
    let new_enough = numbers(version).is_some_and(|v| v >= OLDEST);
    if named && new_enough { Ok(()) } else { Err(wrong()) }
}

fn agent() -> ureq::Agent {
    let secure = !cfg!(feature = "trial");
    let config = ureq::Agent::config_builder()
        .https_only(secure)
        .timeout_connect(Some(Duration::from_secs(20)))
        .timeout_recv_response(Some(Duration::from_secs(30)))
        .user_agent("AntiHorizonInstaller/1");
    #[cfg(any(windows, target_os = "macos"))]
    let config = config.tls_config(
        ureq::tls::TlsConfig::builder()
            .provider(ureq::tls::TlsProvider::NativeTls)
            .root_certs(ureq::tls::RootCerts::PlatformVerifier)
            .build(),
    );
    #[cfg(not(any(windows, target_os = "macos")))]
    let config = config.tls_config(ureq::tls::TlsConfig::builder().root_certs(ureq::tls::RootCerts::PlatformVerifier).build());
    config.build().into()
}

/// `tell` hears how much is here and how much there is (0 when the server doesn't say).
pub fn newest(cancel: &AtomicBool, tell: impl Fn(u64, u64)) -> Result<Vec<u8>, Stop> {
    let agent = agent();
    let offline = |_| failed("Couldn't reach anti-horizon.com. Check your internet connection, then try again.");
    let text = agent.get(feed()).call().map_err(offline)?.body_mut().with_config().limit(1 << 20).read_to_string().map_err(offline)?;
    let unreadable = || failed("The version list couldn't be read. Try again in a few minutes.");
    let list: serde_json::Value = serde_json::from_str(&text).map_err(|_| unreadable())?;
    let version = list["version"].as_str().ok_or_else(unreadable)?.to_string();
    let entry = &list["platforms"][platform()];
    let (Some(url), Some(signature)) = (entry["url"].as_str(), entry["signature"].as_str()) else { return Err(unreadable()) };
    if numbers(&version).is_none() {
        return Err(unreadable());
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(Stop::Cancelled);
    }

    let broke = || failed("The download stopped before it was finished. Check your internet connection, then try again.");
    tell(0, 0);
    let mut response = agent.get(url).call().map_err(|_| broke())?;
    let total = response.body().content_length().unwrap_or(0);
    if total > MOST {
        return Err(broke());
    }
    let mut bytes = Vec::with_capacity(total as usize);
    let mut reader = response.body_mut().with_config().limit(MOST).reader();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(Stop::Cancelled);
        }
        let n = reader.read(&mut chunk).map_err(|_| broke())?;
        if n == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..n]);
        tell(bytes.len() as u64, total);
    }
    if total > 0 && bytes.len() as u64 != total {
        return Err(broke());
    }
    check(&bytes, signature, &version)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        assert_eq!(numbers("0.9.3"), Some([0, 9, 3]));
        assert!(numbers("0.10.0") > numbers("0.9.9"));
        for bad in ["", "1", "1.2", "1.2.3.4", "1.2.x", "../1.2.3"] {
            assert_eq!(numbers(bad), None, "{bad}");
        }
    }

    #[test]
    fn decodes_base64() {
        assert_eq!(base64("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(base64("aGVsbG8h").unwrap(), b"hello!");
        assert!(base64("a*b").is_none());
    }

    /// With a real signed launcher: AH_SIGNED_FILE, AH_SIGNATURE_FILE, AH_SIGNED_VERSION.
    #[test]
    fn real_launcher() {
        let Ok(file) = std::env::var("AH_SIGNED_FILE") else { return };
        let mut bytes = std::fs::read(file).unwrap();
        let sig = std::fs::read_to_string(std::env::var("AH_SIGNATURE_FILE").unwrap()).unwrap();
        let version = std::env::var("AH_SIGNED_VERSION").unwrap();
        assert!(check(&bytes, &sig, &version).is_ok());
        assert!(check(&bytes, &sig, "99.0.0").is_err(), "another version's number");
        assert!(check(&bytes, "", &version).is_err(), "no signature");
        let at = bytes.len() / 2;
        bytes[at] ^= 1;
        assert!(check(&bytes, &sig, &version).is_err(), "one changed bit");
    }
}
