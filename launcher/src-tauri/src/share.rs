// Share an instance with a code: the instance's game version, loader and the mods, resource packs and shaders Modrinth
// knows (by their Modrinth download links) go to the Anti Horizon service, which hands back a short code that works
// for 7 days. A friend types the code on the Play page and gets the same instance, downloaded from Modrinth. Files
// Modrinth doesn't know (and worlds, settings) aren't shared this way: the .mrpack export still carries those.
use crate::mc::{game_dir, load_instance};
use crate::net::client;
use crate::store::e;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::io::Write;
use tauri::AppHandle;

fn clean_code(code: &str) -> Result<String, String> {
    let c: String = code.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_uppercase();
    if c.len() != 6 {
        return Err("A share code has 6 letters and numbers.".into());
    }
    Ok(c)
}

/// The Modrinth-format list of what the instance has: (manifest, names of files left out).
async fn manifest(instance: &str) -> Result<(Value, Vec<String>), String> {
    let inst = load_instance(instance)?;
    let game = game_dir(instance)?;
    let mut files: Vec<(String, u64, String)> = Vec::new();
    let mut left_out = Vec::new();
    for folder in ["mods", "resourcepacks", "shaderpacks"] {
        for x in std::fs::read_dir(game.join(folder)).into_iter().flatten().flatten() {
            let name = x.file_name().to_string_lossy().into_owned();
            if let Some(name) = name.strip_suffix(".disabled") {
                if !name.starts_with("anti-horizon-client") {
                    left_out.push(format!("{name} (switched off)"));
                }
                continue;
            }
            if x.path().is_dir() {
                if folder != "mods" {
                    left_out.push(name); // a pack that is a folder can't be on Modrinth
                }
                continue;
            }
            if let Ok(bytes) = std::fs::read(x.path()) {
                let sha: String = Sha1::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
                files.push((format!("{folder}/{name}"), bytes.len() as u64, sha));
            }
        }
    }
    let hashes: Vec<&str> = files.iter().map(|f| f.2.as_str()).collect();
    let known: Value = if hashes.is_empty() {
        json!({})
    } else {
        crate::installed::mr_post("https://api.modrinth.com/v2/version_files", &json!({ "hashes": hashes, "algorithm": "sha1" })).await?
    };
    let mut listed = Vec::new();
    for (path, size, sha) in &files {
        let hit = known.get(sha).and_then(|v| v.get("files")).and_then(Value::as_array).and_then(|fs| {
            fs.iter().find(|f| f.pointer("/hashes/sha1").and_then(Value::as_str) == Some(sha.as_str()))
        });
        match hit {
            Some(f) => listed.push(json!({
                "path": path,
                "hashes": { "sha1": sha, "sha512": f.pointer("/hashes/sha512").cloned().unwrap_or(Value::Null) },
                "downloads": [f.get("url").cloned().unwrap_or(Value::Null)],
                "fileSize": size,
            })),
            None => {
                // The Anti-Horizon client comes with the launcher anyway.
                let name = path.rsplit('/').next().unwrap_or(path);
                if !name.starts_with("anti-horizon-client") {
                    left_out.push(name.to_string());
                }
            }
        }
    }
    let loader_key = match inst.loader.as_str() {
        "fabric" => "fabric-loader",
        "quilt" => "quilt-loader",
        "forge" => "forge",
        "neoforge" => "neoforge",
        _ => "",
    };
    let mut deps: HashMap<&str, String> = HashMap::from([("minecraft", inst.version.clone())]);
    if !loader_key.is_empty() {
        deps.insert(loader_key, crate::mods::pack_build(&inst.version, &inst.loader_version));
    }
    let name = if inst.name.trim().is_empty() { inst.id.clone() } else { inst.name.clone() };
    Ok((
        json!({
            "formatVersion": 1, "game": "minecraft", "versionId": "1.0.0", "name": name,
            "summary": "Shared from the Anti Horizon Launcher", "files": listed, "dependencies": deps,
        }),
        left_out,
    ))
}

/// Makes a share code for an instance (signed in as the selected account, so codes can't be made by bots).
#[tauri::command]
pub async fn share_create(instance: String) -> Result<Value, String> {
    let (m, left_out) = manifest(&instance).await?;
    let files = m.get("files").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0);
    let got = crate::cosmetics::call(reqwest::Method::POST, "/v1/share", Some(json!({ "manifest": m }))).await?;
    Ok(json!({ "code": got.get("code"), "expires": got.get("expires"), "files": files, "leftOut": left_out }))
}

async fn fetch(code: &str) -> Result<Value, String> {
    let code = clean_code(code)?;
    let res = client()
        .get(format!("{}/v1/share/{code}", crate::cosmetics::service()))
        .send()
        .await
        .map_err(|err| format!("Couldn't reach the Anti Horizon service ({err})"))?;
    match res.status().as_u16() {
        200 => res.json().await.map_err(e),
        404 => Err("Nothing has that code. Codes work for 7 days.".into()),
        code => Err(format!("The Anti Horizon service said no (HTTP {code}).")),
    }
}

/// What a code would add: its name, game version, loader, how many files, and who shared it.
#[tauri::command]
pub async fn share_lookup(code: String) -> Result<Value, String> {
    let v = fetch(&code).await?;
    let m = v.get("manifest").cloned().unwrap_or(Value::Null);
    let deps = m.get("dependencies").cloned().unwrap_or(Value::Null);
    let loader = ["fabric-loader", "quilt-loader", "neoforge", "forge"].iter().find(|k| deps.get(**k).is_some()).map(|k| k.trim_end_matches("-loader")).unwrap_or("vanilla");
    Ok(json!({
        "name": m.get("name"), "version": deps.get("minecraft"), "loader": loader,
        "files": m.get("files").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0),
        "from": v.get("from"),
    }))
}

/// Adds the instance behind a code: written as a small .mrpack and set up like one.
#[tauri::command]
pub async fn share_import(app: AppHandle, code: String) -> Result<crate::mods::PackResult, String> {
    let v = fetch(&code).await?;
    let m = v.get("manifest").cloned().ok_or_else(|| "That code has nothing in it.".to_string())?;
    let dir = crate::store::root().join("cache").join("modpacks");
    std::fs::create_dir_all(&dir).map_err(e)?;
    let path = dir.join(format!("share-{}.mrpack", crate::mc::now()));
    {
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).map_err(e)?);
        zip.start_file("modrinth.index.json", zip::write::SimpleFileOptions::default()).map_err(e)?;
        zip.write_all(serde_json::to_string(&m).map_err(e)?.as_bytes()).map_err(e)?;
        zip.finish().map_err(e)?;
    }
    let result = crate::mods::install_local_pack(&app, &path, String::new()).await;
    let _ = std::fs::remove_file(&path);
    result
}
