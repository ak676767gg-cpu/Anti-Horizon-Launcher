// Now Playing for the Anti-Horizon client: what Windows' media controls say is playing (Spotify, a browser tab, any
// player that shows up on the volume flyout), written to ~/.anti-horizon/now-playing.json once a second for the game
// to show, and its back / play-pause / next buttons carried out from media-command.json. Only while the game asks
// (it touches now-playing-want every few seconds while the Music page or the HUD piece is showing): otherwise this
// thread just looks at one file's date every couple of seconds. No accounts and nothing sent anywhere.

pub fn start() {
    #[cfg(windows)]
    {
        let _ = std::thread::Builder::new().name("now playing".into()).spawn(windows_media::run);
    }
}

#[cfg(windows)]
mod windows_media {
    use serde_json::{json, Value};
    use sha1::{Digest, Sha1};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSession as Session, GlobalSystemMediaTransportControlsSessionManager as Manager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
    };
    use windows::Storage::Streams::DataReader;

    fn now_ms() -> u64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
    }

    fn age_ms(p: &Path) -> Option<u64> {
        let m = std::fs::metadata(p).and_then(|m| m.modified()).ok()?;
        Some(SystemTime::now().duration_since(m).map(|d| d.as_millis() as u64).unwrap_or(0))
    }

    /// Written whole or not at all, so the game never reads half a file.
    fn write(path: &Path, bytes: &[u8]) {
        let tmp = path.with_extension("tmp");
        if std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(&tmp, path);
        }
    }

    fn command(path: &Path) -> Option<(u64, String)> {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
        Some((v.get("id")?.as_u64()?, v.get("cmd")?.as_str()?.to_string()))
    }

    /// "Spotify.exe", "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify", "MSEdge", a Firefox hash: a name people know.
    fn app_name(id: &str) -> String {
        // A Store app is "Publisher.Name_hash!App": what's after the "!" often says nothing, so then the name before it.
        let id = match id.rsplit_once('!') {
            Some((family, app)) if app.eq_ignore_ascii_case("app") => family.split('_').next().and_then(|n| n.split('.').nth(1)).unwrap_or(""),
            Some((_, app)) => app,
            None => id,
        };
        let base = id.trim_end_matches(".exe").trim_end_matches(".EXE");
        match base.to_lowercase().as_str() {
            "spotify" => "Spotify".into(),
            "chrome" => "Chrome".into(),
            "msedge" | "microsoftedge" => "Edge".into(),
            "applemusicwin" | "applemusic" => "Apple Music".into(),
            "308046b0af4a39cb" | "firefox" => "Firefox".into(),
            "opera" => "Opera".into(),
            "brave" => "Brave".into(),
            "vlc" => "VLC".into(),
            "microsoft.zunemusic_8wekyb3d8bbwe" | "microsoft.zunemusic" | "zunemusic" => "Media Player".into(),
            _ if base.len() > 24 || base.is_empty() => String::new(),
            _ => base.to_string(),
        }
    }

    #[test]
    fn names_people_know() {
        assert_eq!(app_name("Spotify.exe"), "Spotify");
        assert_eq!(app_name("SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"), "Spotify");
        assert_eq!(app_name("AppleInc.AppleMusicWin_nzyj5cx40ttqa!App"), "Apple Music");
        assert_eq!(app_name("Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic"), "Media Player");
        assert_eq!(app_name("MSEdge"), "Edge");
        assert_eq!(app_name("5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App"), "WhatsAppDesktop");
    }

    /// The cover, saved beside the file as now-playing-<hash>.png or .jpg (older ones removed). None if there isn't one.
    fn save_art(dir: &Path, session: &Session) -> Option<String> {
        let props = session.TryGetMediaPropertiesAsync().ok()?.join().ok()?;
        let thumb = props.Thumbnail().ok()?;
        let stream = thumb.OpenReadAsync().ok()?.join().ok()?;
        let size = stream.Size().ok()?.min(4 << 20) as u32;
        if size == 0 {
            return None;
        }
        let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0).ok()?).ok()?;
        let got = reader.LoadAsync(size).ok()?.join().ok()?;
        let mut buf = vec![0u8; got as usize];
        reader.ReadBytes(&mut buf).ok()?;
        let ext = if buf.starts_with(b"\x89PNG") {
            "png"
        } else if buf.starts_with(&[0xFF, 0xD8]) {
            "jpg"
        } else {
            return None;
        };
        let hash: String = Sha1::digest(&buf).iter().take(6).map(|b| format!("{b:02x}")).collect();
        let name = format!("now-playing-{hash}.{ext}");
        for old in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let n = old.file_name().to_string_lossy().into_owned();
            if n.starts_with("now-playing-") && (n.ends_with(".png") || n.ends_with(".jpg")) && n != name {
                let _ = std::fs::remove_file(old.path());
            }
        }
        let path = dir.join(&name);
        if !path.exists() {
            write(&path, &buf);
        }
        Some(name)
    }

    /// The song on now, its cover, the cover before it, and how often to look for a new one still.
    #[derive(Default)]
    struct Art {
        song: String,
        name: Option<String>,
        before: Option<String>,
        looks: u8,
    }

    fn describe(dir: &Path, session: &Session, art: &mut Art) -> Option<Value> {
        let props = session.TryGetMediaPropertiesAsync().ok()?.join().ok()?;
        let title = props.Title().map(|s| s.to_string_lossy()).unwrap_or_default();
        let artist = props.Artist().map(|s| s.to_string_lossy()).unwrap_or_default();
        let album = props.AlbumTitle().map(|s| s.to_string_lossy()).unwrap_or_default();
        let playing = session.GetPlaybackInfo().and_then(|i| i.PlaybackStatus()).map(|s| s == Status::Playing).unwrap_or(false);
        let now = now_ms();
        let (mut position, mut duration) = (0u64, 0u64);
        if let Ok(tl) = session.GetTimelineProperties() {
            position = tl.Position().map(|t| (t.Duration.max(0) / 10_000) as u64).unwrap_or(0);
            duration = tl.EndTime().map(|t| (t.Duration.max(0) / 10_000) as u64).unwrap_or(0);
            // Players report where they were at their last update; while playing, the song has moved on since.
            if playing {
                if let Ok(at) = tl.LastUpdatedTime() {
                    let at_ms = (at.UniversalTime - 116_444_736_000_000_000) / 10_000;
                    if at_ms > 0 && (at_ms as u64) <= now && now - (at_ms as u64) < 6 * 3600 * 1000 {
                        // Faster or slower than usual (a podcast at 1.5 times, say).
                        let rate = session.GetPlaybackInfo().and_then(|i| i.PlaybackRate()).and_then(|r| r.Value()).ok().filter(|r| *r > 0.0 && *r <= 16.0).unwrap_or(1.0);
                        position += ((now - at_ms as u64) as f64 * rate) as u64;
                    }
                }
            }
            if duration > 0 {
                position = position.min(duration);
            }
        }
        let key = format!("{title}\u{1}{artist}\u{1}{album}");
        if key != art.song {
            *art = Art { song: key, before: art.name.take().or(art.before.take()), name: None, looks: 8 };
        }
        // Players often name the new song first and its cover a moment later, so it's looked for a few times. Until
        // then the last song's cover isn't shown for this one, unless that's still what it is at the end (one album).
        if art.looks > 0 {
            art.looks -= 1;
            let got = save_art(dir, session);
            if got.is_some() && got != art.before {
                art.looks = 0;
                art.name = got;
            } else if art.looks == 0 {
                art.name = got;
            }
        }
        let app = session.SourceAppUserModelId().map(|s| app_name(&s.to_string_lossy())).unwrap_or_default();
        Some(json!({
            "title": title, "artist": artist, "album": album, "app": app, "playing": playing,
            "position": position, "duration": duration, "at": now, "art": art.name,
        }))
    }

    pub fn run() {
        let dir: PathBuf = crate::platform::home().join(".anti-horizon");
        let want = dir.join("now-playing-want");
        let out = dir.join("now-playing.json");
        let cmd = dir.join("media-command.json");
        // A button pressed before the launcher opened isn't pressed again now.
        let mut done = command(&cmd).map(|c| c.0);
        let mut manager: Option<Manager> = None;
        let mut art = Art::default();
        loop {
            let wanted = age_ms(&want).map(|a| a < 8000).unwrap_or(false);
            if !wanted {
                std::thread::sleep(Duration::from_secs(2));
                continue;
            }
            if manager.is_none() {
                manager = Manager::RequestAsync().ok().and_then(|op| op.join().ok());
            }
            let session = manager.as_ref().and_then(|m| m.GetCurrentSession().ok());
            if let Some((id, what)) = command(&cmd) {
                if done != Some(id) {
                    done = Some(id);
                    if let Some(s) = &session {
                        let _ = match what.as_str() {
                            "toggle" => s.TryTogglePlayPauseAsync().and_then(|o| o.join()),
                            "next" => s.TrySkipNextAsync().and_then(|o| o.join()),
                            "previous" => s.TrySkipPreviousAsync().and_then(|o| o.join()),
                            _ => Ok(false),
                        };
                        // Give the player a moment to change song before reporting.
                        std::thread::sleep(Duration::from_millis(250));
                    }
                }
            }
            let report = session.as_ref().and_then(|s| describe(&dir, s, &mut art)).unwrap_or_else(|| json!({ "at": now_ms() }));
            let _ = std::fs::create_dir_all(&dir);
            write(&out, report.to_string().as_bytes());
            std::thread::sleep(Duration::from_millis(1000));
        }
    }
}
