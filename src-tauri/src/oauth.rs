use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;
use tokio::task::{AbortHandle, JoinSet};

#[derive(Serialize)]
pub struct OAuthResult {
    pub code: String,
    pub state: String,
}

/// Binds to a localhost port for OAuth callback. Tries the given port first,
/// falls back to nearby ports if taken.
#[tauri::command]
pub async fn start_oauth_server(port: u16, state: String) -> Result<OAuthResult, String> {
    // Try the requested port, then a few alternatives
    let mut listener = None;
    for p in [port, port + 1, port + 2, port + 3] {
        match TcpListener::bind(format!("127.0.0.1:{}", p)).await {
            Ok(l) => {
                listener = Some(l);
                break;
            }
            Err(_) => continue,
        }
    }

    let listener = listener.ok_or("Failed to bind to any port")?;
    let actual_port = listener
        .local_addr()
        .map_err(|e| format!("Failed to get addr: {}", e))?
        .port();

    log::info!("OAuth callback server listening on port {}", actual_port);

    // Wait for exactly one connection (the redirect from Google) with 5-minute timeout
    let (mut stream, _) = tokio::time::timeout(
        Duration::from_secs(300),
        listener.accept(),
    )
    .await
    .map_err(|_| "OAuth timed out — please try again".to_string())?
    .map_err(|e| format!("Failed to accept: {}", e))?;

    // Read the HTTP request
    let mut buf = vec![0u8; 4096];
    let n = stream
        .read(&mut buf)
        .await
        .map_err(|e| format!("Failed to read: {}", e))?;
    let request = String::from_utf8_lossy(&buf[..n]);

    // Extract query string from GET request line
    let (code, returned_state) = parse_auth_code_and_state(&request)?;

    // Validate state parameter (CSRF protection)
    if returned_state != state {
        return Err("OAuth state mismatch — possible CSRF attack".to_string());
    }

    // Send a success response to the browser
    let html = r#"<!DOCTYPE html>
<html>
<head><title>Velo Fedmor</title></head>
<body style="font-family: -apple-system, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #0f172a; color: #e2e8f0;">
<div style="text-align: center;">
<h1 style="margin-bottom: 8px;">Account Connected!</h1>
<p style="opacity: 0.7;">You can close this tab and return to Velo Fedmor.</p>
</div>
</body>
</html>"#;

    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nConnection: close\r\n\r\n{}",
        html.len(),
        html
    );

    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.flush().await;

    drop(listener);

    Ok(OAuthResult { code, state: returned_state })
}

fn parse_auth_code_and_state(request: &str) -> Result<(String, String), String> {
    let first_line = request.lines().next().ok_or("Empty request")?;

    let path = first_line
        .split_whitespace()
        .nth(1)
        .ok_or("No path in request")?;

    if path.contains("error=") {
        let params = parse_query_string(path);
        let error = params.get("error").cloned().unwrap_or_default();
        return Err(format!("OAuth error: {}", error));
    }

    let params = parse_query_string(path);
    let code = params
        .get("code")
        .cloned()
        .ok_or_else(|| "No auth code in redirect".to_string())?;
    let state = params
        .get("state")
        .cloned()
        .ok_or_else(|| "No state in redirect".to_string())?;
    Ok((code, state))
}

fn parse_query_string(path: &str) -> HashMap<String, String> {
    let mut params = HashMap::new();
    if let Some(query) = path.split('?').nth(1) {
        for pair in query.split('&') {
            let mut kv = pair.splitn(2, '=');
            if let (Some(key), Some(value)) = (kv.next(), kv.next()) {
                params.insert(key.to_string(), percent_decode(value));
            }
        }
    }
    params
}

#[derive(Serialize, Deserialize)]
pub struct TokenExchangeResult {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: u64,
    pub token_type: String,
    pub scope: Option<String>,
    pub id_token: Option<String>,
}

/// Exchange an OAuth authorization code for tokens via Rust HTTP client (avoids CORS).
#[tauri::command]
pub async fn oauth_exchange_token(
    token_url: String,
    code: String,
    client_id: String,
    redirect_uri: String,
    code_verifier: Option<String>,
    client_secret: Option<String>,
    scope: Option<String>,
) -> Result<TokenExchangeResult, String> {
    let mut params = vec![
        ("code", code),
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("grant_type", "authorization_code".to_string()),
    ];
    if let Some(verifier) = code_verifier {
        params.push(("code_verifier", verifier));
    }
    if let Some(secret) = client_secret {
        if !secret.is_empty() {
            params.push(("client_secret", secret));
        }
    }
    if let Some(s) = scope {
        params.push(("scope", s));
    }

    let client = reqwest::Client::new();
    let response = client
        .post(&token_url)
        .form(&params)
        .send()
        .await
        .map_err(|e| format!("Token exchange request failed: {}", e))?;

    if !response.status().is_success() {
        let error = response
            .text()
            .await
            .unwrap_or_else(|_| "Unknown error".to_string());
        return Err(format!("Token exchange failed: {}", error));
    }

    response
        .json::<TokenExchangeResult>()
        .await
        .map_err(|e| format!("Failed to parse token response: {}", e))
}

/// Refresh an OAuth token via Rust HTTP client (avoids CORS).
#[tauri::command]
pub async fn oauth_refresh_token(
    token_url: String,
    refresh_token: String,
    client_id: String,
    client_secret: Option<String>,
    scope: Option<String>,
) -> Result<TokenExchangeResult, String> {
    let mut params = vec![
        ("refresh_token", refresh_token),
        ("client_id", client_id),
        ("grant_type", "refresh_token".to_string()),
    ];
    if let Some(secret) = client_secret {
        if !secret.is_empty() {
            params.push(("client_secret", secret));
        }
    }
    if let Some(s) = scope {
        params.push(("scope", s));
    }

    let client = reqwest::Client::new();
    let response = client
        .post(&token_url)
        .form(&params)
        .send()
        .await
        .map_err(|e| format!("Token refresh request failed: {}", e))?;

    if !response.status().is_success() {
        let error = response
            .text()
            .await
            .unwrap_or_else(|_| "Unknown error".to_string());
        return Err(format!("Token refresh failed: {}", error));
    }

    response
        .json::<TokenExchangeResult>()
        .await
        .map_err(|e| format!("Failed to parse token response: {}", e))
}

// ---------------------------------------------------------------------------
// Loopback listener for sign-in flows that need to know the port that was
// bound, a fixed callback path and every parameter of the callback (Sign in
// with ChatGPT). The commands above keep serving Gmail and Microsoft as they are.
// ---------------------------------------------------------------------------

const NO_FREE_PORT: &str =
    "Nessuna porta libera per completare l'accesso. Chiudi i programmi che le stanno usando e riprova.";
const NOT_LISTENING: &str = "L'accesso non è più in attesa su questa porta. Riprova.";
const SIGN_IN_CANCELLED: &str = "Accesso annullato.";
const SIGN_IN_TIMED_OUT: &str = "Tempo scaduto: l'accesso non è stato completato. Riprova.";

/// How long a connection may take to send its request before it is dropped.
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_REQUEST_HEAD: usize = 16 * 1024;
const MAX_WAIT_SECS: u64 = 900;
/// How long the browser has to follow the redirect to the page without parameters.
const LANDING_WAIT: Duration = Duration::from_secs(5);
/// Connections read at the same time: far more than a browser opens to one address.
const MAX_OPEN_CONNECTIONS: usize = 16;

struct PendingListener {
    /// Taken by the wait; `None` while one is running.
    listener: Option<TcpListener>,
    path: String,
    cancel: Arc<Notify>,
}

/// The loopback listeners opened by `oauth_listen`, by the port they are bound to.
#[derive(Default)]
pub struct OAuthListeners {
    pending: Mutex<HashMap<u16, PendingListener>>,
}

impl OAuthListeners {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<u16, PendingListener>> {
        // A panic while the map was held leaves it usable: it only maps ports to sockets.
        self.pending.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// What a request received by the listener is, for a wait on `path` with `state`.
#[derive(Debug, PartialEq)]
enum CallbackMatch {
    /// Not the callback (a favicon, a probe, another method): answered 404.
    NotFound,
    /// The callback path, but not from this sign-in attempt.
    WrongState,
    /// The callback of this attempt, with every query parameter.
    Matched(HashMap<String, String>),
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Decodes one `application/x-www-form-urlencoded` name or value.
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                match (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) {
                    (Some(high), Some(low)) => {
                        out.push(high * 16 + low);
                        i += 3;
                        continue;
                    }
                    _ => out.push(b'%'),
                }
            }
            b'+' => out.push(b' '),
            other => out.push(other),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Method, path and query parameters of the request line of an HTTP request.
/// When a parameter is repeated the first one counts.
fn parse_request_line(request: &str) -> Option<(String, String, HashMap<String, String>)> {
    let mut parts = request.lines().next()?.split_whitespace();
    let method = parts.next()?;
    let target = parts.next()?;
    if !parts.next()?.starts_with("HTTP/") {
        return None;
    }

    // Origin form (`/path?query`) is what browsers send. Only a target that
    // does not start with a slash can be in absolute form: a query may carry
    // "://" as it is (an address given as a parameter), and that is no scheme.
    let target = if target.starts_with('/') {
        target
    } else {
        let (_, rest) = target.split_once("://")?;
        rest.find('/').map(|slash| &rest[slash..])?
    };
    let target = target.split('#').next().unwrap_or(target);
    let (path, query) = target.split_once('?').unwrap_or((target, ""));

    let mut params = HashMap::new();
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        params
            .entry(percent_decode(name))
            .or_insert_with(|| percent_decode(value));
    }
    Some((method.to_string(), path.to_string(), params))
}

/// Compares without stopping at the first different byte.
fn same_secret(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn match_callback(request: &str, path: &str, state: &str) -> CallbackMatch {
    let Some((method, request_path, params)) = parse_request_line(request) else {
        return CallbackMatch::NotFound;
    };
    // Only the port may differ from the registered address: the path is compared as it is.
    if method != "GET" || request_path != path {
        return CallbackMatch::NotFound;
    }
    match params.get("state") {
        Some(returned) if !state.is_empty() && same_secret(returned, state) => CallbackMatch::Matched(params),
        _ => CallbackMatch::WrongState,
    }
}

/// True for the request the browser makes after the callback was answered
/// with a redirect: the callback path again, this time without parameters.
fn is_landing_request(request: &str, path: &str) -> bool {
    matches!(
        parse_request_line(request),
        Some((method, request_path, params)) if method == "GET" && request_path == path && params.is_empty()
    )
}

fn callback_page(title: &str, text: &str) -> String {
    format!(
        r#"<!DOCTYPE html>
<html lang="it">
<head><meta charset="utf-8"><title>Velo Fedmor</title></head>
<body style="font-family: -apple-system, 'Segoe UI', sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #0f172a; color: #e2e8f0;">
<div style="text-align: center; max-width: 28rem; padding: 0 1rem;">
<h1 style="margin-bottom: 8px; font-size: 1.5rem;">{title}</h1>
<p style="opacity: 0.7;">{text}</p>
</div>
</body>
</html>"#
    )
}

async fn respond(stream: &mut TcpStream, status: &str, html: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\nConnection: close\r\n\r\n{html}",
        html.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

/// Sends the browser to `location` on this same listener.
async fn redirect(stream: &mut TcpStream, location: &str) {
    let response = format!(
        "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n"
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

/// The request up to the end of its headers, or what arrived before the time ran out.
async fn read_request_head(stream: &mut TcpStream) -> String {
    let mut head = Vec::new();
    let mut buf = [0u8; 2048];
    let read = async {
        while head.len() < MAX_REQUEST_HEAD && !head.windows(4).any(|w| w == b"\r\n\r\n") {
            match stream.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => head.extend_from_slice(&buf[..n]),
            }
        }
    };
    let _ = tokio::time::timeout(REQUEST_READ_TIMEOUT, read).await;
    String::from_utf8_lossy(&head).into_owned()
}

async fn listen_on(listeners: &OAuthListeners, ports: &[u16], path: &str) -> Result<u16, String> {
    // The path is also where the browser is sent back to (see `redirect`): it
    // must be a plain path of this listener, and nothing that could name another host.
    let plain = path.starts_with('/')
        && !path.starts_with("//")
        && path.bytes().all(|byte| byte.is_ascii_graphic() && !matches!(byte, b'?' | b'#' | b'\\'));
    if !plain {
        return Err("Indirizzo di ritorno non valido.".to_string());
    }
    for &port in ports {
        let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await else {
            continue;
        };
        let Ok(bound) = listener.local_addr().map(|addr| addr.port()) else {
            continue;
        };
        listeners.lock().insert(
            bound,
            PendingListener {
                listener: Some(listener),
                path: path.to_string(),
                cancel: Arc::new(Notify::new()),
            },
        );
        log::info!("OAuth callback listener ready on port {}", bound);
        return Ok(bound);
    }
    Err(NO_FREE_PORT.to_string())
}

async fn wait_for_callback(
    listeners: &OAuthListeners,
    port: u16,
    state: &str,
    timeout: Duration,
    landing_wait: Duration,
) -> Result<HashMap<String, String>, String> {
    let (listener, path, cancel) = {
        let mut pending = listeners.lock();
        let entry = pending.get_mut(&port).ok_or(NOT_LISTENING)?;
        let listener = entry.listener.take().ok_or(NOT_LISTENING)?;
        (listener, entry.path.clone(), entry.cancel.clone())
    };

    // Every connection is read on its own, so one that says nothing (browsers
    // open spare ones) keeps neither the callback nor a cancellation waiting.
    let mut reads: JoinSet<(TcpStream, String)> = JoinSet::new();
    // The connections being read, the oldest first.
    let mut open: VecDeque<AbortHandle> = VecDeque::new();
    // The parameters of this attempt's callback, once it has arrived: what is
    // left to do then is to show the browser its page.
    let mut arrived: Option<HashMap<String, String>> = None;
    let mut give_up_at = tokio::time::Instant::now() + timeout;

    let outcome = loop {
        tokio::select! {
            _ = cancel.notified() => break Err(SIGN_IN_CANCELLED.to_string()),
            _ = tokio::time::sleep_until(give_up_at) => {
                // A browser that never asked for the page does not undo a callback that did arrive.
                break arrived.take().ok_or_else(|| SIGN_IN_TIMED_OUT.to_string());
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((mut stream, _)) => {
                        open.retain(|read| !read.is_finished());
                        // Too many at once: the one that has been silent the longest gives way.
                        // Turning the new one away would let sixteen idle connections shut out the callback.
                        if open.len() >= MAX_OPEN_CONNECTIONS {
                            if let Some(oldest) = open.pop_front() {
                                oldest.abort();
                            }
                        }
                        open.push_back(reads.spawn(async move {
                            let request = read_request_head(&mut stream).await;
                            (stream, request)
                        }));
                    }
                    Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                }
            }
            Some(read) = reads.join_next() => {
                let Ok((mut stream, request)) = read else {
                    continue;
                };
                // A connection opened ahead of time by the browser sent nothing: no answer is due.
                if request.is_empty() {
                    continue;
                }
                match match_callback(&request, &path, state) {
                    CallbackMatch::Matched(params) => {
                        // Answered with a redirect to the same path without its query, so
                        // that the one-time code stays neither in the address bar nor in
                        // the list of visited pages.
                        redirect(&mut stream, &path).await;
                        if arrived.is_none() {
                            arrived = Some(params);
                            give_up_at = tokio::time::Instant::now() + landing_wait;
                        }
                    }
                    _ if arrived.is_some() && is_landing_request(&request, &path) => {
                        let failed = arrived.as_ref().is_some_and(|params| params.contains_key("error"));
                        let page = if failed {
                            callback_page(
                                "Accesso non completato",
                                "Puoi chiudere questa scheda e tornare a Velo Fedmor.",
                            )
                        } else {
                            callback_page(
                                "Ci siamo quasi",
                                "Puoi chiudere questa scheda e tornare a Velo Fedmor: l'accesso si completa lì.",
                            )
                        };
                        respond(&mut stream, "200 OK", &page).await;
                        break arrived.take().ok_or_else(|| SIGN_IN_TIMED_OUT.to_string());
                    }
                    CallbackMatch::WrongState => {
                        respond(
                            &mut stream,
                            "400 Bad Request",
                            &callback_page(
                                "Accesso non riconosciuto",
                                "Questa pagina non viene dall'accesso che hai avviato. Torna a Velo Fedmor e riprova.",
                            ),
                        )
                        .await;
                    }
                    CallbackMatch::NotFound => {
                        respond(&mut stream, "404 Not Found", &callback_page("Pagina non trovata", "Qui non c'è niente da vedere.")).await;
                    }
                }
            }
        }
    };

    listeners.lock().remove(&port);
    outcome
}

fn cancel_listener(listeners: &OAuthListeners, port: u16) {
    let mut pending = listeners.lock();
    let Some(entry) = pending.get(&port) else {
        return;
    };
    if entry.listener.is_some() {
        // Nobody is waiting on it: dropping the entry closes the socket.
        pending.remove(&port);
    } else {
        entry.cancel.notify_one();
    }
}

/// Binds `127.0.0.1` on the first free port of `ports` (0 lets the system
/// choose) and keeps the listener until `oauth_wait` or `oauth_cancel`.
/// Returns the port that was bound.
#[tauri::command]
pub async fn oauth_listen(
    listeners: tauri::State<'_, OAuthListeners>,
    ports: Vec<u16>,
    path: String,
) -> Result<u16, String> {
    listen_on(&listeners, &ports, &path).await
}

/// Serves the listener on `port` until a request arrives on its path with the
/// right `state`, and returns every query parameter of that request (an
/// `error` parameter included: the caller decides what it means). Anything
/// else is answered and does not end the wait. The callback itself is
/// answered with a redirect to its own path without the query, and the page
/// is shown there, so the one-time code does not stay in the browser. The
/// listener is closed when this returns, also on time-out and on `oauth_cancel`.
#[tauri::command]
pub async fn oauth_wait(
    listeners: tauri::State<'_, OAuthListeners>,
    port: u16,
    state: String,
    timeout_secs: u64,
) -> Result<HashMap<String, String>, String> {
    let timeout = Duration::from_secs(timeout_secs.clamp(1, MAX_WAIT_SECS));
    wait_for_callback(&listeners, port, &state, timeout, LANDING_WAIT).await
}

/// Closes the listener on `port`, ending a wait in progress.
#[tauri::command]
pub async fn oauth_cancel(listeners: tauri::State<'_, OAuthListeners>, port: u16) -> Result<(), String> {
    cancel_listener(&listeners, port);
    Ok(())
}

/// Token endpoints are reached over TLS; plain HTTP only on this computer.
fn is_allowed_form_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    match parsed.scheme() {
        "https" => parsed.host_str().is_some(),
        "http" => matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")),
        _ => false,
    }
}

/// What the endpoint answered: JSON as it is, nothing as null, anything else as (shortened) text.
fn parse_form_response(text: &str) -> serde_json::Value {
    if text.trim().is_empty() {
        return serde_json::Value::Null;
    }
    serde_json::from_str(text)
        .unwrap_or_else(|_| serde_json::Value::String(text.chars().take(500).collect()))
}

/// Posts a form to an OAuth endpoint (token, revocation) and returns
/// `{ "status": <HTTP status>, "body": <the answer> }` whatever the status,
/// so the caller can read the error code the server gave. Fails only when
/// no answer arrived.
#[tauri::command]
pub async fn oauth_post_form(
    url: String,
    fields: HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    if !is_allowed_form_url(&url) {
        return Err("Indirizzo del servizio di accesso non valido.".to_string());
    }
    const UNREACHABLE: &str = "Non riesco a raggiungere il servizio di accesso. Controlla la connessione e riprova.";

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| UNREACHABLE.to_string())?;
    let response = client
        .post(&url)
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&fields)
        .send()
        .await
        .map_err(|e| {
            log::warn!("OAuth form post failed: {}", e.without_url());
            UNREACHABLE.to_string()
        })?;

    let status = response.status().as_u16();
    let text = response.text().await.map_err(|_| UNREACHABLE.to_string())?;
    Ok(serde_json::json!({ "status": status, "body": parse_form_response(&text) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CALLBACK: &str = "/auth/callback";

    fn get(target: &str) -> String {
        format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1:1455\r\nAccept: text/html\r\n\r\n")
    }

    /// Sends one request to the listener and returns the whole answer.
    async fn request(port: u16, raw: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(raw.as_bytes()).await.unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).await.unwrap();
        answer
    }

    /// What a browser does with the callback: asks for it, is sent to the same
    /// path without parameters, and asks for that. Returns both answers.
    async fn visit(port: u16, target: &str) -> (String, String) {
        let redirected = request(port, &get(target)).await;
        let page = request(port, &get(CALLBACK)).await;
        (redirected, page)
    }

    const WAIT: Duration = Duration::from_secs(20);
    const LANDING: Duration = Duration::from_secs(10);

    #[test]
    fn decodes_percent_escapes_and_plus() {
        assert_eq!(percent_decode("a%20b+c"), "a b c");
        assert_eq!(percent_decode("user%40example.com"), "user@example.com");
        // an escape at the very end of the value
        assert_eq!(percent_decode("abc%3D"), "abc=");
        assert_eq!(percent_decode("citt%C3%A0"), "città");
        // what is not an escape stays as it is, without panicking on a cut one
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%4"), "%4");
        assert_eq!(percent_decode("%zz%aé"), "%zz%aé");
    }

    #[test]
    fn parses_method_path_and_every_query_parameter() {
        let request = get(
            "/auth/callback?code=ac_1%2F2&scope=chatgpt.tokens.use.direct+email+openid&state=st-1&client_id=oaiapp_abc",
        );
        let (method, path, params) = parse_request_line(&request).unwrap();
        assert_eq!(method, "GET");
        assert_eq!(path, "/auth/callback");
        assert_eq!(params.len(), 4);
        assert_eq!(params["code"], "ac_1/2");
        assert_eq!(params["scope"], "chatgpt.tokens.use.direct email openid");
        assert_eq!(params["state"], "st-1");
        assert_eq!(params["client_id"], "oaiapp_abc");
    }

    #[test]
    fn parses_targets_without_query_with_empty_values_and_in_absolute_form() {
        let (_, path, params) = parse_request_line(&get("/favicon.ico")).unwrap();
        assert_eq!(path, "/favicon.ico");
        assert!(params.is_empty());

        let (_, _, params) = parse_request_line(&get("/auth/callback?flag&empty=&x=1#frag")).unwrap();
        assert_eq!(params["flag"], "");
        assert_eq!(params["empty"], "");
        assert_eq!(params["x"], "1");

        let (_, path, params) =
            parse_request_line(&get("http://127.0.0.1:1455/auth/callback?state=s")).unwrap();
        assert_eq!(path, "/auth/callback");
        assert_eq!(params["state"], "s");
    }

    // RFC 3986 lets a query carry ':' and '/' as they are, so a server may
    // append an address (`iss`, `error_uri`) without encoding it.
    #[test]
    fn an_address_inside_the_query_is_not_taken_for_an_absolute_target() {
        let (_, path, params) =
            parse_request_line(&get("/auth/callback?code=c&state=good&iss=https://auth.openai.com")).unwrap();
        assert_eq!(path, "/auth/callback");
        assert_eq!(params["code"], "c");
        assert_eq!(params["iss"], "https://auth.openai.com");

        let matched = match_callback(
            &get("/auth/callback?code=c&state=good&iss=https://auth.openai.com"),
            CALLBACK,
            "good",
        );
        assert!(matches!(matched, CallbackMatch::Matched(ref p) if p["code"] == "c" && p["iss"] == "https://auth.openai.com"));

        let refused = match_callback(
            &get("/auth/callback?error=access_denied&error_uri=https://help.openai.com/x&state=good"),
            CALLBACK,
            "good",
        );
        assert!(matches!(refused, CallbackMatch::Matched(ref p) if p["error"] == "access_denied" && p["error_uri"] == "https://help.openai.com/x"));

        // The absolute form may carry one too.
        let (_, path, params) =
            parse_request_line(&get("http://127.0.0.1:1455/auth/callback?state=s&iss=https://auth.openai.com")).unwrap();
        assert_eq!(path, "/auth/callback");
        assert_eq!(params["iss"], "https://auth.openai.com");
    }

    #[test]
    fn another_path_cannot_pass_for_the_callback_through_its_query() {
        let request = get("/x?u=://h/auth/callback?state=good&code=evil");
        let (_, path, _) = parse_request_line(&request).unwrap();
        assert_eq!(path, "/x");
        assert_eq!(match_callback(&request, CALLBACK, "good"), CallbackMatch::NotFound);
    }

    #[test]
    fn tells_the_request_for_the_page_from_the_callback_itself() {
        assert!(is_landing_request(&get("/auth/callback"), CALLBACK));
        assert!(!is_landing_request(&get("/auth/callback?code=c&state=s"), CALLBACK));
        assert!(!is_landing_request(&get("/auth/callback?x"), CALLBACK));
        assert!(!is_landing_request(&get("/favicon.ico"), CALLBACK));
        assert!(!is_landing_request("POST /auth/callback HTTP/1.1\r\n\r\n", CALLBACK));
        assert!(!is_landing_request("", CALLBACK));
    }

    #[test]
    fn the_first_of_a_repeated_parameter_counts() {
        let (_, _, params) = parse_request_line(&get("/auth/callback?state=first&state=second")).unwrap();
        assert_eq!(params["state"], "first");
    }

    #[test]
    fn rejects_what_is_not_an_http_request_line() {
        assert!(parse_request_line("").is_none());
        assert!(parse_request_line("GET\r\n").is_none());
        assert!(parse_request_line("GET /auth/callback\r\n").is_none());
        assert!(parse_request_line("GET /auth/callback FTP/1.0\r\n").is_none());
        assert!(parse_request_line("GET auth/callback HTTP/1.1\r\n").is_none());
        assert!(parse_request_line("\x16\x03\x01 binary").is_none());
    }

    #[test]
    fn matches_only_the_callback_path_with_the_right_state() {
        let matched = match_callback(&get("/auth/callback?code=c&state=good"), CALLBACK, "good");
        assert!(matches!(matched, CallbackMatch::Matched(ref p) if p["code"] == "c"));

        assert_eq!(match_callback(&get("/auth/callback?code=c&state=bad"), CALLBACK, "good"), CallbackMatch::WrongState);
        assert_eq!(match_callback(&get("/auth/callback?code=c"), CALLBACK, "good"), CallbackMatch::WrongState);
        // a state that only starts like the right one, or is longer
        assert_eq!(match_callback(&get("/auth/callback?state=goo"), CALLBACK, "good"), CallbackMatch::WrongState);
        assert_eq!(match_callback(&get("/auth/callback?state=goodx"), CALLBACK, "good"), CallbackMatch::WrongState);
        // an empty expected state never matches
        assert_eq!(match_callback(&get("/auth/callback?state="), CALLBACK, ""), CallbackMatch::WrongState);
    }

    #[test]
    fn other_paths_and_methods_are_not_the_callback() {
        for target in ["/favicon.ico", "/", "/callback?state=good", "/auth/callback/?state=good", "/auth/callbackx?state=good"] {
            assert_eq!(match_callback(&get(target), CALLBACK, "good"), CallbackMatch::NotFound, "{target}");
        }
        let post = "POST /auth/callback?state=good HTTP/1.1\r\n\r\n";
        assert_eq!(match_callback(post, CALLBACK, "good"), CallbackMatch::NotFound);
        assert_eq!(match_callback("", CALLBACK, "good"), CallbackMatch::NotFound);
    }

    #[test]
    fn an_error_callback_still_matches_and_carries_the_error() {
        let matched = match_callback(&get("/auth/callback?error=access_denied&state=good"), CALLBACK, "good");
        assert!(matches!(matched, CallbackMatch::Matched(ref p) if p["error"] == "access_denied" && !p.contains_key("code")));
    }

    #[test]
    fn form_posts_go_only_to_https_or_to_this_computer() {
        assert!(is_allowed_form_url("https://auth.openai.com/api/accounts/oauth/token"));
        assert!(is_allowed_form_url("http://127.0.0.1:4010/token"));
        assert!(is_allowed_form_url("http://localhost:4010/token"));
        assert!(!is_allowed_form_url("http://auth.openai.com/api/accounts/oauth/token"));
        assert!(!is_allowed_form_url("http://127.0.0.1.example.com/token"));
        assert!(!is_allowed_form_url("file:///etc/passwd"));
        assert!(!is_allowed_form_url("not a url"));
    }

    #[test]
    fn form_answers_keep_json_and_tolerate_anything_else() {
        let full = parse_form_response(r#"{"access_token":"a","expires_in":3600,"scope":"openid"}"#);
        assert_eq!(full["access_token"], "a");
        // optional fields may be missing: nothing is required here
        let minimal = parse_form_response(r#"{"access_token":"a"}"#);
        assert!(minimal.get("expires_in").is_none());
        assert_eq!(parse_form_response(r#"{"error":"invalid_grant"}"#)["error"], "invalid_grant");
        // revocation answers 200 with nothing
        assert!(parse_form_response("").is_null());
        assert!(parse_form_response("  \n").is_null());
        assert_eq!(parse_form_response("<html>Bad gateway</html>"), serde_json::json!("<html>Bad gateway</html>"));
    }

    #[tokio::test]
    async fn binds_the_first_free_port_and_reports_it() {
        let listeners = OAuthListeners::default();
        let taken = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let taken_port = taken.local_addr().unwrap().port();

        // The first port is busy: the next entry (0: any free port) is used.
        let port = listen_on(&listeners, &[taken_port, 0], CALLBACK).await.unwrap();
        assert_ne!(port, 0);
        assert_ne!(port, taken_port);
        assert!(listeners.lock().contains_key(&port));

        let none = listen_on(&listeners, &[taken_port], CALLBACK).await;
        assert_eq!(none.unwrap_err(), NO_FREE_PORT);
        // The path is also where the browser is sent back to: only a plain path of this listener will do.
        for path in ["auth/callback", "//evil.test/auth", "/auth/callback?x=1", "/auth/call back", "/auth\r\nSet-Cookie: a=b", "/auth#x", ""] {
            assert!(listen_on(&listeners, &[0], path).await.is_err(), "{path:?}");
        }
    }

    #[tokio::test]
    async fn serves_until_the_callback_arrives_and_returns_all_parameters() {
        let listeners = Arc::new(OAuthListeners::default());
        let port = listen_on(&listeners, &[0], CALLBACK).await.unwrap();
        let waiting = {
            let listeners = listeners.clone();
            tokio::spawn(async move { wait_for_callback(&listeners, port, "st-1", WAIT, LANDING).await })
        };

        // A favicon request and a callback with someone else's state do not end the wait.
        let favicon = request(port, &get("/favicon.ico")).await;
        assert!(favicon.starts_with("HTTP/1.1 404"), "{favicon}");
        let forged = request(port, &get("/auth/callback?code=evil&state=other")).await;
        assert!(forged.starts_with("HTTP/1.1 400"), "{forged}");
        assert!(forged.contains("Accesso non riconosciuto"));
        // Nor does the bare callback path, before any callback arrived.
        let early = request(port, &get(CALLBACK)).await;
        assert!(early.starts_with("HTTP/1.1 400"), "{early}");
        assert!(!waiting.is_finished());

        let (redirected, page) =
            visit(port, "/auth/callback?code=ac_1&state=st-1&client_id=oaiapp_abc&scope=openid+email&iss=https://auth.test").await;
        // The browser is sent to the same path without the query: the code is not left in its address bar.
        assert!(redirected.starts_with("HTTP/1.1 302"), "{redirected}");
        assert!(redirected.contains("\r\nLocation: /auth/callback\r\n"), "{redirected}");
        assert!(redirected.contains("Cache-Control: no-store"));
        assert!(!redirected.contains("ac_1"));
        assert!(!redirected.contains("st-1"));
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert!(page.contains("charset=utf-8"));
        assert!(page.contains("Content-Security-Policy: default-src 'none'"));
        assert!(page.contains("Puoi chiudere questa scheda"));
        assert!(!page.contains("ac_1"));

        let params = waiting.await.unwrap().unwrap();
        assert_eq!(params["code"], "ac_1");
        assert_eq!(params["state"], "st-1");
        assert_eq!(params["client_id"], "oaiapp_abc");
        assert_eq!(params["scope"], "openid email");
        assert_eq!(params["iss"], "https://auth.test");

        // The listener is closed and forgotten.
        assert!(listeners.lock().is_empty());
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
        assert_eq!(
            wait_for_callback(&listeners, port, "st-1", Duration::from_secs(1), LANDING).await.unwrap_err(),
            NOT_LISTENING
        );
    }

    #[tokio::test]
    async fn a_refused_sign_in_shows_the_failure_page_and_returns_the_error() {
        let listeners = Arc::new(OAuthListeners::default());
        let port = listen_on(&listeners, &[0], CALLBACK).await.unwrap();
        let waiting = {
            let listeners = listeners.clone();
            tokio::spawn(async move { wait_for_callback(&listeners, port, "st-2", WAIT, LANDING).await })
        };

        let (redirected, page) = visit(port, "/auth/callback?error=access_denied&state=st-2").await;
        assert!(redirected.starts_with("HTTP/1.1 302"), "{redirected}");
        assert!(page.contains("Accesso non completato"), "{page}");
        let params = waiting.await.unwrap().unwrap();
        assert_eq!(params["error"], "access_denied");
    }

    #[tokio::test]
    async fn the_callback_counts_even_if_the_browser_never_asks_for_the_page() {
        let listeners = Arc::new(OAuthListeners::default());
        let port = listen_on(&listeners, &[0], CALLBACK).await.unwrap();
        let waiting = {
            let listeners = listeners.clone();
            tokio::spawn(async move {
                wait_for_callback(&listeners, port, "st-6", WAIT, Duration::from_millis(150)).await
            })
        };

        let redirected = request(port, &get("/auth/callback?code=c6&state=st-6")).await;
        assert!(redirected.starts_with("HTTP/1.1 302"), "{redirected}");
        // In between, other requests are still answered and do not end the wait early.
        let favicon = request(port, &get("/favicon.ico")).await;
        assert!(favicon.starts_with("HTTP/1.1 404"), "{favicon}");

        assert_eq!(waiting.await.unwrap().unwrap()["code"], "c6");
        assert!(listeners.lock().is_empty());
    }

    #[tokio::test]
    async fn a_repeated_callback_does_not_replace_the_first_one() {
        let listeners = Arc::new(OAuthListeners::default());
        let port = listen_on(&listeners, &[0], CALLBACK).await.unwrap();
        let waiting = {
            let listeners = listeners.clone();
            tokio::spawn(async move { wait_for_callback(&listeners, port, "st-7", WAIT, LANDING).await })
        };

        let first = request(port, &get("/auth/callback?code=first&state=st-7")).await;
        assert!(first.starts_with("HTTP/1.1 302"), "{first}");
        let (again, page) = visit(port, "/auth/callback?code=second&state=st-7").await;
        assert!(again.starts_with("HTTP/1.1 302"), "{again}");
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");

        assert_eq!(waiting.await.unwrap().unwrap()["code"], "first");
    }

    #[tokio::test]
    async fn a_silent_connection_does_not_delay_the_callback() {
        let listeners = Arc::new(OAuthListeners::default());
        let port = listen_on(&listeners, &[0], CALLBACK).await.unwrap();
        let waiting = {
            let listeners = listeners.clone();
            tokio::spawn(async move { wait_for_callback(&listeners, port, "st-3", WAIT, LANDING).await })
        };

        // The browser opens spare connections and sends nothing on them.
        let _idle = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let _idle_too = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;

        let started = std::time::Instant::now();
        let (redirected, page) = visit(port, "/auth/callback?code=c&state=st-3").await;
        assert!(redirected.starts_with("HTTP/1.1 302"), "{redirected}");
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiting.await.unwrap().unwrap()["code"], "c");
        // Well under the time a silent connection is given to speak.
        assert!(started.elapsed() < REQUEST_READ_TIMEOUT / 2, "{:?}", started.elapsed());
    }

    #[tokio::test]
    async fn many_silent_connections_do_not_shut_out_the_callback() {
        let listeners = Arc::new(OAuthListeners::default());
        let port = listen_on(&listeners, &[0], CALLBACK).await.unwrap();
        let waiting = {
            let listeners = listeners.clone();
            tokio::spawn(async move { wait_for_callback(&listeners, port, "st-16", WAIT, LANDING).await })
        };
        let mut idle = Vec::new();
        for _ in 0..MAX_OPEN_CONNECTIONS + 4 {
            idle.push(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;

        let started = std::time::Instant::now();
        let (redirected, page) = visit(port, "/auth/callback?code=c&state=st-16").await;
        assert!(redirected.starts_with("HTTP/1.1 302"), "{redirected}");
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiting.await.unwrap().unwrap()["code"], "c");
        assert!(started.elapsed() < REQUEST_READ_TIMEOUT / 2, "{:?}", started.elapsed());
    }

    #[test]
    fn a_broken_escape_in_the_mail_sign_in_callback_is_read_without_panicking() {
        // The escape is cut in the middle of a character of more than one byte.
        let (code, state) = parse_auth_code_and_state("GET /?code=%a\u{20ac}x&state=a%20b+c HTTP/1.1").unwrap();
        assert_eq!(code, "%a\u{20ac}x");
        assert_eq!(state, "a b c");
    }

    #[tokio::test]
    async fn a_silent_connection_does_not_delay_a_cancellation() {
        let listeners = Arc::new(OAuthListeners::default());
        let port = listen_on(&listeners, &[0], CALLBACK).await.unwrap();
        let waiting = {
            let listeners = listeners.clone();
            tokio::spawn(async move { wait_for_callback(&listeners, port, "st-8", WAIT, LANDING).await })
        };
        let _idle = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;

        let started = std::time::Instant::now();
        cancel_listener(&listeners, port);
        assert_eq!(waiting.await.unwrap().unwrap_err(), SIGN_IN_CANCELLED);
        assert!(started.elapsed() < REQUEST_READ_TIMEOUT / 2, "{:?}", started.elapsed());
    }

    #[tokio::test]
    async fn reads_a_request_that_arrives_in_pieces() {
        let listeners = Arc::new(OAuthListeners::default());
        let port = listen_on(&listeners, &[0], CALLBACK).await.unwrap();
        let waiting = {
            let listeners = listeners.clone();
            tokio::spawn(async move { wait_for_callback(&listeners, port, "st-9", WAIT, LANDING).await })
        };

        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.set_nodelay(true).unwrap();
        for piece in ["GET /auth/callback?code=c9&sta", "te=st-9 HTT", "P/1.1\r\nHost: 127.0.0.1\r\n", "Accept: text/html\r\n\r", "\n"] {
            stream.write_all(piece.as_bytes()).await.unwrap();
            stream.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
        let mut redirected = String::new();
        stream.read_to_string(&mut redirected).await.unwrap();
        assert!(redirected.starts_with("HTTP/1.1 302"), "{redirected}");

        let page = request(port, &get(CALLBACK)).await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiting.await.unwrap().unwrap()["code"], "c9");
    }

    #[tokio::test]
    async fn cancelling_ends_a_wait_and_closes_the_port() {
        let listeners = Arc::new(OAuthListeners::default());
        let port = listen_on(&listeners, &[0], CALLBACK).await.unwrap();
        let waiting = {
            let listeners = listeners.clone();
            tokio::spawn(async move { wait_for_callback(&listeners, port, "st-4", WAIT, LANDING).await })
        };
        // Let the wait take the listener.
        while listeners.lock().get(&port).is_some_and(|entry| entry.listener.is_some()) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        cancel_listener(&listeners, port);
        assert_eq!(waiting.await.unwrap().unwrap_err(), SIGN_IN_CANCELLED);
        assert!(listeners.lock().is_empty());
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }

    #[tokio::test]
    async fn cancelling_before_any_wait_closes_the_listener() {
        let listeners = OAuthListeners::default();
        let port = listen_on(&listeners, &[0], CALLBACK).await.unwrap();

        cancel_listener(&listeners, port);
        assert!(listeners.lock().is_empty());
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
        // Cancelling what is not there is not an error.
        cancel_listener(&listeners, port);
    }

    #[tokio::test]
    async fn gives_up_when_the_time_runs_out() {
        let listeners = OAuthListeners::default();
        let port = listen_on(&listeners, &[0], CALLBACK).await.unwrap();
        let outcome = wait_for_callback(&listeners, port, "st-5", Duration::from_millis(80), LANDING).await;
        assert_eq!(outcome.unwrap_err(), SIGN_IN_TIMED_OUT);
        assert!(listeners.lock().is_empty());
    }
    /// A one-request HTTP server: returns the address to post to and, later, the request it received.
    async fn serve_once(status_line: &'static str, body: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let served = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut received = Vec::new();
            let mut buf = [0u8; 2048];
            loop {
                let n = stream.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                received.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&received).into_owned();
                let Some(head_end) = text.find("\r\n\r\n") else {
                    continue;
                };
                let length = text[..head_end]
                    .lines()
                    .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()))
                    .unwrap_or(0);
                if text.len() >= head_end + 4 + length {
                    break;
                }
            }
            let answer = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(answer.as_bytes()).await.unwrap();
            stream.shutdown().await.unwrap();
            String::from_utf8_lossy(&received).into_owned()
        });
        (format!("http://127.0.0.1:{port}/api/accounts/oauth/token"), served)
    }

    #[tokio::test]
    async fn posts_the_fields_as_a_form_and_returns_status_and_json() {
        let (url, served) = serve_once(
            "200 OK",
            r#"{"access_token":"at","refresh_token":"rt","expires_in":3600,"scope":"openid email"}"#,
        )
        .await;
        let fields = HashMap::from([
            ("grant_type".to_string(), "refresh_token".to_string()),
            ("resource".to_string(), "https://api.openai.com/v1".to_string()),
            ("refresh_token".to_string(), "a b+c&d=é".to_string()),
        ]);

        let answer = oauth_post_form(url, fields).await.unwrap();
        assert_eq!(answer["status"], 200);
        assert_eq!(answer["body"]["access_token"], "at");
        assert_eq!(answer["body"]["expires_in"], 3600);

        let received = served.await.unwrap();
        let (head, body) = received.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("POST /api/accounts/oauth/token HTTP/1.1"), "{head}");
        let head = head.to_ascii_lowercase();
        assert!(head.contains("content-type: application/x-www-form-urlencoded"), "{head}");
        assert!(head.contains("accept: application/json"), "{head}");
        let mut sent: Vec<&str> = body.split('&').collect();
        sent.sort_unstable();
        assert_eq!(
            sent,
            vec![
                "grant_type=refresh_token",
                "refresh_token=a+b%2Bc%26d%3D%C3%A9",
                "resource=https%3A%2F%2Fapi.openai.com%2Fv1",
            ]
        );
    }

    #[tokio::test]
    async fn an_error_answer_comes_back_with_its_status_and_code_instead_of_failing() {
        let (url, served) = serve_once("400 Bad Request", r#"{"error":{"code":"refresh_token_reused","message":"used"}}"#).await;
        let answer = oauth_post_form(url, HashMap::from([("grant_type".to_string(), "refresh_token".to_string())]))
            .await
            .unwrap();
        served.await.unwrap();
        assert_eq!(answer["status"], 400);
        assert_eq!(answer["body"]["error"]["code"], "refresh_token_reused");

        // A revocation answers 200 with nothing.
        let (url, served) = serve_once("200 OK", "").await;
        let answer = oauth_post_form(url, HashMap::from([("token".to_string(), "rt".to_string())])).await.unwrap();
        served.await.unwrap();
        assert_eq!(answer["status"], 200);
        assert!(answer["body"].is_null());
    }

    #[tokio::test]
    async fn a_form_post_fails_in_italian_when_nothing_answers_or_the_address_is_not_allowed() {
        let free = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = free.local_addr().unwrap().port();
        drop(free);
        let unreachable = oauth_post_form(format!("http://127.0.0.1:{port}/token"), HashMap::new()).await;
        assert!(unreachable.unwrap_err().starts_with("Non riesco a raggiungere"));

        let refused = oauth_post_form("http://auth.openai.com/token".to_string(), HashMap::new()).await;
        assert_eq!(refused.unwrap_err(), "Indirizzo del servizio di accesso non valido.");
    }
}
