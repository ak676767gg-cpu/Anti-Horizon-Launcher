fn main() {
    // The launcher-update key's public half, so client updates (src/clientupdate.rs) are checked with the same key.
    println!("cargo:rerun-if-changed=tauri.conf.json");
    let conf = std::fs::read_to_string("tauri.conf.json").expect("tauri.conf.json");
    let key = conf.split("\"pubkey\"").nth(1).and_then(|s| s.split('"').nth(1)).expect("plugins.updater.pubkey in tauri.conf.json");
    println!("cargo:rustc-env=AH_UPDATE_PUBKEY={key}");
    tauri_build::build()
}
