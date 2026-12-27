use tauri::{Emitter, Manager};
use tauri_plugin_autostart::MacosLauncher;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

mod claude_code;
mod commands;
mod imap;
mod oauth;
mod smtp;

/// Started by the system at login: the app opens minimized, out of the way.
fn starts_minimized() -> bool {
    std::env::args().any(|a| a == "--hidden")
}

#[tauri::command]
fn close_splashscreen(app: tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("splashscreen") {
        let _ = w.close();
    }
    if let Some(w) = app.get_webview_window("main") {
        if starts_minimized() {
            // Shown too, or it would not be in the taskbar.
            let _ = w.minimize();
            let _ = w.show();
        } else {
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

/// Messages being sent, by the window they leave from: the app waits for them
/// before it quits.
#[derive(Default)]
struct QuitGuard {
    holds: Mutex<HashMap<String, usize>>,
    quitting: AtomicBool,
    /// Goes up when a closing is called off: what was started to end the app
    /// before then no longer does.
    called_off: AtomicUsize,
}

impl QuitGuard {
    fn hold(&self, window: &str) {
        *self.holds().entry(window.to_string()).or_default() += 1;
    }

    fn release(&self, window: &str) {
        let mut holds = self.holds();
        if let Some(count) = holds.get_mut(window) {
            *count -= 1;
            if *count == 0 {
                holds.remove(window);
            }
        }
    }

    fn call_off(&self) {
        self.called_off.fetch_add(1, Ordering::SeqCst);
        self.quitting.store(false, Ordering::SeqCst);
    }

    /// The window is gone, and with it whatever it was doing.
    fn forget(&self, window: &str) {
        self.holds().remove(window);
    }

    fn is_held_by(&self, window: &str) -> bool {
        self.holds().contains_key(window)
    }

    fn is_free(&self) -> bool {
        self.holds().is_empty()
    }

    fn holds(&self) -> std::sync::MutexGuard<'_, HashMap<String, usize>> {
        self.holds.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The longest a message being sent can keep a closed app running.
const MAX_QUIT_WAIT: Duration = Duration::from_secs(60);

/// Does `then` after `delay`, unless the closing is called off meanwhile.
fn while_closing(
    app: &tauri::AppHandle,
    delay: Duration,
    then: impl FnOnce(&tauri::AppHandle) + Send + 'static,
) {
    let app = app.clone();
    let closing = app.state::<QuitGuard>().called_off.load(Ordering::SeqCst);
    std::thread::spawn(move || {
        std::thread::sleep(delay);
        if app.state::<QuitGuard>().called_off.load(Ordering::SeqCst) == closing {
            then(&app);
        }
    });
}

/// Quits now, or as soon as the messages being sent have left.
fn request_quit(app: &tauri::AppHandle) {
    let guard = app.state::<QuitGuard>();
    if guard.is_free() {
        app.exit(0);
    } else if !guard.quitting.swap(true, Ordering::SeqCst) {
        while_closing(app, MAX_QUIT_WAIT, |app| app.exit(0));
    }
}

/// Nothing is being sent any more: an app that was waiting for it quits, once
/// the windows have had a moment to finish the rest.
fn quit_if_waiting(app: &tauri::AppHandle) {
    let guard = app.state::<QuitGuard>();
    if guard.quitting.load(Ordering::SeqCst) && guard.is_free() {
        while_closing(app, Duration::from_secs(3), |app| app.exit(0));
    }
}

/// Quit after the webview has committed any pending (undoable) actions.
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    request_quit(&app);
}

#[tauri::command]
fn hold_quit(window: tauri::WebviewWindow, guard: tauri::State<'_, QuitGuard>) {
    guard.hold(window.label());
}

#[tauri::command]
fn release_quit(window: tauri::WebviewWindow, guard: tauri::State<'_, QuitGuard>) {
    guard.release(window.label());
    quit_if_waiting(window.app_handle());
}

/// A message could not be sent: the app stays open, with the message on screen.
#[tauri::command]
fn keep_open(app: tauri::AppHandle, guard: tauri::State<'_, QuitGuard>) {
    guard.call_off();
    for window in app.webview_windows().values() {
        let _ = window.show();
    }
}

/// True when the app runs straight from a cargo `target` folder: a local
/// build the updater cannot replace (it installs into the app's own folder),
/// so offering updates there would loop forever.
#[tauri::command]
fn is_local_build() -> bool {
    std::env::current_exe()
        .map(|exe| is_cargo_output(&exe))
        .unwrap_or(false)
}

fn is_cargo_output(exe: &std::path::Path) -> bool {
    let path = exe.to_string_lossy().to_lowercase();
    let parts: Vec<&str> = path.split(['/', '\\']).collect();
    parts.iter().position(|p| *p == "target").is_some_and(|i| {
        parts[i + 1..]
            .iter()
            .any(|p| *p == "release" || *p == "debug")
    })
}

#[tauri::command]
fn open_devtools(app: tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        w.open_devtools();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Set explicit AUMID on Windows so toast notifications show "Velo"
    // instead of "Windows PowerShell"
    #[cfg(target_os = "windows")]
    {
        use windows::core::w;
        use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
        unsafe {
            let _ = SetCurrentProcessExplicitAppUserModelID(w!("com.velomail.app"));
        }
    }

    tauri::Builder::default()
        // Single instance MUST be first
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            // Forward args for deep linking
            let _ = app.emit("single-instance-args", argv);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_os::init())
        .manage(imap::idle::IdleWatchers::default())
        .manage(oauth::OAuthListeners::default())
        .manage(claude_code::ClaudeCodeRuns::default())
        .manage(QuitGuard::default())
        .invoke_handler(tauri::generate_handler![
            quit_app,
            hold_quit,
            release_quit,
            keep_open,
            is_local_build,
            oauth::start_oauth_server,
            oauth::oauth_exchange_token,
            oauth::oauth_refresh_token,
            oauth::oauth_listen,
            oauth::oauth_wait,
            oauth::oauth_cancel,
            oauth::oauth_post_form,
            claude_code::claude_code_status,
            claude_code::claude_code_run,
            claude_code::claude_code_login,
            claude_code::claude_code_cancel,
            close_splashscreen,
            open_devtools,
            commands::imap_test_connection,
            commands::imap_list_folders,
            commands::imap_fetch_messages,
            commands::imap_fetch_new_uids,
            commands::imap_search_all_uids,
            commands::imap_fetch_message_body,
            commands::imap_fetch_raw_message,
            commands::imap_set_flags,
            commands::imap_move_messages,
            commands::imap_delete_messages,
            commands::imap_get_folder_status,
            commands::imap_fetch_attachment,
            commands::imap_append_message,
            commands::imap_search_folder,
            commands::imap_sync_folder,
            commands::imap_raw_fetch_diagnostic,
            commands::imap_delta_check,
            imap::idle::imap_idle_start,
            imap::idle::imap_idle_stop,
            imap::idle::imap_idle_stop_all,
            commands::smtp_send_email,
            commands::smtp_test_connection,
        ])
        .setup(|app| {
            {
                let level = if cfg!(debug_assertions) {
                    log::LevelFilter::Debug
                } else {
                    log::LevelFilter::Info
                };
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(level)
                        .level_for("sqlx::query", log::LevelFilter::Warn)
                        .build(),
                )?;
            }

            // On Windows/Linux, remove decorations for custom titlebar.
            // macOS uses titleBarStyle: "overlay" from config instead, which
            // preserves native event routing in WKWebView.
            #[cfg(not(target_os = "macos"))]
            {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.set_decorations(false);
                }
            }

            if starts_minimized() {
                if let Some(splash) = app.get_webview_window("splashscreen") {
                    let _ = splash.close();
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the main window quits the app: it does not stay in the
            // background. macOS keeps the platform habit instead (the window hides
            // and the Dock icon brings it back).
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    let _ = window.hide();
                    api.prevent_close();

                    #[cfg(not(target_os = "macos"))]
                    {
                        let app = window.app_handle().clone();
                        for other in app.webview_windows().values() {
                            let _ = other.hide();
                        }
                        // Let the webview flush deferred deletes first; it
                        // calls `quit_app` when done.
                        match app.get_webview_window("main") {
                            Some(webview) if webview.emit("app-closing", ()).is_ok() => {
                                // Safety net: quit anyway if the webview
                                // never answers. Only messages being sent
                                // are worth waiting longer for.
                                while_closing(&app, Duration::from_secs(10), request_quit);
                            }
                            _ => app.exit(0),
                        }
                    }
                } else if window.state::<QuitGuard>().is_held_by(window.label())
                    && window
                        .emit_to(window.label(), "finish-and-close", ())
                        .is_ok()
                {
                    // A message is leaving from this window: it goes out of
                    // sight now, and closes by itself when the message has left.
                    api.prevent_close();
                    let _ = window.hide();
                }
            } else if let tauri::WindowEvent::Destroyed = event {
                window.state::<QuitGuard>().forget(window.label());
                quit_if_waiting(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            // macOS: the window is only hidden on close, so clicking the Dock
            // icon must bring it back.
            #[cfg(target_os = "macos")]
            {
                if let tauri::RunEvent::Reopen {
                    has_visible_windows: false,
                    ..
                } = _event
                {
                    if let Some(window) = _app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            }
        });

    log::info!("Tauri application exited normally");
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_app_waits_for_every_message_being_sent() {
        let guard = super::QuitGuard::default();
        assert!(guard.is_free());
        guard.hold("main");
        guard.hold("main");
        guard.hold("composer-1");
        guard.release("main");
        assert!(guard.is_held_by("main"));
        guard.release("main");
        assert!(!guard.is_held_by("main"));
        assert!(!guard.is_free());
        guard.forget("composer-1");
        guard.release("composer-1");
        assert!(guard.is_free());
    }

    use super::is_cargo_output;
    use std::path::Path;

    #[test]
    fn detects_local_builds() {
        assert!(is_cargo_output(Path::new(
            r"C:\Users\me\fede-mail\src-tauri\target\release\velo.exe"
        )));
        assert!(is_cargo_output(Path::new(
            "/home/me/fede-mail/src-tauri/target/x86_64-unknown-linux-gnu/debug/velo"
        )));
    }

    #[test]
    fn installed_app_is_not_a_local_build() {
        assert!(!is_cargo_output(Path::new(
            r"C:\Users\me\AppData\Local\Velo Fedmor\velo.exe"
        )));
        assert!(!is_cargo_output(Path::new(
            "/Applications/Velo Fedmor.app/Contents/MacOS/velo"
        )));
    }
}
