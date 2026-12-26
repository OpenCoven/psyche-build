//! The document a browser pane's native view is showing.
//!
//! A page replaces itself whenever someone follows a link, submits a form or is
//! redirected. The view stays as it is; what changes is the document, and with it
//! the authority the app holds over that document. `on_page_load` retires that
//! authority the moment a new document commits. This module remembers which
//! document each view has committed, reads a view's address without the web view
//! library's abort on a view that has none, and gives a newly committed document
//! an authority of its own when the page asks for one.

use std::collections::HashMap;

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Manager, Url, Webview};

#[cfg(target_os = "macos")]
use objc2_web_kit::WKWebView;

use crate::browser_focus::{
    browser_focus_identity, install_browser_focus_identity, BrowserFocusIdentity,
};

/// Returned when a view has no address at all, which is the case until its first
/// document commits and after a first load that failed.
pub(crate) const BROWSER_DOCUMENT_UNAVAILABLE: &str = "browser document authority is unavailable";

/// The longest address a page may hand the app for a new tab.
const MAX_NEW_WINDOW_URL_BYTES: usize = 8 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
struct CommittedDocument {
    url: String,
    loading: bool,
}

static COMMITTED_DOCUMENTS: Lazy<Mutex<HashMap<String, CommittedDocument>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// A new document committed in the view: it is now what the view shows.
pub(crate) fn note_document_committed(label: &str, url: &str) {
    COMMITTED_DOCUMENTS.lock().insert(
        label.to_string(),
        CommittedDocument {
            url: url.to_string(),
            loading: true,
        },
    );
}

/// The committed document finished loading, at the address it has now.
pub(crate) fn note_document_finished(label: &str, url: &str) {
    if let Some(document) = COMMITTED_DOCUMENTS.lock().get_mut(label) {
        if !url.is_empty() {
            document.url = url.to_string();
        }
        document.loading = false;
    }
}

/// The document moved to another address within itself (a single-page app).
pub(crate) fn note_document_route(label: &str, url: &str) {
    if url.is_empty() {
        return;
    }
    if let Some(document) = COMMITTED_DOCUMENTS.lock().get_mut(label) {
        document.url = url.to_string();
    }
}

pub(crate) fn forget_document(label: &str) {
    COMMITTED_DOCUMENTS.lock().remove(label);
}

fn supported_document_url(url: &str) -> Result<(), String> {
    let parsed = Url::parse(url).map_err(|_| "browser document URL is unsupported".to_string())?;
    match parsed.scheme() {
        "http" | "https" => Ok(()),
        "about" if url == "about:blank" => Ok(()),
        _ => Err("browser document URL is unsupported".to_string()),
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AdoptedBrowserDocument {
    pub(crate) url: String,
    pub(crate) loading: bool,
}

/// The document an authority can be given to: the committed one. While the
/// committed document is still loading, or the view is already fetching its next
/// page, the address the view reports may name a page that hasn't arrived, so the
/// address recorded at commit is used.
fn adoptable_document(
    committed: Option<&CommittedDocument>,
    observed_url: Option<&str>,
    fetching: bool,
) -> Result<AdoptedBrowserDocument, String> {
    let committed = committed.ok_or_else(|| BROWSER_DOCUMENT_UNAVAILABLE.to_string())?;
    let url = match observed_url {
        Some(observed) if !committed.loading && !fetching && !observed.is_empty() => observed,
        _ => committed.url.as_str(),
    };
    supported_document_url(url)?;
    Ok(AdoptedBrowserDocument {
        url: url.to_string(),
        loading: committed.loading,
    })
}

/// Installs a new authority for the document the view has committed. Runs on the
/// main thread, where documents commit, so nothing can commit in between reading
/// the document and installing its authority.
fn adopt_observed_document(
    label: &str,
    generation: u64,
    navigation_token: &str,
    observed_url: Option<&str>,
    fetching: bool,
) -> Result<AdoptedBrowserDocument, String> {
    if crate::BROWSER_NAVIGATION_WAITERS.lock().contains_key(label) {
        return Err("browser navigation is in progress".to_string());
    }
    if browser_focus_identity(label).is_some_and(|current| current.generation >= generation) {
        return Err("browser document authority is newer than this request".to_string());
    }
    let document = adoptable_document(
        COMMITTED_DOCUMENTS.lock().get(label),
        observed_url,
        fetching,
    )?;
    install_browser_focus_identity(
        label.to_string(),
        BrowserFocusIdentity {
            generation,
            navigation_token: navigation_token.to_string(),
            document_url: document.url.clone(),
        },
    );
    Ok(document)
}

#[cfg(target_os = "macos")]
fn observe_platform_document(platform: tauri::webview::PlatformWebview) -> (Option<String>, bool) {
    let view = unsafe { &*(platform.inner().cast::<WKWebView>()) };
    let url = unsafe { view.URL() }
        .and_then(|url| url.absoluteString())
        .map(|url| url.to_string());
    (url, unsafe { view.isLoading() })
}

#[cfg(not(target_os = "macos"))]
fn observe_platform_document(_platform: tauri::webview::PlatformWebview) -> (Option<String>, bool) {
    (None, false)
}

pub(crate) async fn adopt_browser_document(
    webview: &Webview,
    label: &str,
    generation: u64,
    navigation_token: &str,
) -> Result<AdoptedBrowserDocument, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let adopted_label = label.to_string();
    let adopted_token = navigation_token.to_string();
    webview
        .with_webview(move |platform| {
            let (observed_url, fetching) = observe_platform_document(platform);
            let _ = sender.send(adopt_observed_document(
                &adopted_label,
                generation,
                &adopted_token,
                observed_url.as_deref(),
                fetching,
            ));
        })
        .map_err(|error| error.to_string())?;
    let document = receiver
        .await
        .map_err(|_| "browser document adoption was cancelled".to_string())??;
    // The page reported its title before it had an authority to report under.
    let _ = webview.eval(crate::browser_title_initialization_script());
    Ok(document)
}

/// Gives the document a page navigated to by itself its own authority. The page
/// calls this after it has revoked what agents held for the previous document.
#[tauri::command]
pub(crate) async fn browser_adopt_document(
    webview: Webview,
    app: AppHandle,
    label: Option<String>,
    generation: u64,
    navigation_token: String,
) -> Result<AdoptedBrowserDocument, String> {
    crate::ensure_trusted_browser_caller(webview.label())?;
    if generation == 0 {
        return Err("browser navigation generation is invalid".to_string());
    }
    if navigation_token.is_empty() || navigation_token.len() > 128 {
        return Err("browser navigation token is invalid".to_string());
    }
    let label = crate::safe_browser_label(label);
    let browser = app
        .get_webview(&label)
        .ok_or_else(|| "browser webview missing".to_string())?;
    adopt_browser_document(&browser, &label, generation, &navigation_token).await
}

/// The address of the document in a browser view. The web view library reads it
/// with an unwrap and aborts the whole app when a view has none, so on macOS it
/// is read here instead.
pub(crate) fn browser_view_url(webview: &Webview) -> Result<Url, String> {
    #[cfg(target_os = "macos")]
    {
        let (sender, receiver) = std::sync::mpsc::channel();
        webview
            .with_webview(move |platform| {
                let (url, _fetching) = observe_platform_document(platform);
                let _ = sender.send(url);
            })
            .map_err(|error| error.to_string())?;
        let url = receiver
            .recv()
            .ok()
            .flatten()
            .filter(|url| !url.is_empty())
            .ok_or_else(|| BROWSER_DOCUMENT_UNAVAILABLE.to_string())?;
        Url::parse(&url).map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        webview.url().map_err(|error| error.to_string())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserNewWindowRequest {
    pub(crate) label: String,
    pub(crate) url: String,
}

/// A page asked for a new window: a link with `target="_blank"` or `window.open`.
/// The pane opens web pages as tabs; nothing else leaves the page.
pub(crate) fn new_window_request(label: &str, url: &Url) -> Option<BrowserNewWindowRequest> {
    if !matches!(url.scheme(), "http" | "https") || url.as_str().len() > MAX_NEW_WINDOW_URL_BYTES {
        return None;
    }
    Some(BrowserNewWindowRequest {
        label: label.to_string(),
        url: url.to_string(),
    })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserLoadFailure {
    pub(crate) label: String,
    pub(crate) message: String,
}

/// What a person is told when a page could not be opened. Only the system's
/// description is used, never the address or anything from the page.
pub(crate) fn load_failure_message(domain: &str, code: isize, description: &str) -> String {
    match (domain, code) {
        ("WebKitErrorDomain", 102) => {
            "That link is a download, and the browser pane doesn't download files.".to_string()
        }
        ("WebKitErrorDomain", 101) => {
            "That link opens another app, which the browser pane can't do.".to_string()
        }
        _ => {
            let description = description.trim();
            if description.is_empty() {
                "The page couldn't be opened.".to_string()
            } else {
                description.chars().take(200).collect()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser_focus::retire_browser_focus_label;

    fn committed(url: &str, loading: bool) -> CommittedDocument {
        CommittedDocument {
            url: url.to_string(),
            loading,
        }
    }

    #[test]
    fn a_settled_document_is_adopted_at_the_address_it_shows_now() {
        assert_eq!(
            adoptable_document(
                Some(&committed("https://a.example/", false)),
                Some("https://a.example/inbox"),
                false,
            ),
            Ok(AdoptedBrowserDocument {
                url: "https://a.example/inbox".to_string(),
                loading: false,
            })
        );
    }

    #[test]
    fn a_page_still_arriving_is_adopted_at_its_committed_address() {
        // Loading: what the view reports may already be the next page.
        assert_eq!(
            adoptable_document(
                Some(&committed("https://a.example/", true)),
                Some("https://b.example/"),
                true,
            ),
            Ok(AdoptedBrowserDocument {
                url: "https://a.example/".to_string(),
                loading: true,
            })
        );
        // Settled, but already fetching a new page.
        assert_eq!(
            adoptable_document(
                Some(&committed("https://a.example/", false)),
                Some("https://b.example/"),
                true,
            )
            .unwrap()
            .url,
            "https://a.example/"
        );
    }

    #[test]
    fn only_web_pages_and_a_blank_page_can_be_adopted() {
        assert_eq!(
            adoptable_document(None, Some("https://a.example/"), false),
            Err(BROWSER_DOCUMENT_UNAVAILABLE.to_string())
        );
        for url in [
            "file:///etc/passwd",
            "data:text/html,hi",
            "blob:https://a.example/1",
            "about:srcdoc",
            "javascript:alert(1)",
        ] {
            assert!(
                adoptable_document(Some(&committed(url, false)), None, false).is_err(),
                "{url}"
            );
        }
        assert!(adoptable_document(Some(&committed("about:blank", false)), None, false).is_ok());
    }

    #[test]
    fn adoption_installs_a_fresh_authority_and_never_an_older_one() {
        let label = "psyche-browser-adoption-authority";
        note_document_committed(label, "https://new.example/");
        assert_eq!(
            adopt_observed_document(label, 7, "fresh", Some("https://ignored.example/"), true),
            Ok(AdoptedBrowserDocument {
                url: "https://new.example/".to_string(),
                loading: true,
            })
        );
        assert_eq!(
            browser_focus_identity(label),
            Some(BrowserFocusIdentity {
                generation: 7,
                navigation_token: "fresh".to_string(),
                document_url: "https://new.example/".to_string(),
            })
        );
        assert!(adopt_observed_document(label, 7, "again", None, false).is_err());
        assert!(adopt_observed_document(label, 6, "older", None, false).is_err());
        assert_eq!(
            browser_focus_identity(label).unwrap().navigation_token,
            "fresh"
        );

        note_document_finished(label, "https://new.example/home");
        assert_eq!(
            adopt_observed_document(label, 8, "settled", Some("https://new.example/home"), false),
            Ok(AdoptedBrowserDocument {
                url: "https://new.example/home".to_string(),
                loading: false,
            })
        );
        retire_browser_focus_label(label);
        forget_document(label);
        assert!(adopt_observed_document(label, 9, "gone", None, false).is_err());
        assert_eq!(browser_focus_identity(label), None);
    }

    #[test]
    fn adoption_waits_for_a_navigation_the_app_started() {
        let label = "psyche-browser-adoption-during-navigation";
        note_document_committed(label, "https://a.example/");
        let (completion, _receiver) = tokio::sync::oneshot::channel();
        crate::BROWSER_NAVIGATION_WAITERS.lock().insert(
            label.to_string(),
            crate::BrowserNavigationWaiter {
                generation: 3,
                token: "controlled".to_string(),
                requested_url: "https://b.example/".to_string(),
                native_view: None,
                navigation_identity: None,
                committed: false,
                completion: Some(completion),
            },
        );
        assert_eq!(
            adopt_observed_document(label, 4, "page", None, false),
            Err("browser navigation is in progress".to_string())
        );
        assert_eq!(browser_focus_identity(label), None);
        crate::BROWSER_NAVIGATION_WAITERS.lock().remove(label);
        forget_document(label);
    }

    #[test]
    fn a_route_inside_the_page_moves_the_committed_address() {
        let label = "psyche-browser-adoption-route";
        note_document_route(label, "https://ignored.example/");
        assert!(adoptable_document(COMMITTED_DOCUMENTS.lock().get(label), None, false).is_err());
        note_document_committed(label, "https://a.example/");
        note_document_finished(label, "");
        note_document_route(label, "https://a.example/settings");
        assert_eq!(
            adoptable_document(COMMITTED_DOCUMENTS.lock().get(label), None, false)
                .unwrap()
                .url,
            "https://a.example/settings"
        );
        forget_document(label);
    }

    #[test]
    fn new_windows_open_only_web_pages() {
        let request = |url: &str| new_window_request("psyche-browser-a", &Url::parse(url).unwrap());
        assert_eq!(
            request("https://a.example/next?x=1"),
            Some(BrowserNewWindowRequest {
                label: "psyche-browser-a".to_string(),
                url: "https://a.example/next?x=1".to_string(),
            })
        );
        assert!(request("http://localhost:3000/").is_some());
        for url in [
            "about:blank",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "mailto:someone@example.com",
            "zoommtg://join",
        ] {
            assert_eq!(request(url), None, "{url}");
        }
        let long = format!("https://a.example/{}", "x".repeat(MAX_NEW_WINDOW_URL_BYTES));
        assert_eq!(request(&long), None);
    }

    #[test]
    fn load_failures_say_what_happened_without_the_address() {
        assert_eq!(
            load_failure_message(
                "NSURLErrorDomain",
                -1003,
                "A server with the specified hostname could not be found."
            ),
            "A server with the specified hostname could not be found."
        );
        assert_eq!(
            load_failure_message("WebKitErrorDomain", 102, "Frame load interrupted"),
            "That link is a download, and the browser pane doesn't download files."
        );
        assert_eq!(
            load_failure_message("NSURLErrorDomain", -1, "  "),
            "The page couldn't be opened."
        );
        assert_eq!(
            load_failure_message("X", 1, &"y".repeat(500))
                .chars()
                .count(),
            200
        );
    }
}
