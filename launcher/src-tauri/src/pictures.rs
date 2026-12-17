// A version's own picture: the one its player picked, shown on its card and behind the Play page. The window shrinks it
// and saves it as a JPEG first (which also drops whatever a camera wrote into the file); this keeps the bytes next to the
// version and hands them back through the "ahshot" address.
use crate::mc::{instance_dir, load_instance, now, save_instance};
use std::path::PathBuf;

const LIMIT: usize = 8 * 1024 * 1024;

pub(crate) fn file(instance: &str) -> Result<PathBuf, String> {
    Ok(instance_dir(instance)?.join("picture.jpg"))
}

fn jpeg(data: &str) -> Option<Vec<u8>> {
    crate::cosmetics::unbase64(data).filter(|b| b.starts_with(&[0xFF, 0xD8, 0xFF]) && b.len() <= LIMIT)
}

/// Keeps `data` (a JPEG in base64) as this version's picture; an empty one goes back to Minecraft's own.
#[tauri::command(async)]
pub fn set_instance_picture(instance: String, data: String) -> Result<(), String> {
    let mut inst = load_instance(&instance)?;
    let at = file(&instance)?;
    if data.is_empty() {
        inst.picture = 0;
        save_instance(&inst)?;
        let _ = std::fs::remove_file(at);
        return Ok(());
    }
    let bytes = jpeg(&data).ok_or("That picture couldn't be read. Try a PNG or a JPG.")?;
    std::fs::write(&at, bytes).map_err(crate::store::e)?;
    // Always a new number, so the window never shows the old picture from its cache.
    inst.picture = now().max(inst.picture + 1);
    save_instance(&inst)
}

/// When a version is moved to a newer Minecraft, its picture goes with it.
pub(crate) fn carry(from: &str, to: &mut crate::mc::Instance) {
    if let (Ok(a), Ok(b)) = (file(from), file(&to.id)) {
        if a.is_file() && std::fs::copy(a, b).is_ok() {
            to.picture = now();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::jpeg;

    #[test]
    fn only_jpegs() {
        assert!(jpeg("/9j/4AAQ").is_some());
        assert!(jpeg("iVBORw0KGgo=").is_none()); // a PNG
        assert!(jpeg("").is_none());
        assert!(jpeg("not base64!").is_none());
    }
}
