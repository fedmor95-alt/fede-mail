//! Claude through the user's own plan: requests go to the Claude Code program
//! installed on this computer, where the user signed in. The app starts it as
//! it is, never sees its credentials, and gives it no tools: it can only
//! answer with text.

use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::Manager;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Notify, Semaphore};

/// Each request is a program of its own: a few at a time are enough.
const MAX_RUNNING: usize = 3;
const STATUS_TIMEOUT: Duration = Duration::from_secs(12);
/// A hard stop, for a program that never ends whatever the page asks.
const RUN_TIMEOUT: Duration = Duration::from_secs(600);
/// How long the user has to finish signing in, in the browser.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(600);
/// Leftovers of a run cut short (the app was closed half way).
const STALE_FILE: Duration = Duration::from_secs(3600);

pub struct ClaudeCodeRuns {
    running: Mutex<HashMap<String, Arc<Notify>>>,
    slots: Semaphore,
}

impl Default for ClaudeCodeRuns {
    fn default() -> Self {
        Self { running: Mutex::default(), slots: Semaphore::new(MAX_RUNNING) }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeCodeStatus {
    installed: bool,
    /// Signed in with a Claude account, not with an API key or a cloud provider.
    signed_in: bool,
    plan: Option<String>,
}

/// Where the program can be: the folders of PATH, then those its installers
/// use (an app started from the desktop may have a short PATH).
fn candidates(path: Option<std::ffi::OsString>, home: Option<PathBuf>) -> Vec<PathBuf> {
    // Only the program itself: a script (.cmd) would go through a shell.
    let name = if cfg!(windows) { "claude.exe" } else { "claude" };
    let mut dirs: Vec<PathBuf> = path.map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(home) = home {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".claude").join("local"));
    }
    if !cfg!(windows) {
        dirs.push("/opt/homebrew/bin".into());
        dirs.push("/usr/local/bin".into());
    }
    // A relative folder would depend on where the app was started from.
    dirs.into_iter().filter(|d| d.is_absolute()).map(|d| d.join(name)).collect()
}

fn find_program(app: &tauri::AppHandle) -> Option<PathBuf> {
    candidates(std::env::var_os("PATH"), app.path().home_dir().ok())
        .into_iter()
        .find(|p| p.is_file())
}

/// Variables that would change which account or server answers: with an API
/// key in the environment the request would be paid by use, not by the plan.
fn is_foreign_variable(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    (name.starts_with("ANTHROPIC") || name.starts_with("CLAUDE")) && name != "CLAUDE_CONFIG_DIR"
}

fn command(program: &Path, dir: &Path) -> Command {
    let mut cmd = Command::new(program);
    cmd.current_dir(dir).kill_on_drop(true);
    for (name, _) in std::env::vars_os() {
        if is_foreign_variable(&name.to_string_lossy()) {
            cmd.env_remove(&name);
        }
    }
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

/// An empty folder of the app: nothing of the user's is around the program.
fn work_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("claude-code");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn remove_stale_files(dir: &Path) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|t| t.elapsed().is_ok_and(|age| age > STALE_FILE));
        if old && entry.path().extension().is_some_and(|e| e == "prompt") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The instructions go in a file, deleted at the end of the run: arguments
/// are visible to the other programs, and Windows limits their length.
struct PromptFile(PathBuf);

impl Drop for PromptFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn is_plain_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value.starts_with(|c: char| c.is_ascii_alphanumeric())
        && value.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
}

fn run_arguments(model: &str, prompt_file: &Path) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = [
        "-p",
        // The text comes from mail written by strangers: no tools, no servers,
        // none of the user's settings, and nothing kept of the conversation.
        "--tools=",
        "--strict-mcp-config",
        "--setting-sources=",
        "--safe-mode",
        "--disable-slash-commands",
        "--no-chrome",
        "--no-session-persistence",
        "--permission-mode=dontAsk",
        "--effort=low",
        "--output-format=stream-json",
        "--include-partial-messages",
        "--verbose",
    ]
    .iter()
    .map(Into::into)
    .collect();
    args.push(format!("--model={model}").into());
    args.push("--system-prompt-file".into());
    args.push(prompt_file.into());
    args
}

fn parse_status(json: &str) -> ClaudeCodeStatus {
    let value: serde_json::Value = serde_json::from_str(json).unwrap_or_default();
    ClaudeCodeStatus {
        installed: true,
        signed_in: value["loggedIn"] == true && value["authMethod"] == "claude.ai",
        plan: value["subscriptionType"].as_str().map(str::to_owned),
    }
}

/// Whether Claude Code is there and signed in. Nothing is asked of a model.
#[tauri::command]
pub async fn claude_code_status(app: tauri::AppHandle) -> Result<ClaudeCodeStatus, String> {
    let Some(program) = find_program(&app) else {
        return Ok(ClaudeCodeStatus { installed: false, signed_in: false, plan: None });
    };
    let mut cmd = command(&program, &work_dir(&app)?);
    cmd.args(["auth", "status"]).stdin(Stdio::null());
    let output = tokio::time::timeout(STATUS_TIMEOUT, cmd.output())
        .await
        .map_err(|_| "timeout".to_string())?
        .map_err(|e| e.to_string())?;
    Ok(parse_status(&String::from_utf8_lossy(&output.stdout)))
}

/// One request. Every line the program writes is passed on as it comes; the
/// page reads them. Fails with `not_installed`, `cancelled` or `timeout`, or
/// with what went wrong starting the program.
#[tauri::command]
pub async fn claude_code_run(
    app: tauri::AppHandle,
    runs: tauri::State<'_, ClaudeCodeRuns>,
    id: String,
    model: String,
    system: String,
    prompt: String,
    on_line: Channel<String>,
) -> Result<(), String> {
    if !is_plain_name(&id) || !is_plain_name(&model) {
        return Err("invalid argument".into());
    }
    let work = run(&app, &runs.slots, &id, &model, &system, &prompt, &on_line);
    until_cancelled(&runs, &id, RUN_TIMEOUT, work).await
}

/// Claude Code's own sign-in: it opens the browser, waits for the user and
/// keeps the credentials itself. Nothing it writes (the address of the
/// sign-in) is read here. Fails with `not_installed`, `cancelled`, `timeout`
/// or `failed`.
#[tauri::command]
pub async fn claude_code_login(
    app: tauri::AppHandle,
    runs: tauri::State<'_, ClaudeCodeRuns>,
    id: String,
) -> Result<(), String> {
    if !is_plain_name(&id) {
        return Err("invalid argument".into());
    }
    until_cancelled(&runs, &id, LOGIN_TIMEOUT, login(&app)).await
}

async fn login(app: &tauri::AppHandle) -> Result<(), String> {
    let program = find_program(app).ok_or("not_installed")?;
    let mut child = command(&program, &work_dir(app)?)
        .args(["auth", "login", "--claudeai"])
        // Held open: it also offers to type a code, and a closed input could end it.
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let _stdin = child.stdin.take();
    let status = child.wait().await.map_err(|e| e.to_string())?;
    if status.success() { Ok(()) } else { Err("failed".into()) }
}

/// Runs `work` until it ends, `claude_code_cancel` is called with its id, or
/// the time is up. Dropping it ends the program it started.
async fn until_cancelled(
    runs: &ClaudeCodeRuns,
    id: &str,
    limit: Duration,
    work: impl std::future::Future<Output = Result<(), String>>,
) -> Result<(), String> {
    let cancelled = Arc::new(Notify::new());
    runs.running.lock().unwrap().insert(id.to_owned(), cancelled.clone());
    let result = tokio::select! {
        r = work => r,
        _ = cancelled.notified() => Err("cancelled".into()),
        _ = tokio::time::sleep(limit) => Err("timeout".into()),
    };
    runs.running.lock().unwrap().remove(id);
    result
}

#[tauri::command]
pub fn claude_code_cancel(runs: tauri::State<'_, ClaudeCodeRuns>, id: String) {
    if let Some(cancelled) = runs.running.lock().unwrap().get(&id) {
        cancelled.notify_one();
    }
}

/// Dropped half way (cancelled), it ends the program and deletes the file.
async fn run(
    app: &tauri::AppHandle,
    slots: &Semaphore,
    id: &str,
    model: &str,
    system: &str,
    prompt: &str,
    on_line: &Channel<String>,
) -> Result<(), String> {
    let program = find_program(app).ok_or("not_installed")?;
    let _slot = slots.acquire().await.map_err(|e| e.to_string())?;
    let dir = work_dir(app)?;
    remove_stale_files(&dir);
    let file = PromptFile(dir.join(format!("{id}.prompt")));
    std::fs::write(&file.0, system).map_err(|e| e.to_string())?;

    let mut child = command(&program, &dir)
        .args(run_arguments(model, &file.0))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    let mut lines = BufReader::new(child.stdout.take().ok_or("no stdout")?).lines();
    let mut stderr = child.stderr.take().ok_or("no stderr")?;

    // All at once: a pipe nobody empties would stop the program.
    let write = async move {
        // It may stop reading early (no sign-in): what it answers says why.
        let _ = stdin.write_all(prompt.as_bytes()).await;
        let _ = stdin.shutdown().await;
    };
    let drain = async move {
        let mut rest = Vec::new();
        let _ = stderr.read_to_end(&mut rest).await;
    };
    let read = async {
        while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
            on_line.send(line).map_err(|e| e.to_string())?;
        }
        Ok::<(), String>(())
    };
    let ((), (), read) = tokio::join!(write, drain, read);
    read?;
    child.wait().await.map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_has_no_tools_no_servers_and_leaves_no_trace() {
        let args = run_arguments("claude-haiku-5-5", Path::new("x.prompt"));
        for wanted in [
            "--tools=",
            "--strict-mcp-config",
            "--setting-sources=",
            "--safe-mode",
            "--no-session-persistence",
            "--model=claude-haiku-5-5",
        ] {
            assert!(args.iter().any(|a| a == wanted), "{wanted}");
        }
    }

    #[test]
    fn a_name_cannot_pass_for_an_option_or_a_path() {
        assert!(is_plain_name("claude-opus-5-6"));
        for bad in ["", "--tools=Bash", "a b", "../x", "a/b", "a\\b", "a\"b"] {
            assert!(!is_plain_name(bad), "{bad}");
        }
    }

    #[test]
    fn keys_and_addresses_in_the_environment_do_not_reach_the_program() {
        for name in ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDECODE", "anthropic_auth_token"] {
            assert!(is_foreign_variable(name), "{name}");
        }
        for name in ["PATH", "USERPROFILE", "HTTPS_PROXY", "CLAUDE_CONFIG_DIR"] {
            assert!(!is_foreign_variable(name), "{name}");
        }
    }

    #[test]
    fn only_a_sign_in_with_the_plan_counts() {
        let plan = parse_status(r#"{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}"#);
        assert!(plan.signed_in);
        assert_eq!(plan.plan.as_deref(), Some("max"));
        assert!(!parse_status(r#"{"loggedIn":true,"authMethod":"api_key"}"#).signed_in);
        assert!(!parse_status(r#"{"loggedIn":false,"authMethod":"none"}"#).signed_in);
        assert!(!parse_status("not json").signed_in);
    }

    #[tokio::test]
    async fn work_ends_by_itself_when_cancelled_or_when_time_is_up() {
        let runs = ClaudeCodeRuns::default();
        let long = Duration::from_secs(60);
        assert_eq!(until_cancelled(&runs, "a", long, async { Ok(()) }).await, Ok(()));

        let never = std::future::pending::<Result<(), String>>;
        let cancel = async {
            tokio::task::yield_now().await;
            runs.running.lock().unwrap()["b"].notify_one();
        };
        let (result, ()) = tokio::join!(until_cancelled(&runs, "b", long, never()), cancel);
        assert_eq!(result, Err("cancelled".into()));

        let short = Duration::from_millis(1);
        assert_eq!(until_cancelled(&runs, "c", short, never()).await, Err("timeout".into()));
        assert!(runs.running.lock().unwrap().is_empty());
    }

    #[test]
    fn looks_only_in_absolute_folders() {
        let found = candidates(Some("relative".into()), Some(std::env::temp_dir()));
        assert!(!found.is_empty());
        assert!(found.iter().all(|p| p.is_absolute()));
    }

    #[test]
    fn the_instructions_are_deleted_with_the_run() {
        let path = std::env::temp_dir().join(format!("velo-claude-{}.prompt", std::process::id()));
        std::fs::write(&path, "x").unwrap();
        drop(PromptFile(path.clone()));
        assert!(!path.exists());
    }
}
