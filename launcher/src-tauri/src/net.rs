// Downloads: one shared HTTP client (https only, kept-alive connections), many files at once, every file checked against
// its SHA-1 when it arrives and written through a .part file, so a broken download never looks finished.
use crate::store::e;
use futures::{stream, StreamExt};
use sha1::{Digest, Sha1};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

const PARALLEL: usize = 48;
/// The most a file may be when its list doesn't say how big it is.
const UNSIZED_MAX: u64 = 4 << 30;
/// The most a JSON answer may be: the biggest real ones are a few MB.
const JSON_MAX: usize = 64 << 20;

pub fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(concat!("AntiHorizonLauncher/", env!("CARGO_PKG_VERSION"), " (+https://anti-horizon.com)"))
            .pool_max_idle_per_host(PARALLEL)
            // The development copy also talks to test servers on this PC.
            .https_only(cfg!(not(debug_assertions)))
            .connect_timeout(Duration::from_secs(15))
            // Only silence ends a download: a big file on a slow connection may take as long as it needs.
            .read_timeout(Duration::from_secs(60))
            .build()
            .expect("HTTP client")
    })
}

/// How an error starts when a site couldn't be reached at all, as opposed to answering no.
const NO_WAY: &str = "There's no connection to ";

pub fn no_way(who: &str) -> String {
    format!("{NO_WAY}{who}. Check your internet.")
}

/// True for errors made by `no_way`, wherever they ended up.
pub fn is_no_way(err: &str) -> bool {
    err.contains(NO_WAY)
}

/// A request that failed: no connection, or whatever else went wrong.
pub fn why(err: reqwest::Error, who: &str) -> String {
    if err.is_connect() || err.is_timeout() {
        no_way(who)
    } else {
        format!("Couldn't reach {who} ({err})")
    }
}

/// Set while a game is started without internet, so what's saved on this PC is used without asking the web first.
static AWAY: AtomicBool = AtomicBool::new(false);

pub fn set_away(away: bool) {
    AWAY.store(away, Ordering::SeqCst);
}

pub fn away() -> bool {
    AWAY.load(Ordering::SeqCst)
}

pub fn host(url: &str) -> &str {
    url.split('/').nth(2).unwrap_or(url)
}

pub async fn get_json<T: serde::de::DeserializeOwned>(url: &str) -> Result<T, String> {
    let resp = client().get(url).send().await.map_err(|err| why(err, host(url)))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("{} answered {status}", host(url)));
    }
    json_of(resp).await
}

/// A whole answer in memory, up to `max` bytes.
pub async fn bytes_of(mut resp: reqwest::Response, max: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(e)? {
        if out.len() + chunk.len() > max {
            return Err(format!("{} sent more than it should", host(resp.url().as_str())));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub async fn json_of<T: serde::de::DeserializeOwned>(resp: reqwest::Response) -> Result<T, String> {
    serde_json::from_slice(&bytes_of(resp, JSON_MAX).await?).map_err(e)
}

/// Old version lists still say http:// for servers that answer on https:// too.
fn secure(url: &str) -> String {
    let here = cfg!(debug_assertions) && matches!(host(url).split(':').next(), Some("127.0.0.1" | "localhost"));
    match url.strip_prefix("http://") {
        Some(rest) if !here => format!("https://{rest}"),
        _ => url.to_string(),
    }
}

/// The first word of a .sha1 file, when it is a SHA-1.
fn sha1_word(text: &str) -> Option<String> {
    let word = text.split_whitespace().next()?;
    (word.len() == 40 && word.bytes().all(|b| b.is_ascii_hexdigit())).then(|| word.to_ascii_lowercase())
}

/// The SHA-1 a Maven server (Forge, NeoForge, Fabric, Quilt, Mojang) publishes next to a file. None when it has none.
pub async fn published_sha1(url: &str) -> Result<Option<String>, String> {
    let url = format!("{}.sha1", secure(url));
    let resp = client().get(&url).send().await.map_err(|err| why(err, host(&url)))?;
    let status = resp.status();
    if status.is_client_error() && status.as_u16() != 429 {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(format!("{} answered {status}", host(&url)));
    }
    Ok(sha1_word(&String::from_utf8_lossy(&bytes_of(resp, 64 << 10).await?)))
}

#[derive(Clone, Debug)]
pub struct Job {
    pub url: String,
    pub path: PathBuf,
    pub sha1: Option<String>,
    pub size: Option<u64>,
}

pub fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

pub fn sha1_hex(bytes: &[u8]) -> String {
    let mut h = Sha1::new();
    h.update(bytes);
    hex(&h.finalize())
}

/// Present = exists at the expected size. Hashes are checked on download, not on every launch, which keeps a
/// second launch near instant even with thousands of asset files.
pub fn present(job: &Job) -> bool {
    match std::fs::metadata(&job.path) {
        Ok(m) => m.is_file() && match job.size { Some(s) => m.len() == s, None => m.len() > 0 },
        Err(_) => false,
    }
}

pub fn sha1_of(path: &std::path::Path) -> std::io::Result<String> {
    let mut h = Sha1::new();
    std::io::copy(&mut std::fs::File::open(path)?, &mut h)?;
    Ok(hex(&h.finalize()))
}

/// Takes away the files that aren't what they should be, so they're downloaded again. Slow: only after a crash.
pub fn drop_damaged(jobs: &[Job]) {
    for job in jobs {
        let Some(want) = &job.sha1 else { continue };
        if sha1_of(&job.path).is_ok_and(|have| !have.eq_ignore_ascii_case(want)) {
            let _ = std::fs::remove_file(&job.path);
        }
    }
}

/// A file on its way, gone again if it didn't get there.
struct Part(PathBuf);

impl Drop for Part {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Streams to disk through a .part file, hashing as it goes, so even Java's 100 MB modules file never sits in
/// memory whole.
async fn fetch_once(job: &Job, part: &PathBuf, got: &mut (Sha1, u64)) -> Result<(), String> {
    let url = secure(&job.url);
    // A library whose list has no hash for it: its server publishes one.
    let want = match &job.sha1 {
        None if url.ends_with(".jar") => published_sha1(&url).await?,
        known => known.clone(),
    };
    let most = job.size.unwrap_or(UNSIZED_MAX);
    // The part an earlier try got is kept: the server is asked for the rest.
    let mut ask = client().get(&url);
    if got.1 > 0 {
        ask = ask.header("Range", format!("bytes={}-", got.1));
    }
    let mut resp = ask.send().await.map_err(|err| why(err, host(&url)))?;
    let goes_on = resp.status().as_u16() == 206
        && resp.headers().get("content-range").and_then(|v| v.to_str().ok()).is_some_and(|v| v.starts_with(&format!("bytes {}-", got.1)));
    if !goes_on {
        let refused = got.1 > 0 && !resp.status().is_success();
        *got = (Sha1::new(), 0);
        if refused {
            return Err(format!("HTTP {}", resp.status()));
        }
    }
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    if let Some(dir) = job.path.parent() {
        tokio::fs::create_dir_all(dir).await.map_err(e)?;
    }
    let mut file = if goes_on { tokio::fs::OpenOptions::new().append(true).open(part).await } else { tokio::fs::File::create(part).await }.map_err(e)?;
    let broke = loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                if got.1 + chunk.len() as u64 > most {
                    *got = (Sha1::new(), 0);
                    return Err("bigger than it should be".into());
                }
                if let Err(err) = file.write_all(&chunk).await {
                    *got = (Sha1::new(), 0);
                    return Err(e(err));
                }
                got.0.update(&chunk);
                got.1 += chunk.len() as u64;
            }
            Ok(None) => break None,
            Err(err) => break Some(e(err)),
        }
    };
    if let Err(err) = file.flush().await {
        *got = (Sha1::new(), 0);
        return Err(e(err));
    }
    drop(file);
    if let Some(err) = broke {
        return Err(err);
    }
    let (hasher, written) = std::mem::replace(got, (Sha1::new(), 0));
    let good = want.map_or(true, |want| hex(&hasher.finalize()).eq_ignore_ascii_case(&want)) && job.size.map_or(true, |size| size == written);
    if !good {
        return Err("checksum mismatch".into());
    }
    match tokio::fs::rename(part, &job.path).await {
        // The other download of it was first, and something has it open already.
        Err(_) if job.size.is_some() && present(job) => Ok(()),
        done => done.map_err(e),
    }
}

/// One file, up to three tries.
pub async fn fetch(job: &Job) -> Result<(), String> {
    // A name of its own: the same file can be wanted twice at once (two versions getting ready together).
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let part = PathBuf::from(format!("{}.{}.part", job.path.display(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _gone = Part(part.clone());
    let mut got = (Sha1::new(), 0u64);
    let mut last = String::new();
    for attempt in 0..3u64 {
        match fetch_once(job, &part, &mut got).await {
            Ok(()) => return Ok(()),
            // Nothing answers: trying this file again and again only keeps the player waiting.
            Err(err) if is_no_way(&err) && (away() || attempt > 0) => return Err(err),
            Err(err) => {
                last = err;
                tokio::time::sleep(Duration::from_millis(400 * (attempt + 1))).await;
            }
        }
    }
    Err(format!("Could not download {} ({last})", job.url))
}

/// Everything not already present, PARALLEL at a time; progress(done, total) as it goes.
pub async fn download_all<F>(jobs: Vec<Job>, progress: F) -> Result<(), String>
where
    F: Fn(usize, usize) + Send + Sync,
{
    let mut seen = HashSet::new();
    let todo: Vec<Job> = jobs.into_iter().filter(|j| seen.insert(j.path.clone()) && !present(j)).collect();
    let total = todo.len();
    progress(0, total);
    if total == 0 {
        return Ok(());
    }
    let done = AtomicUsize::new(0);
    let (done, progress) = (&done, &progress);
    // Each task owns its job: a borrowed one makes the future's lifetime too general for the compiler to call Send.
    let mut results = stream::iter(todo)
        .map(|job| async move {
            let r = fetch(&job).await;
            let n = done.fetch_add(1, Ordering::Relaxed) + 1;
            if n == total || n % 16 == 0 || total < 64 {
                progress(n, total);
            }
            r
        })
        .buffer_unordered(PARALLEL);
    // One broken file is reported after the rest are in, so the next try has less to do. No connection ends it at once.
    let mut failed = None;
    while let Some(r) = results.next().await {
        match r {
            Err(err) if is_no_way(&err) => return Err(err),
            Err(err) => failed = failed.or(Some(err)),
            Ok(()) => {}
        }
    }
    failed.map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    async fn once(job: &Job) -> Result<(), String> {
        let part = std::path::PathBuf::from(format!("{}.part", job.path.display()));
        let _gone = Part(part.clone());
        super::fetch_once(job, &part, &mut (sha1::Digest::new(), 0)).await
    }

    #[test]
    fn plain_http_becomes_https() {
        assert_eq!(secure("http://files.minecraftforge.net/maven/a.jar"), "https://files.minecraftforge.net/maven/a.jar");
        assert_eq!(secure("https://maven.fabricmc.net/a.jar"), "https://maven.fabricmc.net/a.jar");
        assert_eq!(secure("http://127.0.0.1.example.com/a.jar"), "https://127.0.0.1.example.com/a.jar");
    }

    #[test]
    fn reads_published_checksums() {
        let sum = "7eaa23079ac1569963e488054db124c7eb984f05";
        assert_eq!(sha1_word(&format!("{sum}\n")).as_deref(), Some(sum));
        assert_eq!(sha1_word(&format!("{}  fabric-loader.jar", sum.to_uppercase())).as_deref(), Some(sum));
        assert_eq!(sha1_word("<html>not found</html>"), None);
        assert_eq!(sha1_word(""), None);
    }

    /// A little web server on this PC: every path it knows, until the test ends.
    fn serve(files: Vec<(&'static str, Vec<u8>)>) -> String {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = server.local_addr().unwrap();
        std::thread::spawn(move || {
            for conn in server.incoming() {
                let Ok(mut conn) = conn else { continue };
                let mut head = Vec::new();
                let mut byte = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") && conn.read(&mut byte).unwrap_or(0) == 1 {
                    head.push(byte[0]);
                }
                let head = String::from_utf8_lossy(&head).into_owned();
                let path = head.split(' ').nth(1).unwrap_or_default();
                let (status, body) = match files.iter().find(|(p, _)| *p == path) {
                    Some((_, body)) => ("200 OK", body.clone()),
                    None => ("404 Not Found", Vec::new()),
                };
                let _ = write!(conn, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = conn.write_all(&body);
            }
        });
        format!("http://{address}")
    }

    #[test]
    fn checks_files_against_what_the_server_publishes() {
        let good = b"a library".to_vec();
        let base = serve(vec![
            ("/good.jar", good.clone()),
            ("/good.jar.sha1", sha1_hex(&good).into_bytes()),
            ("/swapped.jar", b"something else".to_vec()),
            ("/swapped.jar.sha1", sha1_hex(&good).into_bytes()),
            ("/plain.jar", good.clone()),
            ("/big.bin", vec![0; 4096]),
        ]);
        let dir = std::env::temp_dir().join(format!("ah-net-test-{}", std::process::id()));
        let job = |name: &str, size| Job { url: format!("{base}/{name}"), path: dir.join(name), sha1: None, size };
        tauri::async_runtime::block_on(async {
            once(&job("good.jar", None)).await.unwrap();
            assert_eq!(std::fs::read(dir.join("good.jar")).unwrap(), good);
            assert_eq!(once(&job("swapped.jar", None)).await.unwrap_err(), "checksum mismatch");
            assert!(!dir.join("swapped.jar").exists());
            // Nothing published for it: kept, as before.
            once(&job("plain.jar", None)).await.unwrap();
            // Stops as soon as it's over the size its list gave.
            assert_eq!(once(&job("big.bin", Some(1000))).await.unwrap_err(), "bigger than it should be");
            assert!(!dir.join("big.bin").exists() && !dir.join("big.bin.part").exists());
            let answer = client().get(format!("{base}/big.bin")).send().await.unwrap();
            assert!(bytes_of(answer, 1000).await.is_err());
        });
        let _ = std::fs::remove_dir_all(&dir);
    }
}
