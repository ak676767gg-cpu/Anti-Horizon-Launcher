// A version's own picture: the one its player picked, shown on its card and behind the Play page. The window shrinks it
// and writes it anew first (which also drops whatever a camera wrote into the file); this keeps the bytes next to the
// version and hands them back through the "ahshot" address.
use crate::mc::{change_instance, instance_dir, now};
use std::path::PathBuf;

const LIMIT: usize = 8 * 1024 * 1024;

pub(crate) fn file(instance: &str) -> Result<PathBuf, String> {
    Ok(instance_dir(instance)?.join("picture.jpg"))
}

/// A JPEG, or for a picture with see-through parts a WebP (a PNG where the window can't write WebP).
fn picture(data: &str) -> Option<Vec<u8>> {
    let known = |b: &[u8]| b.starts_with(&[0xFF, 0xD8, 0xFF]) || b.starts_with(b"\x89PNG\r\n\x1a\n") || (b.starts_with(b"RIFF") && b.get(8..12) == Some(&b"WEBP"[..]));
    crate::cosmetics::unbase64(data).filter(|b| known(b) && b.len() <= LIMIT)
}

/// Keeps `data` (the picture in base64) as this version's picture; an empty one goes back to Minecraft's own.
#[tauri::command(async)]
pub fn set_instance_picture(instance: String, data: String) -> Result<(), String> {
    let at = file(&instance)?;
    if data.is_empty() {
        change_instance(&instance, |inst| inst.picture = 0)?;
        let _ = std::fs::remove_file(at);
        return Ok(());
    }
    let bytes = picture(&data).ok_or("That picture couldn't be read. Try a PNG or a JPG.")?;
    std::fs::write(&at, bytes).map_err(crate::store::e)?;
    // Always a new number, so the window never shows the old picture from its cache.
    change_instance(&instance, |inst| inst.picture = now().max(inst.picture + 1)).map(|_| ())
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
    use super::picture;

    #[test]
    fn only_pictures() {
        assert!(picture("/9j/4AAQ").is_some());
        assert!(picture("iVBORw0KGgo=").is_some()); // a PNG
        assert!(picture("UklGRgAAAABXRUJQ").is_some()); // a WebP
        assert!(picture("UklGRgAAAABXQVZF").is_none()); // a WAV
        assert!(picture("").is_none());
        assert!(picture("not base64!").is_none());
    }
}
