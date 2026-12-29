// Stardust: the store's currency, kept by the Anti Horizon service (cosmetics/service/src/stardust.js). It's earned
// with the daily reward and spent in the store on the website. The service decides what day it is and what a claim
// pays, never this PC.
use crate::cosmetics::call;
use reqwest::Method;
use serde_json::Value;

/// The balance, the seven days and whether today's reward is claimed.
#[tauri::command]
pub async fn stardust_get() -> Result<Value, String> {
    call(Method::GET, "/v1/stardust", None).await
}

/// Claims today's reward, once a day.
#[tauri::command]
pub async fn stardust_claim() -> Result<Value, String> {
    call(Method::POST, "/v1/stardust/daily", None).await
}

/// The New Year gift: once for each player, while the service offers it (January 1).
#[tauri::command]
pub async fn stardust_new_year() -> Result<Value, String> {
    call(Method::POST, "/v1/stardust/newyear", None).await
}

const STORE: &str = "https://anti-horizon.com/store/";

/// Opens the website's store in the browser, signed in as the selected account: the service hands out a code that
/// works once, for five minutes. `item` ("wings-phoenix") is what it opens on. Without an account, or when the service
/// can't be reached, the store opens signed out.
#[tauri::command]
pub async fn store_open(item: Option<String>) -> Result<(), String> {
    let item = item.filter(|i| !i.is_empty() && i.len() < 80 && i.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'));
    let code = call(Method::POST, "/v1/store/link", None).await.ok();
    let code = code.as_ref().and_then(|v| v["code"].as_str()).filter(|c| !c.is_empty() && c.bytes().all(|b| b.is_ascii_hexdigit()));
    let at = match (code, item) {
        (Some(code), Some(item)) => format!("#enter={code}&item={item}"),
        (Some(code), None) => format!("#enter={code}"),
        (None, Some(item)) => format!("#{item}"),
        (None, None) => String::new(),
    };
    crate::store::open_url(format!("{STORE}{at}"))
}
