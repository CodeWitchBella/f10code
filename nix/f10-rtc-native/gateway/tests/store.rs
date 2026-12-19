//! The state directory and file on disk: mode and owner checks, the single-instance lock, atomic
//! 0600 writes, O_NOFOLLOW reads, corrupt files moved aside, and the one-time key import.

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use f10_gateway::signaling::keys::EnvironmentKeys;
use f10_gateway::store::file::{
    Loaded, NODE_KEY_FILE, STATE_FILE, StateDir, StoreError, corrupt_files,
};
use f10_gateway::store::{State, Subject};

const ENV: &str = "6f1a9c2e-3b4d-4e5f-8a7b-0c1d2e3f4a5b";
const NOW: u64 = 1_800_000_000_000;

/// A fresh directory under cargo's per-target temp dir (never /tmp).
fn scratch() -> PathBuf {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "store-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn mode(path: &Path) -> u32 {
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
}

fn write_node_keys(node: &Path, keys: &EnvironmentKeys) -> PathBuf {
    let path = node.join(NODE_KEY_FILE);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, serde_json::to_vec(&keys.to_jwks().unwrap()).unwrap()).unwrap();
    path
}

#[test]
fn creates_a_private_dir_and_writes_atomically() {
    let root = scratch();
    let dir_path = root.join("nested/gateway");
    let dir = StateDir::open(&dir_path).unwrap();
    assert_eq!(mode(&dir_path), 0o700);
    assert!(matches!(dir.load(NOW).unwrap(), Loaded::Missing));

    let state = dir.first_start(&root.join("node"), ENV, None, NOW).unwrap();
    let file = dir_path.join(STATE_FILE);
    assert_eq!(mode(&file), 0o600);
    assert!(!dir_path.join("gateway.json.tmp").exists());
    let Loaded::State(loaded) = dir.load(NOW).unwrap() else {
        panic!("state")
    };
    assert_eq!(loaded.data, state.data);
    assert_eq!(loaded.keys.public, state.keys.public);

    // A stale temp file from a crash (even a symlink) is replaced, never followed.
    let target = root.join("target-of-tmp");
    fs::write(&target, b"keep").unwrap();
    symlink(&target, dir_path.join("gateway.json.tmp")).unwrap();
    let mut changed = *loaded;
    changed.data.settings.topic_prefix = "test".into();
    dir.write(&changed).unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"keep");
    let Loaded::State(again) = dir.load(NOW).unwrap() else {
        panic!("state")
    };
    assert_eq!(again.data.settings.topic_prefix, "test");
}

#[test]
fn refuses_unsafe_dirs_and_a_second_instance() {
    let root = scratch();
    let open = root.join("open");
    fs::create_dir(&open).unwrap();
    fs::set_permissions(&open, fs::Permissions::from_mode(0o750)).unwrap();
    assert!(matches!(StateDir::open(&open), Err(StoreError::Unsafe(_))));

    let real = root.join("real");
    fs::create_dir(&real).unwrap();
    fs::set_permissions(&real, fs::Permissions::from_mode(0o700)).unwrap();
    let link = root.join("link");
    symlink(&real, &link).unwrap();
    assert!(matches!(StateDir::open(&link), Err(StoreError::Unsafe(_))));

    let first = StateDir::open(&real).unwrap();
    assert!(matches!(
        StateDir::open(&real),
        Err(StoreError::AlreadyRunning)
    ));
    drop(first);
    assert!(StateDir::open(&real).is_ok());
}

#[test]
fn a_symlinked_state_file_is_refused_not_followed() {
    let root = scratch();
    let dir_path = root.join("gateway");
    let dir = StateDir::open(&dir_path).unwrap();
    let elsewhere = root.join("elsewhere.json");
    fs::write(&elsewhere, b"{}").unwrap();
    symlink(&elsewhere, dir_path.join(STATE_FILE)).unwrap();
    assert!(matches!(dir.load(NOW), Err(StoreError::Unsafe(_))));
    assert_eq!(fs::read(&elsewhere).unwrap(), b"{}");
}

#[test]
fn corrupt_state_is_moved_aside_and_starts_fresh() {
    let root = scratch();
    let dir_path = root.join("gateway");
    let dir = StateDir::open(&dir_path).unwrap();
    let original = dir.first_start(&root.join("node"), ENV, None, NOW).unwrap();
    let file = dir_path.join(STATE_FILE);
    let good = fs::read_to_string(&file).unwrap();

    let other_keys = EnvironmentKeys::generate().unwrap().to_jwks().unwrap();
    let mismatched = good.replacen(&original.data.keys.sig.d, &other_keys.sig.d, 1);
    let unknown_field = good.replacen("\"v\": 1", "\"v\": 1, \"later\": true", 1);
    for (index, bad) in ["not json", "{}", &mismatched, &unknown_field]
        .into_iter()
        .enumerate()
    {
        fs::write(&file, bad).unwrap();
        let at = NOW + index as u64;
        let Loaded::Reset { moved_to } = dir.load(at).unwrap() else {
            panic!("reset for {bad:.20}")
        };
        assert_eq!(
            moved_to,
            dir_path.join(format!("{STATE_FILE}.corrupt-{at}"))
        );
        assert_eq!(fs::read_to_string(&moved_to).unwrap(), bad);
        assert!(!file.exists());
        let fresh = dir
            .first_start(&root.join("node"), ENV, Some(at), at)
            .unwrap();
        assert_ne!(
            fresh.keys.public, original.keys.public,
            "new keys: everyone re-pairs"
        );
        assert_eq!(fresh.data.reset_at, Some(at));
        assert!(fresh.data.devices.is_empty());
    }
    assert_eq!(corrupt_files(&dir_path).len(), 4);
}

#[test]
fn imports_node_keys_once_and_deletes_the_key_file() {
    let root = scratch();
    let node = root.join("userdata");
    let node_keys = EnvironmentKeys::generate().unwrap();
    let key_file = write_node_keys(&node, &node_keys);
    // Node's settings are never read (DECISIONS round 5).
    fs::write(
        node.join("settings.json"),
        br#"{"rtcRemoteAccessEnabled":true,"rtcSignaling":{"ntfyUrl":"https://ntfy.example.org"}}"#,
    )
    .unwrap();

    let dir = StateDir::open(&root.join("gateway")).unwrap();
    let state = dir.first_start(&node, ENV, None, NOW).unwrap();
    assert_eq!(state.keys.public, node_keys.public);
    assert_eq!(state.keys.kid, node_keys.kid);
    assert_eq!(state.data.imported.as_ref().map(|i| i.at), Some(NOW));
    assert!(!key_file.exists(), "deleted after the state write");
    assert!(!state.data.settings.remote_enabled && state.data.settings.ntfy_url.is_empty());
    assert!(node.join("settings.json").exists());
    let Loaded::State(loaded) = dir.load(NOW).unwrap() else {
        panic!("state")
    };
    assert_eq!(loaded.keys.public, node_keys.public);
}

#[test]
fn a_key_file_failing_the_point_check_gives_fresh_keys() {
    let root = scratch();
    let node = root.join("userdata");
    let node_keys = EnvironmentKeys::generate().unwrap();
    let mut jwks = node_keys.to_jwks().unwrap();
    jwks.kem.y = EnvironmentKeys::generate()
        .unwrap()
        .to_jwks()
        .unwrap()
        .kem
        .y;
    let key_file = node.join(NODE_KEY_FILE);
    fs::create_dir_all(key_file.parent().unwrap()).unwrap();
    fs::write(&key_file, serde_json::to_vec(&jwks).unwrap()).unwrap();

    let dir = StateDir::open(&root.join("gateway")).unwrap();
    let state = dir.first_start(&node, ENV, None, NOW).unwrap();
    assert_ne!(state.keys.public, node_keys.public);
    assert!(state.data.imported.is_none());
    assert!(
        !key_file.exists(),
        "a downgraded Node must not find the old keys either"
    );
}

#[test]
fn no_key_file_generates_keys_and_pins_the_environment() {
    let root = scratch();
    let dir = StateDir::open(&root.join("gateway")).unwrap();
    let state = dir
        .first_start(&root.join("missing"), ENV, None, NOW)
        .unwrap();
    assert!(state.data.imported.is_none());
    assert_eq!(state.environment_id(), ENV);
    assert!(
        dir.first_start(&root.join("missing"), "  ", None, NOW)
            .is_err()
    );
}

#[test]
fn devices_survive_a_round_trip() {
    let root = scratch();
    let dir = StateDir::open(&root.join("gateway")).unwrap();
    let mut state: State = dir.first_start(&root.join("node"), ENV, None, NOW).unwrap();
    let scopes = vec!["orchestration:read".to_owned(), "access:read".to_owned()];
    let (link, _code) = state
        .create_link(
            Subject::Device,
            Some("Phone".into()),
            scopes,
            60_000,
            "admin",
            NOW,
        )
        .unwrap();
    let client = EnvironmentKeys::generate().unwrap();
    let device = state
        .pair_device(&link.id, &client.public, None, NOW)
        .unwrap();
    let (open_link, _) = state
        .create_link(
            Subject::Device,
            None,
            device.scopes.clone(),
            60_000,
            &device.session_id,
            NOW,
        )
        .unwrap();
    dir.write(&state).unwrap();
    let text = fs::read_to_string(root.join("gateway").join(STATE_FILE)).unwrap();
    assert!(!text.contains(&_code), "pairing codes are never stored");
    let Loaded::State(loaded) = dir.load(NOW).unwrap() else {
        panic!("state")
    };
    assert_eq!(loaded.device(&device.session_id), Some(&device));
    assert_eq!(loaded.link(&open_link.id), Some(&open_link));
}
