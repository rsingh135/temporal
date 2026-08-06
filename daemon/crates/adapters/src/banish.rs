//! Banish: quit running apps that are not in an approved keep set, so a
//! summoned/rehydrated workspace can replace the current one instead of piling
//! on top of it. Destructive, so it is deliberately conservative:
//!
//!   - Only apps under real user-app locations are ever quit; every UI/system
//!     agent under `/System/Library/CoreServices` (Dock, Finder, WindowServer,
//!     SystemUIServer, …) is out of reach by construction.
//!   - A hard denylist protects Temporal's own processes and a few critical
//!     Apple agents as belt-and-suspenders.
//!   - Quitting is a graceful AppleScript `quit`, never a kill, so an app with
//!     unsaved work gets its save prompt rather than losing data. The caller
//!     freezes the desktop first, so the whole action is reversible.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use temporal_domain::BanishTarget;
use temporal_macos_ffi::bundle::{running_apps, AppIdentity};
use tracing::{info, warn};

use crate::proc_timeout;

const QUIT_TIMEOUT: Duration = Duration::from_secs(10);

/// Bundle ids never quit, even inside a quittable root and absent from the keep
/// set. Temporal's own UI/daemon (so banish can't close itself) plus a few
/// Apple agents that would break the session if they went away. The
/// `com.apple.*` entries are also excluded by the root filter today, but are
/// listed so the guarantee survives if Apple relocates them.
const PROTECTED_BUNDLE_IDS: &[&str] = &[
    "com.temporal.ui",
    "com.temporal.temporald",
    "com.apple.finder",
    "com.apple.dock",
    "com.apple.systemuiserver",
    "com.apple.controlcenter",
    "com.apple.notificationcenterui",
    "com.apple.loginwindow",
    "com.apple.WindowServer",
];

/// Outcome of a banish run: apps successfully quit, and human-readable failures
/// (app refused to quit, timed out on a save dialog, or was not scriptable).
pub struct BanishOutcome {
    pub closed: Vec<BanishTarget>,
    pub failures: Vec<String>,
}

/// The running apps a banish with this keep set would quit, without quitting
/// anything. Backs the non-destructive preview / workspace-diff surface.
pub fn quittable_apps(keep: &HashSet<String>) -> Vec<BanishTarget> {
    select_quittable(running_apps(), keep, &home_dir())
}

/// Freezes nothing and quits nothing here — pure execution of the plan
/// `quittable_apps` produces. The caller is responsible for freezing first.
pub fn banish(keep: &HashSet<String>) -> BanishOutcome {
    let targets = quittable_apps(keep);
    let mut closed = Vec::new();
    let mut failures = Vec::new();
    for target in targets {
        match quit_app(&target.bundle_id) {
            Ok(()) => {
                info!(bundle = %target.bundle_id, app = %target.app_name, "banished app");
                closed.push(target);
            }
            Err(e) => {
                warn!(bundle = %target.bundle_id, app = %target.app_name, error = %e, "banish failed");
                failures.push(format!("{}: {e}", target.app_name));
            }
        }
    }
    BanishOutcome { closed, failures }
}

/// Pure selection: from the running apps, keep only those safe to quit and not
/// in the approved `keep` set. Extracted from `quittable_apps` so the safety
/// rules are unit-testable without a live process list.
fn select_quittable(apps: Vec<AppIdentity>, keep: &HashSet<String>, home: &Path) -> Vec<BanishTarget> {
    let mut out: Vec<BanishTarget> = apps
        .into_iter()
        .filter(|app| is_quittable(app, keep, home))
        .map(|app| BanishTarget { bundle_id: app.bundle_id, app_name: app.app_name })
        .collect();
    // Stable, deduped output so the preview and the destructive run agree and
    // the confirmation surface reads deterministically.
    out.sort_by(|a, b| a.bundle_id.cmp(&b.bundle_id));
    out.dedup_by(|a, b| a.bundle_id == b.bundle_id);
    out
}

fn is_quittable(app: &AppIdentity, keep: &HashSet<String>, home: &Path) -> bool {
    let bundle_id = &app.bundle_id;
    if !looks_like_bundle_id(bundle_id) {
        return false;
    }
    if keep.contains(bundle_id) || PROTECTED_BUNDLE_IDS.contains(&bundle_id.as_str()) {
        return false;
    }
    match &app.bundle_path {
        Some(path) => quittable_root(path, home),
        None => false,
    }
}

/// App locations banish will quit from. Everything else — most importantly
/// `/System/Library/CoreServices`, where the UI agents live — is left running.
fn quittable_root(path: &Path, home: &Path) -> bool {
    path.starts_with("/Applications")
        || path.starts_with("/System/Applications")
        || path.starts_with(home.join("Applications"))
}

/// True if `s` has the shape of a macOS bundle identifier (reverse-DNS:
/// alphanumerics, dots, and hyphens, at least one dot, not starting with `-`).
/// Rejects anything that could break out of the `application id "…"` string in
/// the AppleScript below; the id is otherwise placed into the script verbatim.
fn looks_like_bundle_id(s: &str) -> bool {
    !s.is_empty()
        && !s.starts_with('-')
        && s.contains('.')
        && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
}

/// Graceful `quit` of one running app by bundle id via AppleScript. `bundle_id`
/// must already be validated by `looks_like_bundle_id`; it is interpolated into
/// the script directly. The app is running (it came from `running_apps`), so
/// `application id` addresses the live instance rather than launching a new one.
fn quit_app(bundle_id: &str) -> Result<(), String> {
    debug_assert!(looks_like_bundle_id(bundle_id));
    let script = format!("tell application id \"{bundle_id}\" to quit");
    let mut cmd = Command::new("/usr/bin/osascript");
    cmd.arg("-e").arg(&script);
    let output = proc_timeout::run_with_timeout(cmd, QUIT_TIMEOUT)
        .map_err(|e| format!("osascript failed: {e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(bundle_id: &str, name: &str, path: Option<&str>) -> AppIdentity {
        AppIdentity {
            bundle_id: bundle_id.to_string(),
            app_name: name.to_string(),
            bundle_path: path.map(PathBuf::from),
        }
    }

    fn home() -> PathBuf {
        PathBuf::from("/Users/tester")
    }

    #[test]
    fn quits_user_app_not_in_keep_set() {
        let apps = vec![app("com.figma.Desktop", "Figma", Some("/Applications/Figma.app"))];
        let out = select_quittable(apps, &HashSet::new(), &home());
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].bundle_id, "com.figma.Desktop");
    }

    #[test]
    fn spares_apps_in_keep_set() {
        let apps = vec![app("com.figma.Desktop", "Figma", Some("/Applications/Figma.app"))];
        let keep: HashSet<String> = ["com.figma.Desktop".to_string()].into_iter().collect();
        assert!(select_quittable(apps, &keep, &home()).is_empty());
    }

    #[test]
    fn never_quits_protected_or_self() {
        let apps = vec![
            app("com.temporal.ui", "Temporal", Some("/Applications/Temporal.app")),
            app("com.apple.dock", "Dock", Some("/Applications/Dock.app")),
        ];
        assert!(select_quittable(apps, &HashSet::new(), &home()).is_empty());
    }

    #[test]
    fn never_quits_system_coreservices_agents() {
        // A UI agent under CoreServices is outside every quittable root even
        // without appearing on the denylist.
        let apps = vec![app(
            "com.apple.dontrelaunch",
            "SomeAgent",
            Some("/System/Library/CoreServices/SomeAgent.app"),
        )];
        assert!(select_quittable(apps, &HashSet::new(), &home()).is_empty());
    }

    #[test]
    fn quits_stock_system_application() {
        let apps =
            vec![app("com.apple.Notes", "Notes", Some("/System/Applications/Notes.app"))];
        assert_eq!(select_quittable(apps, &HashSet::new(), &home()).len(), 1);
    }

    #[test]
    fn quits_home_applications() {
        let apps = vec![app(
            "com.example.Home",
            "HomeApp",
            Some("/Users/tester/Applications/HomeApp.app"),
        )];
        assert_eq!(select_quittable(apps, &HashSet::new(), &home()).len(), 1);
    }

    #[test]
    fn skips_non_bundled_and_pathless_processes() {
        let apps = vec![
            app("", "lsof", None),
            app("notabundleid", "weird", Some("/Applications/Weird.app")),
            app("com.example.NoPath", "NoPath", None),
        ];
        assert!(select_quittable(apps, &HashSet::new(), &home()).is_empty());
    }

    #[test]
    fn output_is_sorted_and_deduped() {
        let apps = vec![
            app("com.b.app", "B", Some("/Applications/B.app")),
            app("com.a.app", "A", Some("/Applications/A.app")),
            app("com.a.app", "A", Some("/Applications/A.app")),
        ];
        let out = select_quittable(apps, &HashSet::new(), &home());
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].bundle_id, "com.a.app");
        assert_eq!(out[1].bundle_id, "com.b.app");
    }

    #[test]
    fn rejects_injection_shaped_bundle_ids() {
        assert!(!looks_like_bundle_id("com.foo\" to quit\ntell application \"Finder"));
        assert!(!looks_like_bundle_id("-x.evil"));
        assert!(!looks_like_bundle_id("noseparator"));
        assert!(looks_like_bundle_id("com.google.Chrome"));
    }
}
