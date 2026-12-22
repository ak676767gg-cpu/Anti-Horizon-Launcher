// Anti-Horizon Launcher: a fast Minecraft: Java Edition launcher.
// The Rust side does everything heavy (version lists, parallel verified downloads, Java, launching, Microsoft
// sign-in, Modrinth and CurseForge); the window is a small web page in the Anti-Horizon gold-and-space look.
// A window app in every build: no console window opens beside it, not even when running the development copy.
#![windows_subsystem = "windows"]

mod auth;
mod backups;
mod clientupdate;
mod clips;
mod console;
mod content;
mod cosmetics;
mod crash;
mod deps;
mod discord;
mod friends;
mod gpu;
mod imports;
mod installed;
mod keep;
mod looks;
mod mc;
mod media;
mod mods;
mod moving;
mod net;
mod party;
mod pictures;
mod platform;
mod play;
mod preflight;
mod presets;
mod sets;
mod share;
mod shots;
mod skins;
mod stardust;
mod storage;
mod store;
mod tray;
mod tweaks;
mod update;
mod voice;

fn main() {
    // What's playing on Windows, for the client's Now Playing (only works while the game asks for it).
    media::start();
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            use tauri::Manager;
            voice::watch(app.handle().clone());
            if let Some(window) = app.get_webview_window("main") {
                platform::taskbar_icon(&window);
            }
            Ok(())
        })
        // Screenshots for the Screenshots page, served from instances' screenshots folders only.
        .register_uri_scheme_protocol("ahshot", |_ctx, request| shots::serve(&request))
        .invoke_handler(tauri::generate_handler![
            store::get_settings,
            store::save_settings,
            store::open_data_folder,
            store::open_url,
            store::system_memory_mb,
            mc::get_versions,
            mc::get_loader_versions,
            mc::list_instances,
            mc::create_instance,
            keep::welcome_state,
            keep::welcome_done,
            keep::keep_save,
            keep::keep_restore,
            keep::keep_forget,
            keep::keep_open,
            mc::delete_instance,
            mc::install_instance,
            mc::launch_instance,
            mc::stop_instance,
            play::recents,
            play::ping_server,
            crash::crash_report,
            looks::presets_list,
            looks::preset_save,
            looks::preset_delete,
            friends::friends_get,
            friends::friend_add,
            friends::friend_remove,
            friends::chat_get,
            friends::chat_history,
            friends::chat_send,
            friends::chat_seen,
            friends::chat_off,
            friends::chat_block,
            friends::chat_report,
            mc::open_instance_folder,
            console::get_game_log,
            console::console_window,
            clips::clip,
            cosmetics::cosmetics_get,
            cosmetics::cosmetics_set,
            update::update_check,
            update::update_install,
            mods::search_mods,
            mods::project_details,
            mods::features,
            mods::install_mod,
            mods::install_modpack,
            mods::list_mods,
            mods::remove_mod,
            mods::toggle_mod,
            content::list_datapacks,
            deps::fix_dependencies,
            content::toggle_datapack,
            content::remove_datapack,
            content::list_dir,
            content::open_dir,
            content::list_worlds,
            content::open_world,
            content::delete_world,
            content::export_mrpack,
            content::import_mrpack,
            skins::get_profile,
            skins::upload_skin,
            skins::reset_skin,
            skins::set_cape,
            skins::default_skins,
            skins::skin_packs,
            skins::add_to_library,
            skins::import_skin_pack,
            skins::delete_library_skin,
            skins::delete_skin_pack,
            installed::check_updates,
            installed::update_mods,
            auth::login_start,
            auth::login_poll,
            auth::login_cancel,
            auth::list_accounts,
            auth::select_account,
            auth::remove_account,
            backups::list_backups,
            backups::backup_world,
            backups::delete_backup,
            backups::restore_backup,
            sets::list_sets,
            sets::save_set,
            sets::delete_set,
            sets::apply_set,
            share::share_create,
            share::share_lookup,
            share::share_import,
            mods::pack_status,
            mods::pack_update,
            mc::memory_advice,
            mc::set_instance_memory,
            mc::rename_instance,
            pictures::set_instance_picture,
            storage::storage_usage,
            storage::storage_clean,
            shots::list_screenshots,
            shots::open_screenshot,
            shots::reveal_screenshot,
            shots::delete_screenshot,
            shots::open_replays,
            mods::mod_versions,
            preflight::preflight,
            imports::import_scan,
            imports::import_inspect,
            imports::import_instance,
            moving::move_check,
            moving::move_instance,
            moving::waiting_check,
            moving::waiting_list,
            moving::waiting_forget,
            gpu::gpus,
            party::party_get,
            party::party_set,
            party::party_invite,
            party::party_remove,
            party::party_answer,
            party::party_leave,
            voice::voice_get,
            voice::voice_do,
            party::party_ready,
            party::party_start,
            stardust::stardust_get,
            stardust::stardust_claim,
            stardust::store_open,
        ])
        // Console windows belong to the launcher: when its window goes, they go too, so the launcher quits as before.
        .on_window_event(|window, event| {
            use tauri::Manager;
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                for (label, other) in window.app_handle().webview_windows() {
                    if label.starts_with("console-") {
                        let _ = other.destroy();
                    }
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("the launcher could not start");
}
