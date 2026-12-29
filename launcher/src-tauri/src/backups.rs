// World backups: each world zipped into the instance's backups folder (beside the game folder, so the game never sees
// them). Made by hand from the Worlds tab, and on their own before mods are installed or updated and before a modpack
// update, for worlds played since their last backup (the newest five of those are kept per world). Restoring first
// backs up the world as it is now, so a restore can always be undone.
use crate::mc::{game_dir, instance_dir, now};
use crate::mods::safe_file;
use crate::store::e;
use serde::Serialize;
use std::io::Write;
use std::path::{Path, PathBuf};

const KEEP_AUTO: usize = 5;
/// Copies from before a restore: as many as this are kept per world.
const KEEP_RESTORE: usize = 3;
/// Worlds bigger than this aren't backed up on their own (it would hold up the install); by hand they still are.
const AUTO_LIMIT: u64 = 3 << 30;

#[derive(Serialize)]
pub struct Backup {
    file: String,
    created: u64,
    size: u64,
    /// "auto" (before an update), "manual", or "restore" (the world as it was before a restore).
    kind: String,
    /// Files of the world that couldn't be read, so they aren't in it.
    skipped: usize,
}

/// Every world here that has backups, by folder name: a deleted world's are still there.
pub(crate) fn worlds(instance: &str) -> Vec<String> {
    let Ok(dir) = instance_dir(instance) else { return Vec::new() };
    std::fs::read_dir(dir.join("backups")).into_iter().flatten().flatten().map(|d| d.file_name().to_string_lossy().into_owned())
        .filter(|w| list(instance, w).is_ok_and(|l| !l.is_empty())).collect()
}

fn folder(instance: &str, world: &str) -> Result<PathBuf, String> {
    Ok(instance_dir(instance)?.join("backups").join(safe_file(world)?))
}

fn world_dir(instance: &str, world: &str) -> Result<PathBuf, String> {
    Ok(game_dir(instance)?.join("saves").join(safe_file(world)?))
}

/// The backups of one world, newest first. Names are "<unix seconds>-<kind>.zip".
fn list(instance: &str, world: &str) -> Result<Vec<Backup>, String> {
    let mut out: Vec<Backup> = std::fs::read_dir(folder(instance, world)?)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|f| {
            let name = f.file_name().to_string_lossy().into_owned();
            let stem = name.strip_suffix(".zip")?;
            let (secs, kind) = stem.split_once('-')?;
            Some(Backup {
                created: secs.parse().ok()?,
                kind: kind.to_string(),
                size: f.metadata().map(|m| m.len()).unwrap_or(0),
                file: name,
                skipped: 0,
            })
        })
        .collect();
    out.sort_by_key(|b| std::cmp::Reverse(b.created));
    Ok(out)
}

fn size_of(dir: &Path) -> u64 {
    let mut n = 0;
    for x in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = x.path();
        if p.is_dir() {
            n += size_of(&p);
        } else {
            n += x.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }
    n
}

/// The newest change anywhere in the world (level.dat changes on every save).
fn changed(dir: &Path) -> u64 {
    std::fs::metadata(dir.join("level.dat"))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn add_dir(zip: &mut zip::ZipWriter<std::fs::File>, opts: zip::write::SimpleFileOptions, root: &Path, dir: &Path, skipped: &mut usize) -> Result<(), String> {
    for x in std::fs::read_dir(dir).map_err(e)?.flatten() {
        let p = x.path();
        let rel = p.strip_prefix(root).map_err(e)?.to_string_lossy().replace('\\', "/");
        if p.is_dir() {
            zip.add_directory(format!("{rel}/"), opts).map_err(e)?;
            add_dir(zip, opts, root, &p, skipped)?;
        } else if rel != "session.lock" {
            // A file the game holds open can't always be read: skip it rather than fail the whole backup.
            let Ok(mut f) = std::fs::File::open(&p) else {
                *skipped += 1;
                continue;
            };
            zip.start_file(rel, opts).map_err(e)?;
            std::io::copy(&mut f, zip).map_err(e)?;
        }
    }
    Ok(())
}

/// Zips a world into a new backup of the given kind; written beside it first, so a half-made one never shows up.
fn make(instance: &str, world: &str, kind: &str) -> Result<Backup, String> {
    let src = world_dir(instance, world)?;
    if !src.join("level.dat").exists() {
        return Err("That world isn't there any more.".into());
    }
    let dir = folder(instance, world)?;
    std::fs::create_dir_all(&dir).map_err(e)?;
    let mut created = now();
    while dir.join(format!("{created}-{kind}.zip")).exists() {
        created += 1;
    }
    let name = format!("{created}-{kind}.zip");
    let tmp = dir.join(format!("{name}.part"));
    let file = std::fs::File::create(&tmp).map_err(e)?;
    let mut zip = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated).compression_level(Some(3));
    let mut skipped = 0;
    let made = add_dir(&mut zip, opts, &src, &src, &mut skipped).and_then(|_| zip.finish().map(|mut f| f.flush()).map_err(e).map(|_| ()));
    if let Err(err) = made {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Couldn't back up {world}: {err}"));
    }
    std::fs::rename(&tmp, dir.join(&name)).map_err(e)?;
    let size = std::fs::metadata(dir.join(&name)).map(|m| m.len()).unwrap_or(0);
    Ok(Backup { file: name, created, size, kind: kind.to_string(), skipped })
}

/// Before mods or a modpack change: every world played since its last backup gets one. Quietly skips what it can't
/// do (a running game, a huge world); returns how many it made.
pub(crate) fn auto(instance: &str) -> usize {
    if crate::mc::is_running(instance) {
        return 0;
    }
    let Ok(saves) = game_dir(instance).map(|g| g.join("saves")) else { return 0 };
    let mut made = 0;
    for w in std::fs::read_dir(&saves).into_iter().flatten().flatten() {
        let p = w.path();
        if !p.join("level.dat").exists() {
            continue;
        }
        let world = w.file_name().to_string_lossy().into_owned();
        let newest = list(instance, &world).ok().and_then(|l| l.first().map(|b| b.created)).unwrap_or(0);
        if changed(&p) <= newest || size_of(&p) > AUTO_LIMIT {
            continue;
        }
        if make(instance, &world, "auto").is_ok() {
            made += 1;
        }
        // Only the newest few automatic ones are kept; ones made by hand stay until deleted.
        if let Ok(all) = list(instance, &world) {
            if let Ok(dir) = folder(instance, &world) {
                for old in all.iter().filter(|b| b.kind == "auto").skip(KEEP_AUTO) {
                    let _ = std::fs::remove_file(dir.join(&old.file));
                }
            }
        }
    }
    made
}

#[tauri::command(async)]
pub fn list_backups(instance: String, world: String) -> Result<Vec<Backup>, String> {
    list(&instance, &world)
}

#[tauri::command(async)]
pub fn backup_world(instance: String, world: String) -> Result<Backup, String> {
    // The game writes to its world all the time: a copy made meanwhile can be half old and half new.
    if crate::mc::is_running(&instance) {
        return Err("Close Minecraft before backing up a world, so the copy is whole.".into());
    }
    make(&instance, &world, "manual")
}

#[tauri::command(async)]
pub fn delete_backup(instance: String, world: String, file: String) -> Result<(), String> {
    let path = folder(&instance, &world)?.join(safe_file(&file)?);
    if !path.exists() {
        return Err("That backup isn't there any more.".into());
    }
    crate::mc::to_recycle_bin(&path)
}

/// Puts a world back as it was in a backup. The world as it is now is backed up first (kind "restore").
#[tauri::command(async)]
pub fn restore_backup(instance: String, world: String, file: String) -> Result<(), String> {
    if crate::mc::is_running(&instance) {
        return Err("Close Minecraft before restoring a world.".into());
    }
    let zip_path = folder(&instance, &world)?.join(safe_file(&file)?);
    let mut zip = zip::ZipArchive::new(std::fs::File::open(&zip_path).map_err(|_| "That backup isn't there any more.".to_string())?).map_err(e)?;
    let dest = world_dir(&instance, &world)?;
    if dest.join("level.dat").exists() {
        make(&instance, &world, "restore")?;
        for old in list(&instance, &world)?.iter().filter(|b| b.kind == "restore" && b.file != file).skip(KEEP_RESTORE) {
            let _ = std::fs::remove_file(folder(&instance, &world)?.join(&old.file));
        }
    }
    // Unpacked outside the saves folder first (in there it would show up as a world); only once that worked does it
    // take the world's place, and the old world is moved aside until it has.
    let work = game_dir(&instance)?.join(".anti-horizon-restore");
    let _ = std::fs::remove_dir_all(&work);
    let done = unpack(&mut zip, &work.join("new")).and_then(|()| swap(&work.join("new"), &dest, &work.join("old")));
    let _ = std::fs::remove_dir_all(&work);
    done
}

/// Puts `new` where `dest` is. If anything in the world is in use, the move fails as a whole and the world stays as it is.
fn swap(new: &Path, dest: &Path, aside: &Path) -> Result<(), String> {
    if dest.exists() {
        std::fs::rename(dest, aside).map_err(|err| format!("Couldn't replace the world, so it was left as it is. Is it open somewhere? ({err})"))?;
    }
    if let Err(err) = std::fs::create_dir_all(dest.parent().unwrap_or(dest)).and_then(|()| std::fs::rename(new, dest)) {
        if aside.exists() {
            std::fs::rename(aside, dest).map_err(e)?;
        }
        return Err(format!("Couldn't put the backup in place, so the world was left as it is ({err})."));
    }
    Ok(())
}

fn unpack(zip: &mut zip::ZipArchive<std::fs::File>, tmp: &Path) -> Result<(), String> {
    std::fs::create_dir_all(tmp).map_err(e)?;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(e)?;
        let Some(rel) = entry.enclosed_name() else { continue };
        let out = tmp.join(rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out).map_err(e)?;
            continue;
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(e)?;
        }
        let mut f = std::fs::File::create(&out).map_err(e)?;
        std::io::copy(&mut entry, &mut f).map_err(e)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::swap;

    #[test]
    fn a_world_in_use_stays_whole() {
        let dir = std::env::temp_dir().join(format!("ah-swap-{}", std::process::id()));
        let (new, dest, old) = (dir.join("work/new"), dir.join("saves/World"), dir.join("work/old"));
        std::fs::create_dir_all(&new).unwrap();
        std::fs::create_dir_all(&dest).unwrap();
        std::fs::write(new.join("level.dat"), "backup").unwrap();
        std::fs::write(dest.join("level.dat"), "now").unwrap();
        std::fs::write(dest.join("extra.dat"), "now").unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let held = std::fs::File::options().read(true).share_mode(0).open(dest.join("extra.dat")).unwrap();
            assert!(swap(&new, &dest, &old).is_err());
            drop(held);
            assert_eq!(std::fs::read_to_string(dest.join("level.dat")).unwrap(), "now");
        }
        swap(&new, &dest, &old).unwrap();
        assert_eq!(std::fs::read_to_string(dest.join("level.dat")).unwrap(), "backup");
        assert!(!dest.join("extra.dat").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
