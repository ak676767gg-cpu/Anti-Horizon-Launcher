// Mods, resource packs and shader packs from Modrinth and CurseForge, installed straight into an instance along with
// the mods they require. Modrinth needs no key; CurseForge needs the player's own API key (Settings).
use crate::mc::{create_instance, game_dir, instance_dir, load_instance, progress, safe_rel, zip_entry, Instance};
use crate::net::{self, client, Job};
use crate::store::{e, read_json, root, text, write_json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tauri::AppHandle;

pub(crate) const MODRINTH: &str = "https://api.modrinth.com/v2";
const CURSEFORGE: &str = "https://api.curseforge.com/v1";

/// Fabric API's project ids on Modrinth (id and slug) and CurseForge.
pub(crate) const FABRIC_API: [&str; 3] = ["P7dR8mSH", "fabric-api", "306612"];

pub(crate) fn folder(kind: &str) -> Result<&'static str, String> {
    match kind {
        "mod" => Ok("mods"),
        "resourcepack" => Ok("resourcepacks"),
        "shader" => Ok("shaderpacks"),
        _ => Err("Unknown kind of content.".into()),
    }
}

fn cf_class(kind: &str) -> u32 {
    match kind {
        "resourcepack" => 12,
        "shader" => 6552,
        "modpack" => 4471,
        _ => 6,
    }
}

fn cf_loader(loader: &str) -> Option<u32> {
    match loader {
        "forge" => Some(1),
        "fabric" => Some(4),
        "quilt" => Some(5),
        "neoforge" => Some(6),
        _ => None,
    }
}

/// The CurseForge loaders whose mods run here, by number and by the name in a file's list.
fn cf_loaders(loader: &str, mc: &str) -> Vec<(u32, &'static str)> {
    mr_loaders(loader, mc).into_iter().filter_map(|l| Some((cf_loader(l)?, loader_label(l)))).collect()
}

/// Loaders whose mods run on this one: Quilt runs Fabric mods, NeoForge for 1.20.1 runs Forge mods.
pub(crate) fn mr_loaders(loader: &str, mc: &str) -> Vec<&'static str> {
    match loader {
        "fabric" => vec!["fabric"],
        "quilt" => vec!["quilt", "fabric"],
        "forge" => vec!["forge"],
        "neoforge" if mc == "1.20.1" => vec!["neoforge", "forge"],
        "neoforge" => vec!["neoforge"],
        _ => Vec::new(),
    }
}

fn valid_project(p: &str) -> Result<&str, String> {
    if !p.is_empty() && p.len() <= 64 && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        Ok(p)
    } else {
        Err("That project id isn't valid.".into())
    }
}

/// A file name straight from a mod site, refused if it could reach outside the instance's folder.
pub(crate) fn safe_file(name: &str) -> Result<String, String> {
    let ok = !name.is_empty() && name.len() <= 200 && !name.starts_with('.') && !name.contains(['/', '\\', ':', '"', '<', '>', '|', '?', '*']);
    if ok {
        Ok(name.to_string())
    } else {
        Err(format!("Refused the file name {name}."))
    }
}

/// The launcher's own CurseForge API key. It is built in when a release is made (release.ps1 reads it from outside
/// the repo), so it never sits in the code; a build made without it simply has no CurseForge.
const CURSEFORGE_KEY: Option<&str> = option_env!("AH_CURSEFORGE_KEY");

fn cf_key() -> Result<String, String> {
    match CURSEFORGE_KEY.map(str::trim).filter(|k| !k.is_empty()) {
        Some(k) => Ok(k.to_string()),
        None => Err("CurseForge isn't available in this version of the launcher yet.".into()),
    }
}

#[derive(Serialize)]
pub struct Features {
    curseforge: bool,
}

/// What this build of the launcher can do, for the window to show only what works.
#[tauri::command]
pub fn features() -> Features {
    Features { curseforge: cf_key().is_ok() }
}

async fn cf_get(url: &str, key: &str, params: &[(&str, String)]) -> Result<Value, String> {
    let resp = client()
        .get(url)
        .header("x-api-key", key)
        .header("Accept", "application/json")
        .query(params)
        .send()
        .await
        .map_err(|err| format!("Couldn't reach CurseForge ({err})"))?;
    match resp.status().as_u16() {
        200 => resp.json().await.map_err(e),
        401 | 403 => Err("CurseForge turned the launcher's key away. Try again later.".into()),
        404 => Err("CurseForge doesn't have that project.".into()),
        code => Err(format!("CurseForge answered {code}.")),
    }
}

pub(crate) async fn mr_get(url: &str, params: &[(&str, String)]) -> Result<Value, String> {
    let resp = client().get(url).query(params).send().await.map_err(|err| format!("Couldn't reach Modrinth ({err})"))?;
    match resp.status().as_u16() {
        200 => resp.json().await.map_err(e),
        404 => Err("Modrinth doesn't have that project.".into()),
        429 => Err("Modrinth asked us to slow down. Try again in a minute.".into()),
        code => Err(format!("Modrinth answered {code}.")),
    }
}

#[derive(Serialize)]
pub struct Hit {
    source: String,
    id: String,
    title: String,
    author: String,
    description: String,
    downloads: u64,
    icon: String,
    url: String,
    /// What it is about (Optimization, Utility...), without the loader names Modrinth mixes in.
    categories: Vec<String>,
    /// When it last changed, as an ISO date.
    updated: String,
    follows: u64,
    /// A screenshot from its gallery (the featured one when it has one), for packs and shaders.
    preview: String,
}

/// Modrinth mixes loaders and resolutions into a project's categories; only these are what it is about.
const CATEGORIES: [&str; 52] = [
    "adventure", "cursed", "decoration", "economy", "equipment", "food", "game-mechanics", "library", "magic", "management",
    "minigame", "mobs", "optimization", "social", "storage", "technology", "transportation", "utility", "worldgen",
    "audio", "blocks", "combat", "core-shaders", "entities", "environment", "fonts", "gui", "items", "locale", "models",
    "realistic", "simplistic", "themed", "tweaks", "vanilla-like", "atmosphere", "bloom", "cartoon", "colored-lighting",
    "fantasy", "foliage", "path-tracing", "pbr", "potato", "reflections", "screenshot", "semi-realistic", "shadows",
    "challenging", "kitchen-sink", "lightweight", "quests",
];

/// The ways a search can be ordered, by Modrinth's names.
fn valid_sort(sort: &str, query: &str) -> &'static str {
    match sort {
        "downloads" => "downloads",
        "follows" => "follows",
        "newest" => "newest",
        "updated" => "updated",
        "relevance" => "relevance",
        // No choice made: by relevance when searching for something, otherwise most downloaded first.
        _ if query.is_empty() => "downloads",
        _ => "relevance",
    }
}

#[derive(Serialize)]
pub struct Page {
    hits: Vec<Hit>,
    total: u64,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn search_mods(
    source: String,
    query: String,
    kind: String,
    mc_version: String,
    loader: String,
    offset: u32,
    sort: Option<String>,
    category: Option<String>,
) -> Result<Page, String> {
    if kind != "modpack" {
        folder(&kind)?;
    }
    let q: String = query.trim().chars().take(100).collect();
    let sort = valid_sort(sort.as_deref().unwrap_or(""), &q);
    // A category is a short Modrinth slug like "optimization" or "game-mechanics".
    let category = category.filter(|c| !c.is_empty() && c.len() <= 32 && c.chars().all(|ch| ch.is_ascii_lowercase() || ch == '-'));
    if source == "curseforge" {
        cf_search(&q, &kind, &mc_version, &loader, offset, sort).await
    } else {
        mr_search(&q, &kind, &mc_version, &loader, offset, sort, category.as_deref()).await
    }
}

async fn mr_search(q: &str, kind: &str, mc: &str, loader: &str, offset: u32, sort: &str, category: Option<&str>) -> Result<Page, String> {
    let mut facets = vec![vec![format!("project_type:{kind}")]];
    // A modpack brings its own Minecraft version, so packs for every version are shown.
    if !mc.is_empty() && kind != "modpack" {
        facets.push(vec![format!("versions:{mc}")]);
    }
    let loaders = mr_loaders(loader, mc);
    if kind == "mod" && !loaders.is_empty() {
        facets.push(loaders.iter().map(|l| format!("categories:{l}")).collect());
    }
    if let Some(c) = category {
        facets.push(vec![format!("categories:{c}")]);
    }
    let params = [
        ("query", q.to_string()),
        ("facets", serde_json::to_string(&facets).map_err(e)?),
        ("limit", "24".to_string()),
        ("offset", offset.to_string()),
        ("index", sort.to_string()),
    ];
    let v = mr_get(&format!("{MODRINTH}/search"), &params).await?;
    let hits = v
        .get("hits")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|h| Hit {
            source: "modrinth".into(),
            id: text(h, "project_id"),
            title: text(h, "title"),
            author: text(h, "author"),
            description: text(h, "description"),
            downloads: h.get("downloads").and_then(Value::as_u64).unwrap_or(0),
            icon: text(h, "icon_url"),
            preview: h
                .get("featured_gallery")
                .and_then(Value::as_str)
                .or_else(|| h.pointer("/gallery/0").and_then(Value::as_str))
                .unwrap_or_default()
                .to_string(),
            url: format!("https://modrinth.com/{}/{}", text(h, "project_type"), text(h, "slug")),
            categories: h
                .get("display_categories")
                .or(h.get("categories"))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|c| CATEGORIES.contains(c))
                .take(3)
                .map(String::from)
                .collect(),
            updated: text(h, "date_modified"),
            follows: h.get("follows").and_then(Value::as_u64).unwrap_or(0),
        })
        .collect();
    Ok(Page { hits, total: v.get("total_hits").and_then(Value::as_u64).unwrap_or(0) })
}

async fn cf_search(q: &str, kind: &str, mc: &str, loader: &str, offset: u32, sort: &str) -> Result<Page, String> {
    let key = cf_key()?;
    // CurseForge's sort fields: 2 popularity, 3 last updated, 6 total downloads, 11 release date, 12 rating.
    let field = match sort {
        "downloads" => "6",
        "updated" => "3",
        "newest" => "11",
        "follows" => "12",
        _ => "2",
    };
    let mut params: Vec<(&str, String)> = vec![
        ("gameId", "432".into()),
        ("classId", cf_class(kind).to_string()),
        ("searchFilter", q.into()),
        ("sortField", field.into()),
        ("sortOrder", "desc".into()),
        ("pageSize", "24".into()),
        // CurseForge stops paging at 10,000 results.
        ("index", offset.min(9_975).to_string()),
    ];
    if !mc.is_empty() && kind != "modpack" {
        params.push(("gameVersion", mc.into()));
    }
    if kind == "mod" {
        let all: Vec<String> = cf_loaders(loader, mc).iter().map(|l| l.0.to_string()).collect();
        match all.len() {
            0 => {}
            1 => params.push(("modLoaderType", all[0].clone())),
            _ => params.push(("modLoaderTypes", format!("[{}]", all.join(",")))),
        }
    }
    let v = cf_get(&format!("{CURSEFORGE}/mods/search"), &key, &params).await?;
    let hits = v
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|m| Hit {
            source: "curseforge".into(),
            id: m.get("id").map(|x| x.to_string()).unwrap_or_default(),
            title: text(m, "name"),
            author: m.pointer("/authors/0/name").and_then(Value::as_str).unwrap_or_default().to_string(),
            description: text(m, "summary"),
            downloads: m.get("downloadCount").and_then(Value::as_f64).unwrap_or(0.0) as u64,
            icon: m.pointer("/logo/thumbnailUrl").and_then(Value::as_str).unwrap_or_default().to_string(),
            preview: m
                .pointer("/screenshots/0/thumbnailUrl")
                .or_else(|| m.pointer("/screenshots/0/url"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            url: m.pointer("/links/websiteUrl").and_then(Value::as_str).unwrap_or_default().to_string(),
            categories: m
                .get("categories")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|c| c.get("name").and_then(Value::as_str))
                .take(3)
                .map(String::from)
                .collect(),
            updated: text(m, "dateModified"),
            follows: m.get("thumbsUpCount").and_then(Value::as_u64).unwrap_or(0),
        })
        .collect();
    let total = v.pointer("/pagination/totalCount").and_then(Value::as_u64).unwrap_or(0).min(10_000);
    Ok(Page { hits, total })
}

// ---------------------------------------------------------------- one project's page

#[derive(Serialize)]
pub struct Link {
    label: String,
    url: String,
}

#[derive(Serialize)]
pub struct Shot {
    url: String,
    /// The full-size image, for viewing one large.
    full: String,
    title: String,
}

#[derive(Serialize)]
pub struct Details {
    source: String,
    id: String,
    title: String,
    summary: String,
    /// The long description: Markdown (Modrinth, often with HTML in it) or HTML (CurseForge).
    body: String,
    markdown: bool,
    icon: String,
    authors: String,
    gallery: Vec<Shot>,
    categories: Vec<String>,
    downloads: u64,
    follows: u64,
    license: String,
    updated: String,
    links: Vec<Link>,
    url: String,
    /// Where it has to be installed: "required", "optional" or "unsupported", for the client and the server.
    client: String,
    server: String,
}

fn https(url: &str) -> Option<String> {
    url.starts_with("https://").then(|| url.to_string())
}

#[tauri::command]
pub async fn project_details(source: String, id: String) -> Result<Details, String> {
    let id = valid_project(&id)?.to_string();
    if source == "curseforge" {
        let key = cf_key()?;
        let (mod_url, desc_url) = (format!("{CURSEFORGE}/mods/{id}"), format!("{CURSEFORGE}/mods/{id}/description"));
        let (m, desc) = futures::try_join!(cf_get(&mod_url, &key, &[]), cf_get(&desc_url, &key, &[]))?;
        let m = m.get("data").cloned().unwrap_or(Value::Null);
        let link = |label: &str, ptr: &str| m.pointer(ptr).and_then(Value::as_str).and_then(https).map(|url| Link { label: label.into(), url });
        return Ok(Details {
            source,
            id,
            title: text(&m, "name"),
            summary: text(&m, "summary"),
            body: text(&desc, "data"),
            markdown: false,
            icon: m.pointer("/logo/thumbnailUrl").and_then(Value::as_str).unwrap_or_default().to_string(),
            authors: m.get("authors").and_then(Value::as_array).into_iter().flatten().filter_map(|a| a.get("name").and_then(Value::as_str)).take(3).collect::<Vec<_>>().join(", "),
            gallery: m
                .get("screenshots")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|x| {
                    let url = https(x.get("thumbnailUrl").and_then(Value::as_str).unwrap_or(x.get("url")?.as_str()?))?;
                    Some(Shot { full: https(x.get("url")?.as_str()?)?, url, title: text(x, "title") })
                })
                .take(12)
                .collect(),
            categories: m.get("categories").and_then(Value::as_array).into_iter().flatten().filter_map(|c| c.get("name").and_then(Value::as_str)).take(4).map(String::from).collect(),
            downloads: m.get("downloadCount").and_then(Value::as_f64).unwrap_or(0.0) as u64,
            follows: m.get("thumbsUpCount").and_then(Value::as_u64).unwrap_or(0),
            license: String::new(),
            updated: text(&m, "dateModified"),
            links: [link("Source code", "/links/sourceUrl"), link("Issues", "/links/issuesUrl"), link("Wiki", "/links/wikiUrl")].into_iter().flatten().collect(),
            url: m.pointer("/links/websiteUrl").and_then(Value::as_str).unwrap_or_default().to_string(),
            client: String::new(),
            server: String::new(),
        });
    }
    let (project_url, members_url) = (format!("{MODRINTH}/project/{id}"), format!("{MODRINTH}/project/{id}/members"));
    let (p, members) = futures::try_join!(mr_get(&project_url, &[]), async { Ok::<Value, String>(mr_get(&members_url, &[]).await.unwrap_or(Value::Null)) })?;
    let mut gallery: Vec<&Value> = p.get("gallery").and_then(Value::as_array).into_iter().flatten().collect();
    // Featured shots first, then in the author's order.
    gallery.sort_by_key(|g| (g.get("featured").and_then(Value::as_bool) != Some(true), g.get("ordering").and_then(Value::as_i64).unwrap_or(0)));
    let link = |label: &str, key: &str| https(&text(&p, key)).map(|url| Link { label: label.into(), url });
    let owners: Vec<String> = members
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m.pointer("/user/username").and_then(Value::as_str).map(String::from))
        .take(3)
        .collect();
    let license = p.pointer("/license/name").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| p.pointer("/license/id").and_then(Value::as_str).unwrap_or_default().to_string());
    Ok(Details {
        source,
        title: text(&p, "title"),
        summary: text(&p, "description"),
        body: text(&p, "body"),
        markdown: true,
        icon: text(&p, "icon_url"),
        authors: owners.join(", "),
        gallery: gallery
            .into_iter()
            .filter_map(|g| {
                let url = https(g.get("url")?.as_str()?)?;
                Some(Shot { full: g.get("raw_url").and_then(Value::as_str).and_then(https).unwrap_or_else(|| url.clone()), url, title: text(g, "title") })
            })
            .take(12)
            .collect(),
        categories: p.get("categories").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).filter(|c| CATEGORIES.contains(c)).map(String::from).collect(),
        downloads: p.get("downloads").and_then(Value::as_u64).unwrap_or(0),
        follows: p.get("followers").and_then(Value::as_u64).unwrap_or(0),
        // "LicenseRef-Polyform-Shield-1.0.0" reads better as "Polyform Shield 1.0.0".
        license: match license.strip_prefix("LicenseRef-") {
            Some("All-Rights-Reserved") => "All rights reserved".into(),
            Some(rest) => rest.replace('-', " "),
            None => license,
        },
        updated: text(&p, "updated"),
        links: [link("Source code", "source_url"), link("Issues", "issues_url"), link("Wiki", "wiki_url"), link("Discord", "discord_url")].into_iter().flatten().collect(),
        url: format!("https://modrinth.com/{}/{}", text(&p, "project_type"), text(&p, "slug")),
        client: text(&p, "client_side"),
        server: text(&p, "server_side"),
        id,
    })
}

// ---------------------------------------------------------------- installing

/// What the launcher remembers about each file it installed, keyed by file name.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub(crate) struct Entry {
    pub source: String,
    pub project: String,
    pub title: String,
    pub icon: String,
    pub version: String,
}

pub(crate) type Ledger = HashMap<String, Entry>;

fn ledger_path(id: &str) -> Result<PathBuf, String> {
    Ok(instance_dir(id)?.join("content.json"))
}

pub(crate) fn load_ledger(id: &str) -> Ledger {
    ledger_path(id).ok().and_then(|p| read_json(&p)).unwrap_or_default()
}

/// Changes the list of what's installed, as it is now: two downloads into one instance each keep their own lines.
pub(crate) fn change_ledger(id: &str, change: impl FnOnce(&mut Ledger)) -> Result<(), String> {
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE.lock().unwrap();
    let path = ledger_path(id)?;
    // The game writes it too when a mod is added in there. Whoever has made this file is at it; one left behind by a
    // crash counts for five seconds.
    let lock = path.with_file_name("content.json.lock");
    let mut ours = false;
    for _ in 0..120 {
        if std::fs::OpenOptions::new().write(true).create_new(true).open(&lock).is_ok() {
            ours = true;
            break;
        }
        let old = std::fs::metadata(&lock).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
        if old.is_some_and(|t| t.as_secs() >= 5) {
            let _ = std::fs::remove_file(&lock);
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let mut ledger = load_ledger(id);
    change(&mut ledger);
    let done = write_json(&path, &ledger);
    if ours {
        let _ = std::fs::remove_file(&lock);
    }
    done
}

struct Pick {
    url: String,
    file: String,
    /// Modrinth's id for the version picked (empty for CurseForge), so a modpack can be updated later.
    id: String,
    sha1: Option<String>,
    size: Option<u64>,
    version: String,
    deps: Vec<String>,
}

/// A Modrinth or CurseForge version id picked by the player, refused if it could be anything else.
fn valid_version(v: &str) -> Result<&str, String> {
    if !v.is_empty() && v.len() <= 32 && v.chars().all(|c| c.is_ascii_alphanumeric()) {
        Ok(v)
    } else {
        Err("That version id isn't valid.".into())
    }
}

/// The newest full release for the instance, or exactly the version the player picked (`want`).
async fn mr_pick(project: &str, kind: &str, mc: &str, loader: &str, want: Option<&str>) -> Result<Pick, String> {
    let v = if let Some(id) = want {
        let v = mr_get(&format!("{MODRINTH}/version/{}", valid_version(id)?), &[]).await?;
        // A version id from another project's list never installs under this one's name.
        let owner = text(&v, "project_id");
        if owner != project && project.len() == 8 && project.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err("That version belongs to another project.".into());
        }
        v
    } else {
        let mut params = Vec::new();
        if !mc.is_empty() {
            params.push(("game_versions", json!([mc]).to_string()));
        }
        let loaders = mr_loaders(loader, mc);
        if kind == "mod" && !loaders.is_empty() {
            params.push(("loaders", json!(loaders).to_string()));
        }
        let list = mr_get(&format!("{MODRINTH}/project/{project}/version"), &params).await?;
        let list = list.as_array().cloned().unwrap_or_default();
        list.iter().find(|v| text(v, "version_type") == "release").or(list.first()).cloned().ok_or_else(|| match (mc, kind) {
            ("", _) => "That project has no files yet.".to_string(),
            (_, "mod") => format!("Nothing for Minecraft {mc} with {loader} yet."),
            _ => format!("Nothing for Minecraft {mc} yet."),
        })?
    };
    let v = &v;
    let files = v.get("files").and_then(Value::as_array).cloned().unwrap_or_default();
    let f = files.iter().find(|f| f.get("primary").and_then(Value::as_bool) == Some(true)).or(files.first()).ok_or("That version has no file.")?;
    let required: Vec<Value> = v
        .get("dependencies")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|d| text(d, "dependency_type") == "required")
        .cloned()
        .collect();
    let mut deps: Vec<String> = Vec::new();
    for d in &required {
        match d.get("project_id").and_then(Value::as_str) {
            Some(p) => deps.push(p.to_string()),
            // Some mods name what they need only by one exact version: look up which project that is.
            None => {
                if let Some(ver) = d.get("version_id").and_then(Value::as_str) {
                    if let Ok(dv) = mr_get(&format!("{MODRINTH}/version/{ver}"), &[]).await {
                        if let Some(p) = dv.get("project_id").and_then(Value::as_str) {
                            deps.push(p.to_string());
                        }
                    }
                }
            }
        }
    }
    Ok(Pick {
        url: text(f, "url"),
        file: text(f, "filename"),
        id: text(v, "id"),
        sha1: f.pointer("/hashes/sha1").and_then(Value::as_str).map(String::from),
        size: f.get("size").and_then(Value::as_u64),
        version: text(v, "version_number"),
        deps,
    })
}

async fn cf_pick(key: &str, project: &str, kind: &str, mc: &str, loader: &str, want: Option<&str>) -> Result<Pick, String> {
    let one;
    let v;
    let f: &Value = if let Some(id) = want {
        one = cf_get(&format!("{CURSEFORGE}/mods/{project}/files/{}", valid_version(id)?), key, &[]).await?;
        one.get("data").ok_or("CurseForge doesn't have that file.")?
    } else {
        let mut params: Vec<(&str, String)> = vec![("pageSize", "50".into())];
        if !mc.is_empty() {
            params.push(("gameVersion", mc.into()));
        }
        // Where mods of two loaders run (Fabric's on Quilt), its own are taken first.
        let fits = if kind == "mod" { cf_loaders(loader, mc) } else { Vec::new() };
        if let [(t, _)] = fits[..] {
            params.push(("modLoaderType", t.to_string()));
        }
        v = cf_get(&format!("{CURSEFORGE}/mods/{project}/files"), key, &params).await?;
        let mut files: Vec<&Value> = v.get("data").and_then(Value::as_array).into_iter().flatten().collect();
        files.sort_by(|a, b| text(b, "fileDate").cmp(&text(a, "fileDate")));
        if fits.len() > 1 {
            let made_for = |f: &Value, label: &str| f.get("gameVersions").and_then(Value::as_array).into_iter().flatten().any(|g| g.as_str() == Some(label));
            let own = fits.iter().find(|(_, l)| files.iter().any(|f| made_for(f, l))).map(|l| l.1);
            files.retain(|f| own.is_some_and(|l| made_for(f, l)));
        }
        files
            .iter()
            .find(|f| f.get("releaseType").and_then(Value::as_u64) == Some(1))
            .or(files.first())
            .copied()
            .ok_or_else(|| format!("Nothing for Minecraft {mc} yet."))?
    };
    let url = text(f, "downloadUrl");
    if url.is_empty() {
        // The author turned off downloads outside CurseForge's own app and site; respect that.
        let name = project_meta(Some(key), project).await.map_or_else(|| text(f, "displayName"), |(name, _)| name);
        return Err(format!("{name}'s author only allows downloads from the CurseForge website."));
    }
    let sha1 = f
        .get("hashes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|h| h.get("algo").and_then(Value::as_u64) == Some(1))
        .and_then(|h| h.get("value").and_then(Value::as_str))
        .map(String::from);
    let deps = f
        .get("dependencies")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|d| d.get("relationType").and_then(Value::as_u64) == Some(3))
        .filter_map(|d| d.get("modId").and_then(Value::as_u64))
        .map(|x| x.to_string())
        .collect();
    Ok(Pick { url, file: text(f, "fileName"), id: String::new(), sha1, size: f.get("fileLength").and_then(Value::as_u64), version: text(f, "displayName"), deps })
}

/// The version a project has for a Minecraft version and loader (moving an instance, the waiting list), or None when
/// it has nothing for them yet.
pub(crate) async fn build_for(source: &str, project: &str, mc: &str, loader: &str) -> Result<Option<String>, String> {
    let pick = if source == "curseforge" { cf_pick(&cf_key()?, project, "mod", mc, loader, None).await } else { mr_pick(valid_project(project)?, "mod", mc, loader, None).await };
    match pick {
        Ok(p) => Ok(Some(p.version)),
        Err(err) if err.starts_with("Nothing for") => Ok(None),
        Err(err) => Err(err),
    }
}

/// A dependency's name and icon, for the Installed list.
async fn project_meta(key: Option<&str>, project: &str) -> Option<(String, String)> {
    match key {
        Some(k) => {
            let v = cf_get(&format!("{CURSEFORGE}/mods/{project}"), k, &[]).await.ok()?;
            Some((v.pointer("/data/name")?.as_str()?.to_string(), v.pointer("/data/logo/thumbnailUrl").and_then(Value::as_str).unwrap_or_default().to_string()))
        }
        None => {
            let v = mr_get(&format!("{MODRINTH}/project/{project}"), &[]).await.ok()?;
            Some((text(&v, "title"), text(&v, "icon_url")))
        }
    }
}

/// The jar Modrinth would install of a project, to look inside before it's installed.
pub(crate) async fn newest_jar(project: &str, mc: &str, loader: &str) -> Result<Vec<u8>, String> {
    let pick = mr_pick(valid_project(project)?, "mod", mc, loader, None).await?;
    let path = root().join("cache").join("looked-at").join(format!("{project}-{}", safe_file(&pick.file)?));
    let job = Job { url: pick.url, path: path.clone(), sha1: pick.sha1, size: pick.size };
    if !net::present(&job) {
        net::fetch(&job).await?;
    }
    let bytes = std::fs::read(&path).map_err(e);
    let _ = std::fs::remove_file(&path);
    bytes
}

/// What an install did: the files it put in, and the mods it needs that couldn't be had.
#[derive(Serialize)]
pub struct Added {
    pub files: Vec<String>,
    pub missed: Vec<String>,
}

/// Installs a project into an instance with what it requires. `version` installs exactly that version of it (the
/// player picked one); without it, the newest full release for the instance.
#[tauri::command]
pub async fn install_mod(instance: String, source: String, project: String, kind: String, title: String, icon: String, version: Option<String>) -> Result<Added, String> {
    let inst = load_instance(&instance)?;
    // A new mod can change worlds (new blocks, new generation): played worlds get a backup first.
    if kind == "mod" {
        let id = instance.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || crate::backups::auto(&id)).await;
    }
    let dir = game_dir(&instance)?.join(folder(&kind)?);
    // New files wait here until they're whole and the old ones are out of the way.
    let fresh = new_files(&game_dir(&instance)?);
    let key = if source == "curseforge" { Some(cf_key()?) } else { None };
    let mut ledger = load_ledger(&instance);
    let mut queue = vec![(valid_project(&project)?.to_string(), title, icon)];
    let mut seen = HashSet::new();
    let mut installed = Vec::new();
    let mut missed = Vec::new();
    let mut first = true;

    while let Some((proj, title, icon)) = queue.pop() {
        if !seen.insert(proj.clone()) {
            continue;
        }
        if seen.len() > 200 {
            missed.push(project_meta(key.as_deref(), &proj).await.map_or(proj, |(name, _)| name));
            continue;
        }
        let is_root = std::mem::replace(&mut first, false);
        // The dev client already has Fabric API built in; a second copy would stop it loading.
        if !inst.dev.is_empty() && FABRIC_API.contains(&proj.as_str()) {
            if is_root {
                return Err("Fabric API is already part of the dev client.".into());
            }
            continue;
        }
        // A required mod that is already here stays as it is, but it has to be on.
        if !is_root {
            let here: Vec<String> = ledger.iter().filter(|(f, x)| x.source == source && x.project == proj && file_state(&dir, f).is_some()).map(|(f, _)| f.clone()).collect();
            if !here.is_empty() {
                if here.iter().all(|f| file_state(&dir, f) == Some(false)) {
                    let _ = std::fs::rename(dir.join(format!("{}.disabled", here[0])), dir.join(&here[0]));
                }
                continue;
            }
        }
        let want = if is_root { version.as_deref() } else { None };
        let pick = match &key {
            Some(k) => cf_pick(k, &proj, &kind, &inst.version, &inst.loader, want).await,
            None => mr_pick(&proj, &kind, &inst.version, &inst.loader, want).await,
        };
        let pick = match pick {
            Ok(p) => p,
            Err(err) if is_root => return Err(err),
            Err(_) => {
                missed.push(project_meta(key.as_deref(), &proj).await.map_or(proj, |(name, _)| name));
                continue;
            }
        };
        let file = safe_file(&pick.file)?;
        // Every file of this project here now, and whether it was only there switched off (then the new one stays off).
        let mut old: Vec<String> = ledger.iter().filter(|(f, x)| x.source == source && x.project == proj && **f != file).map(|(f, _)| f.clone()).collect();
        let mut states: Vec<bool> = old.iter().chain([&file]).filter_map(|f| file_state(&dir, f)).collect();
        let wanted = |path: PathBuf| Job { url: pick.url.clone(), path, sha1: pick.sha1.clone(), size: pick.size };
        let have = net::present(&wanted(dir.join(&file))) || net::present(&wanted(dir.join(format!("{file}.disabled"))));
        let new = fresh.join(&file);
        if !have {
            if let Err(err) = net::fetch(&wanted(new.clone())).await {
                if is_root {
                    clear_new(&fresh);
                    return Err(err);
                }
                // The mod you asked for is in; what it still needs is looked for again before playing.
                missed.push(project_meta(key.as_deref(), &proj).await.map_or(proj, |(name, _)| name));
                continue;
            }
            // The same mod put in by hand isn't in the list, but the jar itself says what it is.
            if kind == "mod" {
                if let Some(id) = crate::installed::mod_id(&new) {
                    let twins: Vec<(String, bool)> = by_id(&dir, &id).into_iter().filter(|(f, _)| *f != file && !old.contains(f)).collect();
                    if !is_root && !twins.is_empty() {
                        if twins.iter().all(|t| !t.1) {
                            let _ = std::fs::rename(dir.join(format!("{}.disabled", twins[0].0)), dir.join(&twins[0].0));
                        }
                        continue;
                    }
                    states.extend(twins.iter().map(|t| t.1));
                    old.extend(twins.into_iter().map(|t| t.0));
                }
            }
        }
        // The older files go first: if the game has one open, nothing has changed yet.
        for f in &old {
            for name in [f.clone(), format!("{f}.disabled")] {
                let path = dir.join(&name);
                if path.exists() && std::fs::remove_file(&path).is_err() {
                    clear_new(&fresh);
                    return Err(format!("{f} is in use. Close Minecraft and try again."));
                }
            }
            ledger.remove(f);
            change_ledger(&instance, |l| {
                l.remove(f);
            })?;
        }
        if !have {
            let off = !states.is_empty() && states.iter().all(|on| !on);
            std::fs::create_dir_all(&dir).map_err(e)?;
            let _ = std::fs::remove_file(dir.join(if off { file.clone() } else { format!("{file}.disabled") }));
            std::fs::rename(&new, dir.join(if off { format!("{file}.disabled") } else { file.clone() })).map_err(|_| format!("{file} is in use. Close Minecraft and try again."))?;
        }
        let (title, icon) = if title.is_empty() { project_meta(key.as_deref(), &proj).await.unwrap_or((file.clone(), String::new())) } else { (title, icon) };
        let entry = Entry { source: source.clone(), project: proj.clone(), title, icon, version: pick.version.clone() };
        ledger.insert(file.clone(), entry.clone());
        change_ledger(&instance, |l| {
            l.insert(file.clone(), entry);
        })?;
        installed.push(file);
        if kind == "mod" {
            for dep in pick.deps {
                if valid_project(&dep).is_ok() {
                    queue.push((dep, String::new(), String::new()));
                }
            }
        }
    }
    clear_new(&fresh);
    Ok(Added { files: installed, missed })
}

/// Where new files wait inside the game folder (so moving them into place can't fail halfway). Each download has a folder
/// of its own in there: one that's done clears only its own.
const NEW_FILES: &str = ".anti-horizon-new";

/// Takes such a folder away again, and the one it's in once nothing else is waiting there.
pub(crate) fn clear_new(fresh: &Path) {
    let _ = std::fs::remove_dir_all(fresh);
    if let Some(all) = fresh.parent() {
        let _ = std::fs::remove_dir(all);
    }
}

pub(crate) fn new_files(game: &Path) -> PathBuf {
    game.join(NEW_FILES).join(crate::mc::now_nanos().to_string())
}

/// Whether a file is here and switched on, here and switched off, or not here.
fn file_state(dir: &Path, file: &str) -> Option<bool> {
    if dir.join(file).is_file() {
        Some(true)
    } else {
        dir.join(format!("{file}.disabled")).is_file().then_some(false)
    }
}

/// The jars in a mods folder that say they are this mod: (name without .disabled, switched on).
pub(crate) fn by_id(dir: &Path, id: &str) -> Vec<(String, bool)> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|f| {
            let name = f.file_name().to_string_lossy().into_owned();
            let base = name.strip_suffix(".disabled").unwrap_or(&name).to_string();
            (base.to_ascii_lowercase().ends_with(".jar") && crate::installed::mod_id(&f.path()).as_deref() == Some(id)).then(|| (base.clone(), base == name))
        })
        .collect()
}

#[derive(Serialize)]
pub struct Installed {
    file: String,
    kind: String,
    enabled: bool,
    title: String,
    icon: String,
    version: String,
    source: String,
    project: String,
    description: String,
    authors: String,
}

#[tauri::command(async)]
pub fn list_mods(instance: String) -> Result<Vec<Installed>, String> {
    let ledger = load_ledger(&instance);
    let base = game_dir(&instance)?;
    let mut out = Vec::new();
    for kind in ["mod", "resourcepack", "shader"] {
        for entry in std::fs::read_dir(base.join(folder(kind)?)).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let key = name.trim_end_matches(".disabled").to_string();
            if kind == "mod" && !key.to_ascii_lowercase().ends_with(".jar") {
                continue;
            }
            // Packs are zips, or folders with a pack in them; notes and system files aren't packs.
            let path = entry.path();
            let is_pack = if path.is_dir() { path.join(if kind == "shader" { "shaders" } else { "pack.mcmeta" }).exists() } else { key.to_ascii_lowercase().ends_with(".zip") };
            if kind != "mod" && !is_pack {
                continue;
            }
            let info = ledger.get(&key).cloned().unwrap_or_default();
            // What the file says about itself fills in whatever the launcher has no record of.
            let own = crate::installed::meta(&entry.path(), kind);
            let pick = |a: String, b: String| if a.is_empty() { b } else { a };
            let fallback = key.trim_end_matches(".jar").trim_end_matches(".zip").to_string();
            out.push(Installed {
                title: pick(info.title, pick(own.name, fallback)),
                enabled: !name.ends_with(".disabled"),
                file: name,
                kind: kind.to_string(),
                icon: pick(info.icon, own.icon),
                version: pick(info.version, own.version),
                source: info.source,
                project: info.project,
                description: own.description,
                authors: own.authors,
            });
        }
    }
    out.sort_by_key(|x| x.title.to_lowercase());
    Ok(out)
}

fn content_path(instance: &str, kind: &str, file: &str) -> Result<PathBuf, String> {
    Ok(game_dir(instance)?.join(folder(kind)?).join(safe_file(file)?))
}

#[tauri::command]
pub fn toggle_mod(instance: String, kind: String, file: String) -> Result<(), String> {
    let from = content_path(&instance, &kind, &file)?;
    let to = match file.strip_suffix(".disabled") {
        Some(f) => from.with_file_name(f),
        None => from.with_file_name(format!("{file}.disabled")),
    };
    if to.exists() {
        return Err("It's here twice, once on and once off. Remove one of the two first.".into());
    }
    std::fs::rename(&from, &to).map_err(|_| "Couldn't switch it. Close Minecraft first if it's running.".to_string())
}

#[tauri::command(async)]
pub fn remove_mod(instance: String, kind: String, file: String) -> Result<(), String> {
    let path = content_path(&instance, &kind, &file)?;
    crate::mc::to_recycle_bin(&path).map_err(|_| "Couldn't remove it. Close Minecraft first if it's running.".to_string())?;
    if kind == "mod" {
        crate::presets::leave_out(&instance, &file);
    }
    change_ledger(&instance, |l| {
        l.remove(file.trim_end_matches(".disabled"));
    })
}

// ---------------------------------------------------------------- picking a version

/// One version of a project, as the version picker lists it.
#[derive(Serialize)]
pub struct VersionRow {
    id: String,
    number: String,
    name: String,
    /// "release", "beta" or "alpha".
    channel: String,
    date: String,
    /// The Minecraft versions it's for, shortened ("1.21.9 to 1.21.11").
    games: String,
    /// Made for this instance's Minecraft version and loader, so it will load.
    fits: bool,
    installed: bool,
}

#[derive(Serialize)]
pub struct ModVersions {
    versions: Vec<VersionRow>,
    /// The version the launcher suggests, and why, in a sentence.
    suggested: String,
    reason: String,
}

pub(crate) fn loader_label(loader: &str) -> &'static str {
    match loader {
        "fabric" => "Fabric",
        "quilt" => "Quilt",
        "forge" => "Forge",
        "neoforge" => "NeoForge",
        _ => "Minecraft",
    }
}

/// "1.20.1, 1.21.9 to 1.21.11" for a list of Minecraft versions: only versions that follow each other are joined, so one
/// in between that isn't supported isn't promised. A long history shows its newest three stretches.
fn games_line(list: &[String]) -> String {
    let number = |g: &str| -> Option<[u32; 3]> {
        let p: Vec<u32> = g.split('.').map(|n| n.parse().ok()).collect::<Option<_>>()?;
        (p.len() == 2 || p.len() == 3).then(|| [p[0], p[1], p.get(2).copied().unwrap_or(0)])
    };
    let mut known: Vec<([u32; 3], &String)> = list.iter().filter_map(|g| Some((number(g)?, g))).collect();
    if known.is_empty() {
        return match list {
            [] => String::new(),
            [one] => one.clone(),
            [first, ..] => format!("{first} and {} more", list.len() - 1),
        };
    }
    known.sort();
    known.dedup_by_key(|k| k.0);
    let mut runs: Vec<(&String, &String, [u32; 3])> = Vec::new();
    for (n, g) in known {
        match runs.last_mut() {
            Some((_, to, at)) if at[..2] == n[..2] && at[2] + 1 == n[2] => (*to, *at) = (g, n),
            _ => runs.push((g, g, n)),
        }
    }
    let older = if runs.len() > 3 { "older ones, " } else { "" };
    let shown: Vec<String> = runs[runs.len().saturating_sub(3)..].iter().map(|(a, b, _)| if a == b { a.to_string() } else { format!("{a} to {b}") }).collect();
    format!("{older}{}", shown.join(", "))
}

/// Every version of a project with the one to install marked: the newest full release that fits this instance; after a
/// crash this mod was named in (`crashed`), the release before the one installed; with no release, the newest beta.
#[tauri::command]
pub async fn mod_versions(instance: String, source: String, project: String, kind: String, current: String, crashed: bool) -> Result<ModVersions, String> {
    let inst = load_instance(&instance)?;
    let project = valid_project(&project)?.to_string();
    let (mc, loader) = (inst.version.clone(), inst.loader.clone());
    let mut rows: Vec<VersionRow> = Vec::new();
    if source == "curseforge" {
        let key = cf_key()?;
        // The newest 50 of all, and the newest 50 for this Minecraft version (which may be further back).
        let path = format!("{CURSEFORGE}/mods/{project}/files");
        let mut v = cf_get(&path, &key, &[("pageSize", "50".into()), ("gameVersion", mc.clone())]).await?;
        let all = cf_get(&path, &key, &[("pageSize", "50".into())]).await?;
        if let (Some(a), Some(b)) = (v.get_mut("data").and_then(Value::as_array_mut), all.get("data").and_then(Value::as_array)) {
            let more: Vec<Value> = b.iter().filter(|f| !a.iter().any(|x| x.get("id") == f.get("id"))).cloned().collect();
            a.extend(more);
        }
        let fit_loaders = cf_loaders(&loader, &mc);
        for f in v.get("data").and_then(Value::as_array).into_iter().flatten() {
            let games: Vec<String> = f.get("gameVersions").and_then(Value::as_array).into_iter().flatten().filter_map(|g| g.as_str().map(String::from)).collect();
            let loader_ok = kind != "mod" || games.iter().any(|g| fit_loaders.iter().any(|l| g == l.1));
            let mc_list: Vec<String> = games.iter().filter(|g| g.chars().next().is_some_and(|c| c.is_ascii_digit())).cloned().collect();
            let name = text(f, "displayName");
            rows.push(VersionRow {
                id: f.get("id").and_then(Value::as_u64).map(|n| n.to_string()).unwrap_or_default(),
                installed: !current.is_empty() && (name == current || text(f, "fileName") == current),
                number: name.clone(),
                name,
                channel: match f.get("releaseType").and_then(Value::as_u64) {
                    Some(1) => "release",
                    Some(2) => "beta",
                    _ => "alpha",
                }
                .into(),
                date: text(f, "fileDate"),
                fits: loader_ok && mc_list.contains(&mc),
                games: games_line(&mc_list),
            });
        }
        rows.sort_by(|a, b| b.date.cmp(&a.date));
    } else {
        let list = mr_get(&format!("{MODRINTH}/project/{project}/version"), &[]).await?;
        let loaders = mr_loaders(&loader, &mc);
        for v in list.as_array().into_iter().flatten() {
            let games: Vec<String> = v.get("game_versions").and_then(Value::as_array).into_iter().flatten().filter_map(|g| g.as_str().map(String::from)).collect();
            let its: Vec<&str> = v.get("loaders").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
            let loader_ok = kind != "mod" || its.iter().any(|l| loaders.contains(l));
            let number = text(v, "version_number");
            rows.push(VersionRow {
                id: text(v, "id"),
                installed: !current.is_empty() && number == current,
                name: text(v, "name"),
                channel: text(v, "version_type"),
                date: text(v, "date_published"),
                fits: loader_ok && games.contains(&mc),
                games: games_line(&games),
                number,
            });
        }
    }
    // The picker shows what fits first; a long history of other Minecraft versions is cut to the newest 60.
    let others: Vec<usize> = rows.iter().enumerate().filter(|(_, r)| !r.fits).map(|(i, _)| i).skip(60).collect();
    for i in others.into_iter().rev() {
        rows.remove(i);
    }

    let fits: Vec<&VersionRow> = rows.iter().filter(|r| r.fits).collect();
    let mine = fits.iter().find(|r| r.installed).copied();
    let for_what = if kind == "mod" { format!("Minecraft {mc} with {}", loader_label(&loader)) } else { format!("Minecraft {mc}") };
    let release = |r: &&&VersionRow| r.channel == "release";
    let (suggested, reason) = if fits.is_empty() {
        (String::new(), format!("Nothing here is made for {for_what} yet, and versions for other Minecraft versions won't load."))
    } else if let (true, Some(m)) = (crashed, mine) {
        match fits.iter().filter(release).find(|r| r.date < m.date) {
            Some(r) => (r.id.clone(), "The release before yours. This mod was named in the last crash, so an older version may run.".to_string()),
            None => match fits.iter().filter(release).find(|r| !r.installed) {
                Some(r) => (r.id.clone(), "Another full release than yours, since this mod was named in the last crash.".to_string()),
                None => (String::new(), "This is the only one for your Minecraft version. Switching the mod off is the way to play.".to_string()),
            },
        }
    } else if let Some(r) = fits.iter().find(release) {
        let why = match mine {
            Some(m) if m.id == r.id => format!("You have the newest full release for {for_what}."),
            Some(m) if m.channel != "release" && m.date > r.date => format!("The newest full release for {for_what}. Yours is a {}: full releases are tested more.", m.channel),
            _ => format!("The newest full release for {for_what}."),
        };
        (r.id.clone(), why)
    } else {
        (fits[0].id.clone(), format!("There's no full release for {for_what} yet, so the newest {}.", fits[0].channel))
    };
    Ok(ModVersions { versions: rows, suggested, reason })
}

// ---------------------------------------------------------------- modpacks

/// Sites a Modrinth pack may download from (the .mrpack format's own allow-list).
pub(crate) fn pack_url_ok(url: &str) -> bool {
    url.starts_with("https://") && ["cdn.modrinth.com", "github.com", "raw.githubusercontent.com", "gitlab.com"].contains(&net::host(url))
}

/// Forge's installer wants "1.20.1-47.2.0" where a pack often says only "47.2.0"; NeoForge for 1.20.1 is the same.
fn loader_build(loader: &str, mc: &str, v: &str) -> String {
    match loader {
        "forge" if !v.starts_with(&format!("{mc}-")) => format!("{mc}-{v}"),
        // (Builds for 1.7.10 and some others end in the version too: real_build looks that up.)
        "neoforge" if mc == "1.20.1" && !v.starts_with("1.20.1-") => format!("1.20.1-{v}"),
        _ => v.to_string(),
    }
}

/// The other way round, for a pack that's shared: other launchers want "47.2.0", without the Minecraft version.
pub(crate) fn pack_build(mc: &str, v: &str) -> String {
    let v = v.strip_prefix(&format!("{mc}-")).unwrap_or(v);
    v.strip_suffix(&format!("-{mc}")).unwrap_or(v).to_string()
}

/// Old Forge builds have the Minecraft version at the end as well ("1.7.10-10.13.4.1614-1.7.10"): the full name from
/// Forge's own list.
async fn real_build(plan: &mut Plan) {
    if plan.loader != "forge" {
        return;
    }
    if let Ok(all) = crate::mc::get_loader_versions("forge".into(), plan.mc.clone()).await {
        if !all.contains(&plan.loader_version) {
            if let Some(full) = all.into_iter().find(|b| b.starts_with(&format!("{}-", plan.loader_version))) {
                plan.loader_version = full;
            }
        }
    }
}

/// How many modpacks are being fetched right now: their files in the cache are in use.
static PACKS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

pub(crate) fn packs_busy() -> bool {
    PACKS.load(std::sync::atomic::Ordering::SeqCst) > 0
}

struct PackBusy;

impl PackBusy {
    fn new() -> Self {
        PACKS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        PackBusy
    }
}

impl Drop for PackBusy {
    fn drop(&mut self) {
        PACKS.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

struct PackFile {
    path: String,
    url: String,
    /// Other addresses of the same file, for when the first doesn't answer.
    spare: Vec<String>,
    /// The project it belongs to, when the pack says so.
    project: String,
    sha1: Option<String>,
    size: Option<u64>,
}

/// What a pack asks for: the game and loader, its files, its override folders, and files only its own site may serve.
struct Plan {
    name: String,
    mc: String,
    loader: String,
    loader_version: String,
    files: Vec<PackFile>,
    overrides: Vec<String>,
    skipped: Vec<String>,
}

fn mr_plan(index: &Value) -> Result<Plan, String> {
    let deps = index.get("dependencies").cloned().unwrap_or(Value::Null);
    let mc = text(&deps, "minecraft");
    let (loader, version) = [("fabric-loader", "fabric"), ("quilt-loader", "quilt"), ("neoforge", "neoforge"), ("forge", "forge")]
        .iter()
        .find_map(|(key, loader)| deps.get(*key).and_then(Value::as_str).map(|v| (loader.to_string(), v.to_string())))
        .unwrap_or_else(|| ("vanilla".to_string(), String::new()));
    let mut files = Vec::new();
    for f in index.get("files").and_then(Value::as_array).into_iter().flatten() {
        if f.pointer("/env/client").and_then(Value::as_str) == Some("unsupported") {
            continue;
        }
        let all: Vec<String> = f.get("downloads").and_then(Value::as_array).into_iter().flatten().filter_map(|u| u.as_str().map(String::from)).collect();
        let mut good = all.iter().filter(|u| pack_url_ok(u)).cloned();
        let Some(url) = good.next() else {
            return Err(format!("This pack wants a file from {}, which packs aren't allowed to use.", all.first().map_or("nowhere", |u| net::host(u))));
        };
        files.push(PackFile {
            path: text(f, "path"),
            project: url.strip_prefix("https://cdn.modrinth.com/data/").and_then(|u| u.split('/').next()).unwrap_or_default().to_string(),
            url,
            spare: good.collect(),
            sha1: f.pointer("/hashes/sha1").and_then(Value::as_str).map(String::from),
            size: f.get("fileSize").and_then(Value::as_u64),
        });
    }
    Ok(Plan {
        name: text(index, "name"),
        loader_version: loader_build(&loader, &mc, &version),
        mc,
        loader,
        files,
        overrides: vec!["overrides".into(), "client-overrides".into()],
        skipped: Vec::new(),
    })
}

async fn cf_post(key: &str, path: &str, body: Value) -> Result<Value, String> {
    let resp = client()
        .post(format!("{CURSEFORGE}/{path}"))
        .header("x-api-key", key)
        .header("Accept", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|err| format!("Couldn't reach CurseForge ({err})"))?;
    match resp.status().as_u16() {
        200 => resp.json().await.map_err(e),
        401 | 403 => Err("CurseForge turned the launcher's key away. Try again later.".into()),
        code => Err(format!("CurseForge answered {code}.")),
    }
}

async fn cf_plan(key: &str, manifest: &Value) -> Result<Plan, String> {
    let mc = manifest.pointer("/minecraft/version").and_then(Value::as_str).unwrap_or_default().to_string();
    let loaders = manifest.pointer("/minecraft/modLoaders").and_then(Value::as_array).cloned().unwrap_or_default();
    let primary = loaders.iter().find(|l| l.get("primary").and_then(Value::as_bool) == Some(true)).or(loaders.first()).map(|l| text(l, "id")).unwrap_or_default();
    let (loader, version) = match primary.split_once('-') {
        Some((l @ ("forge" | "neoforge" | "fabric" | "quilt"), v)) => (l.to_string(), v.to_string()),
        _ => ("vanilla".to_string(), String::new()),
    };
    let wanted: Vec<&Value> = manifest
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|f| f.get("required").and_then(Value::as_bool) != Some(false))
        .collect();
    let file_ids: Vec<u64> = wanted.iter().filter_map(|f| f.get("fileID").and_then(Value::as_u64)).collect();
    let mod_ids: Vec<u64> = wanted.iter().filter_map(|f| f.get("projectID").and_then(Value::as_u64)).collect();
    // Two requests for the whole pack: every file's details, and what kind each project is (mod, resource pack, shader).
    let files = cf_post(key, "mods/files", json!({ "fileIds": file_ids })).await?;
    let mods = cf_post(key, "mods", json!({ "modIds": mod_ids })).await?;
    let class: HashMap<u64, u64> = mods
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| Some((m.get("id")?.as_u64()?, m.get("classId")?.as_u64()?)))
        .collect();
    let mut out = Vec::new();
    let mut skipped = Vec::new();
    for f in files.get("data").and_then(Value::as_array).into_iter().flatten() {
        let name = text(f, "fileName");
        let url = text(f, "downloadUrl");
        // The author turned off downloads outside CurseForge's own app and site; respect that and list the file.
        if !url.starts_with("https://") {
            skipped.push(name);
            continue;
        }
        let dir = match f.get("modId").and_then(Value::as_u64).and_then(|id| class.get(&id).copied()) {
            Some(12) => "resourcepacks",
            Some(6552) => "shaderpacks",
            Some(6945) => "datapacks",
            Some(6) | None => "mods",
            // Worlds, server plugins and the like have no folder a pack file can simply go into.
            Some(_) => {
                skipped.push(name);
                continue;
            }
        };
        let Ok(file) = safe_file(&name).map(|n| n.to_string()) else {
            skipped.push(name);
            continue;
        };
        let sha1 = f
            .get("hashes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|h| h.get("algo").and_then(Value::as_u64) == Some(1))
            .and_then(|h| h.get("value").and_then(Value::as_str))
            .map(String::from);
        out.push(PackFile { path: format!("{dir}/{file}"), url, spare: Vec::new(), project: f.get("modId").map(|m| m.to_string()).unwrap_or_default(), sha1, size: f.get("fileLength").and_then(Value::as_u64) });
    }
    // Files the pack names that CurseForge doesn't have any more.
    let got: HashSet<u64> = files.get("data").and_then(Value::as_array).into_iter().flatten().filter_map(|f| f.get("id").and_then(Value::as_u64)).collect();
    for f in &wanted {
        let (Some(file), project) = (f.get("fileID").and_then(Value::as_u64), f.get("projectID").and_then(Value::as_u64)) else { continue };
        if !got.contains(&file) {
            let name = mods.get("data").and_then(Value::as_array).into_iter().flatten().find(|m| m.get("id").and_then(Value::as_u64) == project).map(|m| text(m, "name"));
            skipped.push(format!("{} (deleted from CurseForge)", name.filter(|n| !n.is_empty()).unwrap_or_else(|| format!("File {file}"))));
        }
    }
    let overrides = manifest.get("overrides").and_then(Value::as_str).unwrap_or("overrides").to_string();
    Ok(Plan {
        name: text(manifest, "name"),
        loader_version: loader_build(&loader, &mc, &version),
        mc,
        loader,
        files: out,
        overrides: vec![overrides],
        skipped,
    })
}

/// The most a pack may unpack to, in bytes and in files: far above real packs, far below a full disk.
const UNPACK_MAX: u64 = 8 << 30;
const UNPACK_FILES: usize = 100_000;

/// Copies a pack's override folders (configs, resource packs, worlds) into the instance; later folders win.
fn unpack_overrides(pack: &Path, game: &Path, folders: &[String], keep_settings: bool) -> Result<(), String> {
    unpack_up_to(pack, game, folders, keep_settings, UNPACK_MAX)
}

/// Where a modpack update keeps the mod settings from before it.
const OLD_SETTINGS: &str = "config-before-update";

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for d in std::fs::read_dir(from)? {
        let d = d?;
        if d.file_type()?.is_dir() {
            copy_dir(&d.path(), &to.join(d.file_name()))?;
        } else {
            std::fs::copy(d.path(), to.join(d.file_name()))?;
        }
    }
    Ok(())
}

/// The instances a modpack update is changing right now: they can't be played until it's done.
static UPDATING: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

pub(crate) fn is_updating(id: &str) -> bool {
    UPDATING.lock().unwrap().iter().any(|x| x == id)
}

struct Updating(String);

impl Drop for Updating {
    fn drop(&mut self) {
        UPDATING.lock().unwrap().retain(|x| x != &self.0);
    }
}

/// Written into an instance while it's being filled; gone once everything is in.
const UNFINISHED: &str = ".unfinished";

pub(crate) fn unfinished(instance: &str, on: bool) {
    mark(instance, on, b"")
}

/// The same for a copy of a version that's somewhere else: its worlds are only copies too.
pub(crate) fn unfinished_copy(instance: &str, on: bool) {
    mark(instance, on, b"copy")
}

fn mark(instance: &str, on: bool, what: &[u8]) {
    let Ok(dir) = instance_dir(instance) else { return };
    if on {
        let _ = std::fs::write(dir.join(UNFINISHED), what);
    } else {
        let _ = std::fs::remove_file(dir.join(UNFINISHED));
    }
}

/// At the start: versions the launcher was closed in the middle of making are taken away again. One that already has
/// worlds is left alone.
pub(crate) fn clear_unfinished() {
    for d in std::fs::read_dir(root().join("instances")).into_iter().flatten().flatten() {
        let dir = d.path();
        let id = d.file_name().to_string_lossy().into_owned();
        let copy = std::fs::read(dir.join(UNFINISHED)).is_ok_and(|b| b == b"copy");
        if copy || dir.join(UNFINISHED).is_file() && !game_dir(&id).is_ok_and(|g| g.join("saves").exists()) {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

fn unpack_up_to(pack: &Path, game: &Path, folders: &[String], keep_settings: bool, most: u64) -> Result<(), String> {
    let mut zip = zip::ZipArchive::new(std::fs::File::open(pack).map_err(e)?).map_err(e)?;
    let too_big = || "This modpack unpacks to far more than a modpack should, so it wasn't installed.".to_string();
    if zip.len() > UNPACK_FILES {
        return Err(too_big());
    }
    let mut left = most;
    let worlds: Vec<PathBuf> = std::fs::read_dir(game.join("saves")).into_iter().flatten().flatten().map(|d| Path::new("saves").join(d.file_name())).collect();
    // Mod settings the update is about to replace are kept in a folder of their own.
    if keep_settings && game.join("config").is_dir() {
        let kept = game.join(OLD_SETTINGS);
        let _ = std::fs::remove_dir_all(&kept);
        copy_dir(&game.join("config"), &kept).map_err(|err| format!("Couldn't keep a copy of your mod settings: {err}"))?;
    }
    for folder in folders {
        for i in 0..zip.len() {
            let mut entry = zip.by_index(i).map_err(e)?;
            // enclosed_name refuses entries like ../../x that would land outside the instance.
            let Some(path) = entry.enclosed_name().map(|p| p.to_path_buf()) else { continue };
            let Ok(rel) = path.strip_prefix(folder) else { continue };
            if rel.as_os_str().is_empty() {
                continue;
            }
            let out = game.join(rel);
            // Your progress in a world the pack ships stays yours.
            if keep_settings && worlds.iter().any(|w| rel.starts_with(w)) {
                continue;
            }
            // An update leaves your own video settings and server list alone.
            if keep_settings && out.exists() && matches!(rel.to_str(), Some("options.txt" | "servers.dat")) {
                continue;
            }
            if entry.is_dir() {
                std::fs::create_dir_all(&out).map_err(e)?;
                continue;
            }
            if let Some(parent) = out.parent() {
                std::fs::create_dir_all(parent).map_err(e)?;
            }
            let mut file = std::fs::File::create(&out).map_err(e)?;
            // Counted as it's written: a pack can lie about its sizes.
            let n = std::io::copy(&mut std::io::Read::take(&mut entry, left + 1), &mut file).map_err(e)?;
            if n > left {
                drop(file);
                let _ = std::fs::remove_file(&out);
                return Err(too_big());
            }
            left -= n;
        }
    }
    Ok(())
}

/// Downloads a pack's files; one whose address doesn't work is tried at the pack's other addresses for it.
async fn get_files(jobs: Vec<Job>, spare: &HashMap<PathBuf, Vec<String>>, progress: impl Fn(usize, usize) + Send + Sync) -> Result<(), String> {
    let Err(err) = net::download_all(jobs.clone(), progress).await else { return Ok(()) };
    for job in jobs.iter().filter(|j| !net::present(j)) {
        let mut got = false;
        for url in spare.get(&job.path).into_iter().flatten() {
            got = net::fetch(&Job { url: url.clone(), ..job.clone() }).await.is_ok();
            if got {
                break;
            }
        }
        if !got {
            return Err(err);
        }
    }
    Ok(())
}

async fn fill_pack(app: &AppHandle, inst: &Instance, pack: &Path, plan: &Plan) -> Result<(), String> {
    let game = game_dir(&inst.id)?;
    let mut jobs = Vec::new();
    let mut spare = HashMap::new();
    for f in &plan.files {
        let path = game.join(safe_rel(&f.path)?);
        spare.insert(path.clone(), f.spare.clone());
        jobs.push(Job { url: f.url.clone(), path, sha1: f.sha1.clone(), size: f.size });
    }
    let (app2, id2) = (app.clone(), inst.id.clone());
    get_files(jobs, &spare, move |done, total| progress(&app2, &id2, "Downloading the modpack", done, total)).await?;
    unpack_overrides(pack, &game, &plan.overrides, false)
}

#[derive(Serialize)]
pub struct PackResult {
    instance: Instance,
    skipped: Vec<String>,
}

/// A .mrpack already on this PC (one a friend shared from their instance screen) becomes its own instance.
pub(crate) async fn install_local_pack(app: &AppHandle, pack: &Path, title: String) -> Result<PackResult, String> {
    let _busy = PackBusy::new();
    let mut plan = if let Ok(index) = zip_entry(pack, "modrinth.index.json") {
        mr_plan(&serde_json::from_slice::<Value>(&index).map_err(e)?)?
    } else {
        // A zip from CurseForge has a list of its own.
        let index = zip_entry(pack, "manifest.json").map_err(|_| "That isn't a modpack file (.mrpack, or a .zip from CurseForge).".to_string())?;
        cf_plan(&cf_key()?, &serde_json::from_slice::<Value>(&index).map_err(e)?).await?
    };
    real_build(&mut plan).await;
    if plan.mc.is_empty() {
        return Err("This modpack doesn't say which Minecraft version it's for.".into());
    }
    let name = if title.trim().is_empty() { plan.name.clone() } else { title };
    let inst = create_instance(name, plan.mc.clone(), plan.loader.clone(), plan.loader_version.clone())?;
    unfinished(&inst.id, true);
    if let Err(err) = fill_pack(app, &inst, pack, &plan).await {
        let _ = std::fs::remove_dir_all(instance_dir(&inst.id)?);
        progress(app, &inst.id, "Stopped", 0, 0);
        return Err(err);
    }
    unfinished(&inst.id, false);
    // A pack Modrinth knows (by the file's hash) can be updated later from the Content tab.
    if let Ok(bytes) = std::fs::read(pack) {
        let sha: String = {
            use sha1::{Digest, Sha1};
            Sha1::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect()
        };
        if let Ok(v) = mr_get(&format!("{MODRINTH}/version_file/{sha}"), &[("algorithm", "sha1".into())]).await {
            let project = text(&v, "project_id");
            if !project.is_empty() {
                record_pack(&inst.id, "", &project, &text(&v, "id"), &text(&v, "version_number"), &plan, pack);
            }
        }
    }
    progress(app, &inst.id, "Ready", 0, 0);
    Ok(PackResult { instance: inst, skipped: plan.skipped })
}

async fn read_plan(key: Option<&str>, pack: &Path) -> Result<Plan, String> {
    let mut plan = match key {
        Some(k) => cf_plan(k, &serde_json::from_slice::<Value>(&zip_entry(pack, "manifest.json")?).map_err(e)?).await?,
        None => mr_plan(&serde_json::from_slice::<Value>(&zip_entry(pack, "modrinth.index.json")?).map_err(e)?)?,
    };
    real_build(&mut plan).await;
    Ok(plan)
}

/// A modpack becomes its own instance: the pack's game and loader, its files, then its override folders.
/// Minecraft itself still downloads on the first Play, like any instance.
#[tauri::command]
pub async fn install_modpack(app: AppHandle, source: String, project: String, title: String) -> Result<PackResult, String> {
    let _busy = PackBusy::new();
    let project = valid_project(&project)?.to_string();
    let key = if source == "curseforge" { Some(cf_key()?) } else { None };
    let pick = match &key {
        Some(k) => cf_pick(k, &project, "modpack", "", "", None).await?,
        None => mr_pick(&project, "modpack", "", "", None).await?,
    };
    if key.is_none() && !pack_url_ok(&pick.url) {
        return Err("This modpack downloads from a site packs may not use.".into());
    }
    let pack = root().join("cache").join("modpacks").join(safe_file(&pick.file)?);
    let job = Job { url: pick.url.clone(), path: pack.clone(), sha1: pick.sha1.clone(), size: pick.size };
    if !net::present(&job) {
        net::fetch(&job).await?;
    }
    let plan = read_plan(key.as_deref(), &pack).await?;
    if plan.mc.is_empty() {
        return Err("This modpack doesn't say which Minecraft version it's for.".into());
    }
    let name = if title.trim().is_empty() { plan.name.clone() } else { title };
    let inst = create_instance(name, plan.mc.clone(), plan.loader.clone(), plan.loader_version.clone())?;
    unfinished(&inst.id, true);
    if let Err(err) = fill_pack(&app, &inst, &pack, &plan).await {
        // A half-made instance is no use, and it holds nothing of the player's yet.
        let _ = std::fs::remove_dir_all(instance_dir(&inst.id)?);
        progress(&app, &inst.id, "Stopped", 0, 0);
        return Err(err);
    }
    unfinished(&inst.id, false);
    if !pick.id.is_empty() {
        record_pack(&inst.id, if key.is_some() { "curseforge" } else { "" }, &project, &pick.id, &pick.version, &plan, &pack);
    }
    progress(&app, &inst.id, "Ready", 0, 0);
    Ok(PackResult { instance: inst, skipped: plan.skipped })
}

// ---------------------------------------------------------------- modpack updates

/// Where an instance's modpack came from: its Modrinth project and version, the pack's name, and the files the pack
/// put in the instance (so an update replaces only those and leaves anything you added).
#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct PackOrigin {
    /// "curseforge", or empty for Modrinth.
    source: String,
    project: String,
    version_id: String,
    version: String,
    name: String,
    files: Vec<String>,
    /// Which project each of those files belongs to, so one you removed isn't brought back under a new name.
    projects: std::collections::BTreeMap<String, String>,
}

fn origin_path(instance: &str) -> Result<PathBuf, String> {
    Ok(instance_dir(instance)?.join("pack.json"))
}

fn record_pack(instance: &str, source: &str, project: &str, version_id: &str, version: &str, plan: &Plan, pack: &Path) {
    if let Ok(path) = origin_path(instance) {
        let _ = write_json(&path, &PackOrigin {
            source: source.into(),
            projects: plan.files.iter().filter(|f| !f.project.is_empty()).map(|f| (f.path.clone(), f.project.clone())).collect(),
            project: project.into(),
            version_id: version_id.into(),
            version: version.into(),
            name: plan.name.clone(),
            files: plan.files.iter().map(|f| f.path.clone()).chain(override_mods(pack, &plan.overrides)).collect(),
        });
    }
}

/// The mods a pack brings inside itself (in its override folders) rather than as downloads: "mods/x.jar".
fn override_mods(pack: &Path, folders: &[String]) -> Vec<String> {
    let Some(zip) = std::fs::File::open(pack).ok().and_then(|f| zip::ZipArchive::new(f).ok()) else { return Vec::new() };
    let mut out: Vec<String> = zip
        .file_names()
        .filter_map(|n| folders.iter().find_map(|f| n.strip_prefix(f.as_str())?.strip_prefix('/')))
        .filter(|n| n.starts_with("mods/") && n.to_ascii_lowercase().ends_with(".jar") && safe_rel(n).is_ok())
        .map(String::from)
        .collect();
    out.sort();
    out.dedup();
    out
}

/// The newest version of a pack worth offering: the newest release, else the newest of any kind.
async fn newest_pack(project: &str) -> Result<(Value, Vec<Value>), String> {
    let list = mr_get(&format!("{MODRINTH}/project/{project}/version"), &[]).await?;
    let list = list.as_array().cloned().unwrap_or_default();
    let v = list.iter().find(|v| text(v, "version_type") == "release").or(list.first()).cloned().ok_or("This modpack has no versions any more.")?;
    Ok((v, list))
}

#[derive(Serialize)]
pub struct PackStatus {
    linked: bool,
    name: String,
    current: String,
    latest: String,
    newer: bool,
}

/// Whether the instance came from a Modrinth modpack, and whether that pack has a newer version.
#[tauri::command]
pub async fn pack_status(instance: String) -> Result<PackStatus, String> {
    let Some(o) = read_json::<PackOrigin>(&origin_path(&instance)?) else {
        return Ok(PackStatus { linked: false, name: String::new(), current: String::new(), latest: String::new(), newer: false });
    };
    if o.source == "curseforge" {
        let pick = cf_pick(&cf_key()?, &o.project, "modpack", "", "", None).await?;
        return Ok(PackStatus { linked: true, name: o.name, newer: pick.id != o.version_id, current: o.version, latest: pick.version });
    }
    let (newest, list) = newest_pack(&o.project).await?;
    let latest_id = text(&newest, "id");
    // Modrinth lists newest first: newer means it comes before the installed one (or the installed one is gone).
    let at = |id: &str| list.iter().position(|v| text(v, "id") == id);
    let newer = latest_id != o.version_id && match (at(&latest_id), at(&o.version_id)) {
        (Some(a), Some(b)) => a < b,
        _ => true,
    };
    Ok(PackStatus { linked: true, name: o.name, current: o.version, latest: text(&newest, "version_number"), newer })
}

/// Updates a modpack instance to the pack's newest version: worlds are backed up first, the old version's files that
/// the new one dropped are removed, new and changed files come in, mods you switched off stay off, and your own
/// options and server list are kept. Mods you added yourself aren't touched.
#[tauri::command]
pub async fn pack_update(app: AppHandle, instance: String) -> Result<PackResult, String> {
    let _updating = {
        let mut all = UPDATING.lock().unwrap();
        if all.contains(&instance) {
            return Err("This modpack is being updated already.".into());
        }
        if crate::mc::is_running(&instance) || crate::mc::is_busy(&instance) {
            return Err("Close Minecraft before updating the modpack.".into());
        }
        all.push(instance.clone());
        Updating(instance.clone())
    };
    let done = pack_update_now(&app, instance.clone()).await;
    if done.is_err() {
        progress(&app, &instance, "Stopped", 0, 0);
    }
    done
}

async fn pack_update_now(app: &AppHandle, instance: String) -> Result<PackResult, String> {
    let o: PackOrigin = read_json(&origin_path(&instance)?).ok_or("This version isn't linked to a modpack.")?;
    let _busy = PackBusy::new();
    let key = if o.source == "curseforge" { Some(cf_key()?) } else { None };
    let (file, url, sha1, size, new_id, new_version) = if let Some(k) = &key {
        let p = cf_pick(k, &o.project, "modpack", "", "", None).await?;
        (p.file, p.url, p.sha1, p.size, p.id, p.version)
    } else {
        let (newest, _) = newest_pack(&o.project).await?;
        let files = newest.get("files").and_then(Value::as_array).cloned().unwrap_or_default();
        let f = files.iter().find(|f| f.get("primary").and_then(Value::as_bool) == Some(true)).or(files.first()).ok_or("That version has no file.")?;
        let sha1 = f.pointer("/hashes/sha1").and_then(Value::as_str).map(String::from);
        (text(f, "filename"), text(f, "url"), sha1, f.get("size").and_then(Value::as_u64), text(&newest, "id"), text(&newest, "version_number"))
    };
    let pack = root().join("cache").join("modpacks").join(safe_file(&file)?);
    let job = Job { url, path: pack.clone(), sha1, size };
    if key.is_none() && !pack_url_ok(&job.url) {
        return Err("This modpack downloads from a site packs may not use.".into());
    }
    progress(app, &instance, "Downloading the update", 0, 0);
    if !net::present(&job) {
        net::fetch(&job).await?;
    }
    let plan = read_plan(key.as_deref(), &pack).await?;
    if plan.mc.is_empty() {
        return Err("This modpack version doesn't say which Minecraft version it's for.".into());
    }
    progress(app, &instance, "Backing up worlds", 0, 0);
    let id = instance.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || crate::backups::auto(&id)).await;

    // Everything new is downloaded beside the game first. Until all of it is here, nothing in the instance changes.
    let game = game_dir(&instance)?;
    let fresh = new_files(&game);
    let mut jobs = Vec::new();
    let mut coming = Vec::new();
    let mut spare = HashMap::new();
    // Pack mods you removed stay out. One you updated yourself stays as you have it, unless the pack moves to another
    // Minecraft version: then your copy would no longer fit, and the pack's comes in its place.
    let same_game = { let now = load_instance(&instance)?; now.version == plan.mc && now.loader == plan.loader };
    let site = if key.is_some() { "curseforge" } else { "modrinth" };
    let ledger = load_ledger(&instance);
    let here = |rel: &str| game.join(rel).exists() || game.join(format!("{rel}.disabled")).exists();
    let lost: HashSet<&str> = o.files.iter().map(String::as_str).filter(|p| safe_rel(p).is_ok_and(|r| !here(r))).collect();
    let lost_projects: HashSet<&str> = lost.iter().filter_map(|p| o.projects.get(*p)).map(String::as_str).collect();
    let mut replaced: Vec<String> = Vec::new();
    for f in &plan.files {
        let rel = safe_rel(&f.path)?.to_string();
        let yours: Vec<String> = ledger
            .iter()
            .filter(|(_, x)| rel.starts_with("mods/") && !f.project.is_empty() && x.source == site && x.project == f.project)
            .map(|(file, _)| format!("mods/{file}"))
            .filter(|m| *m != rel && !o.files.contains(m) && here(m))
            .collect();
        if !yours.is_empty() && !same_game {
            replaced.extend(yours);
        } else if !yours.is_empty() || lost.contains(f.path.as_str()) || lost_projects.contains(f.project.as_str()) {
            continue;
        }
        spare.insert(fresh.join(&rel), f.spare.clone());
        let job = |path: PathBuf| Job { url: f.url.clone(), path, sha1: f.sha1.clone(), size: f.size };
        if !net::present(&job(game.join(&rel))) && !net::present(&job(game.join(format!("{rel}.disabled")))) {
            jobs.push(job(fresh.join(&rel)));
            coming.push(rel);
        }
    }
    let (app2, id2) = (app.clone(), instance.clone());
    if let Err(err) = get_files(jobs, &spare, move |done, total| progress(&app2, &id2, "Downloading the modpack", done, total)).await {
        clear_new(&fresh);
        return Err(err);
    }

    // Pack files you switched off: remembered by name and by which mod they are (a new version has a new name), so the
    // new copy is switched off too.
    let mut off: HashSet<String> = HashSet::new();
    let mut off_ids: HashSet<String> = HashSet::new();
    for rel in o.files.iter().chain(plan.files.iter().map(|f| &f.path)).filter_map(|p| safe_rel(p).ok()) {
        let disabled = game.join(format!("{rel}.disabled"));
        if disabled.exists() && !game.join(rel).exists() {
            off.insert(rel.to_string());
            off_ids.extend(crate::installed::mod_id(&disabled));
        }
    }
    let inside = override_mods(&pack, &plan.overrides);
    let new_paths: HashSet<&str> = plan.files.iter().map(|f| f.path.as_str()).chain(inside.iter().map(String::as_str)).collect();
    // Old files are moved aside, not deleted: if one step fails, everything goes back to how it was.
    let aside = new_files(&game);
    let mut moved: Vec<String> = Vec::new();
    let mut added: Vec<PathBuf> = Vec::new();
    let put = |from: &Path, to: &Path| -> std::io::Result<()> {
        if let Some(dir) = to.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::rename(from, to)
    };
    let swapped = (|| -> Result<(), String> {
        let gone = o.files.iter().filter(|p| !new_paths.contains(p.as_str())).filter_map(|p| safe_rel(p).ok()).chain(replaced.iter().map(String::as_str)).flat_map(|r| [r.to_string(), format!("{r}.disabled")]);
        for rel in gone.chain(coming.iter().cloned()) {
            if game.join(&rel).is_file() {
                put(&game.join(&rel), &aside.join(&rel)).map_err(|err| format!("Couldn't replace {rel} ({err}). Nothing was changed; close anything using it and try again."))?;
                moved.push(rel);
            }
        }
        for rel in &coming {
            let to = game.join(rel);
            put(&fresh.join(rel), &to).map_err(|err| format!("Couldn't put {rel} in place ({err}). Nothing was changed; try the update again."))?;
            added.push(to);
        }
        Ok(())
    })();
    if let Err(err) = swapped {
        for f in &added {
            let _ = std::fs::remove_file(f);
        }
        let mut back = true;
        for rel in &moved {
            back &= put(&aside.join(rel), &game.join(rel)).is_ok();
        }
        clear_new(&fresh);
        if back {
            clear_new(&aside);
        }
        return Err(err);
    }
    clear_new(&fresh);
    clear_new(&aside);
    let mut inst = load_instance(&instance)?;
    if plan.mc != inst.version || plan.loader != inst.loader || plan.loader_version != inst.loader_version {
        inst.version = plan.mc.clone();
        inst.loader = plan.loader.clone();
        inst.loader_version = plan.loader_version.clone();
        inst.profile = String::new(); // the next Play sets up the new game version
        crate::mc::save_instance(&inst)?;
    }
    unpack_overrides(&pack, &game, &plan.overrides, true)?;
    for rel in inside.iter().filter(|p| lost.contains(p.as_str())) {
        let _ = std::fs::remove_file(game.join(rel));
    }
    for rel in new_paths.iter().filter_map(|p| safe_rel(p).ok()) {
        let on = game.join(rel);
        let disabled = game.join(format!("{rel}.disabled"));
        if on.exists() && (off.contains(rel) || crate::installed::mod_id(&on).is_some_and(|id| off_ids.contains(&id))) {
            let _ = std::fs::remove_file(&disabled);
            let _ = std::fs::rename(&on, &disabled);
        }
    }
    record_pack(&instance, &o.source, &o.project, &new_id, &new_version, &plan, &pack);
    progress(app, &instance, "Ready", 0, 0);
    Ok(PackResult { instance: inst, skipped: plan.skipped })
}

#[cfg(test)]
mod tests {
    #[test]
    fn game_versions_in_a_line() {
        let line = |l: &[&str]| super::games_line(&l.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(line(&["1.21.11", "1.21.10", "1.21.9"]), "1.21.9 to 1.21.11");
        assert_eq!(line(&["1.20.1", "1.21", "1.21.1", "1.21.4"]), "1.20.1, 1.21 to 1.21.1, 1.21.4");
        assert_eq!(line(&["1.8.9", "1.12.2", "1.16.5", "1.18.2"]), "older ones, 1.12.2, 1.16.5, 1.18.2");
        assert_eq!(line(&["26.1", "26.2-pre1"]), "26.1");
        assert_eq!(line(&["25w14a"]), "25w14a");
        assert_eq!(line(&[]), "");
    }

    #[test]
    fn shared_packs_name_the_loader_alone() {
        assert_eq!(super::pack_build("1.20.1", "1.20.1-47.2.0"), "47.2.0");
        assert_eq!(super::pack_build("1.21.1", "21.1.77"), "21.1.77");
        assert_eq!(super::loader_build("forge", "1.20.1", "47.2.0"), "1.20.1-47.2.0");
    }

    #[test]
    fn packs_that_unpack_too_big_stop() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("ah-unpack-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pack = dir.join("p.mrpack");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&pack).unwrap());
        zip.start_file("overrides/config/a.txt", zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(&[0; 5000]).unwrap();
        zip.finish().unwrap();
        let folders = ["overrides".to_string()];
        assert!(super::unpack_up_to(&pack, &dir.join("small"), &folders, false, 4999).is_err());
        assert!(!dir.join("small/config/a.txt").exists());
        super::unpack_up_to(&pack, &dir.join("fits"), &folders, false, 5000).unwrap();
        assert_eq!(std::fs::metadata(dir.join("fits/config/a.txt")).unwrap().len(), 5000);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
