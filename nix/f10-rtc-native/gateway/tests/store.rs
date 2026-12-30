//! The state directory and file on disk: mode and owner checks, the single-instance lock, atomic
//! 0600 writes read back first, O_NOFOLLOW reads, corrupt files moved aside, newer files refused.

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use f10_gateway::signaling::keys::EnvironmentKeys;
use f10_gateway::store::file::{
    Loaded, MAX_STATE_BYTES, STATE_FILE, StateDir, StoreError, corrupt_files,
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

fn load_state(dir: &StateDir) -> State {
    match dir.load(NOW).unwrap() {
        Loaded::State { state, dropped } => {
            assert!(dropped.is_empty(), "{dropped:?}");
            *state
        }
        _ => panic!("state"),
    }
}

#[test]
fn creates_a_private_dir_and_writes_atomically() {
    let root = scratch();
    let dir_path = root.join("nested/gateway");
    let dir = StateDir::open(&dir_path).unwrap();
    assert_eq!(mode(&dir_path), 0o700);
    assert!(matches!(dir.load(NOW).unwrap(), Loaded::Missing));

    let state = dir.first_start(ENV, None).unwrap();
    let file = dir_path.join(STATE_FILE);
    assert_eq!(mode(&file), 0o600);
    assert!(!dir_path.join("gateway.json.tmp").exists());
    let loaded = load_state(&dir);
    assert_eq!(loaded.data, state.data);
    assert_eq!(loaded.keys.public, state.keys.public);

    // A stale temp file from a crash (even a symlink) is replaced, never followed.
    let target = root.join("target-of-tmp");
    fs::write(&target, b"keep").unwrap();
    symlink(&target, dir_path.join("gateway.json.tmp")).unwrap();
    let mut changed = loaded;
    changed.data.settings.topic_prefix = "test".into();
    dir.write(&changed).unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"keep");
    let again = load_state(&dir);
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
    let original = dir.first_start(ENV, None).unwrap();
    let file = dir_path.join(STATE_FILE);
    let good = fs::read_to_string(&file).unwrap();

    let other_keys = EnvironmentKeys::generate().unwrap().to_jwks().unwrap();
    let mismatched = good.replacen(&original.data.keys.sig.d, &other_keys.sig.d, 1);
    for (index, bad) in ["not json", "{}", &mismatched].into_iter().enumerate() {
        fs::write(&file, bad).unwrap();
        let at = NOW + index as u64;
        let Loaded::Reset { moved_to } = dir.load(at).unwrap() else {
            panic!("reset for {bad:.20}")
        };
        let moved_to = moved_to.expect("moved aside");
        assert_eq!(
            moved_to,
            dir_path.join(format!("{STATE_FILE}.corrupt-{at}"))
        );
        assert_eq!(fs::read_to_string(&moved_to).unwrap(), bad);
        assert!(!file.exists());
        let fresh = dir.first_start(ENV, Some(at)).unwrap();
        assert_ne!(
            fresh.keys.public, original.keys.public,
            "new keys: everyone re-pairs"
        );
        assert_eq!(fresh.data.reset_at, Some(at));
        assert!(fresh.data.devices.is_empty());
    }
    assert_eq!(corrupt_files(&dir_path).len(), 3);
}

/// Only a true first start is `Missing` (S5 review F4): once a gateway wrote a state here, a
/// deleted state file, or one moved aside earlier, is a reset.
#[test]
fn a_missing_state_after_a_gateway_ran_is_a_reset() {
    let root = scratch();
    let dir_path = root.join("gateway");
    let dir = StateDir::open(&dir_path).unwrap();
    assert!(matches!(dir.load(NOW).unwrap(), Loaded::Missing));
    dir.first_start(ENV, None).unwrap();
    fs::remove_file(dir_path.join(STATE_FILE)).unwrap();
    assert!(matches!(
        dir.load(NOW).unwrap(),
        Loaded::Reset { moved_to: None }
    ));

    // A state from before the marker gets it on load.
    dir.first_start(ENV, None).unwrap();
    fs::remove_file(dir_path.join("started")).unwrap();
    load_state(&dir);
    fs::remove_file(dir_path.join(STATE_FILE)).unwrap();
    assert!(matches!(
        dir.load(NOW).unwrap(),
        Loaded::Reset { moved_to: None }
    ));

    // A moved-aside corrupt state alone is evidence too.
    let other = root.join("other");
    let dir = StateDir::open(&other).unwrap();
    fs::write(other.join(format!("{STATE_FILE}.corrupt-1")), b"x").unwrap();
    assert!(matches!(
        dir.load(NOW).unwrap(),
        Loaded::Reset { moved_to: None }
    ));
}

#[test]
fn a_newer_state_refuses_the_start_and_stays_put() {
    let root = scratch();
    let dir_path = root.join("gateway");
    let dir = StateDir::open(&dir_path).unwrap();
    dir.first_start(ENV, None).unwrap();
    let file = dir_path.join(STATE_FILE);
    let good = fs::read_to_string(&file).unwrap();
    for newer in [
        good.replacen("\"v\": 1", "\"v\": 2", 1),
        good.replacen("\"v\": 1", "\"v\": 1, \"later\": true", 1),
    ] {
        fs::write(&file, &newer).unwrap();
        let error = dir.load(NOW).err().expect("refused");
        assert!(matches!(error, StoreError::Newer { .. }), "{error}");
        assert!(
            error
                .to_string()
                .contains(&format!("{} was written by a newer", file.display()))
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), newer, "left untouched");
    }
    assert!(corrupt_files(&dir_path).is_empty());

    // An oversized file was never written by this gateway: refused, not reset.
    let big = fs::File::create(&file).unwrap();
    big.set_len(MAX_STATE_BYTES as u64 + 1).unwrap();
    assert!(matches!(dir.load(NOW), Err(StoreError::Unsafe(_))));
    assert!(file.exists());
}

#[test]
fn a_dropped_record_keeps_the_keys_and_leaves_the_file() {
    let root = scratch();
    let dir = StateDir::open(&root.join("gateway")).unwrap();
    let mut state = dir.first_start(ENV, None).unwrap();
    let scopes = vec!["orchestration:read".to_owned()];
    let (link, _) = state
        .create_link(Subject::Device, None, scopes, 60_000, "admin", NOW)
        .unwrap();
    let device = state
        .pair_device(
            &link.id,
            &EnvironmentKeys::generate().unwrap().public,
            None,
            NOW,
        )
        .unwrap();
    dir.write(&state).unwrap();
    let file = root.join("gateway").join(STATE_FILE);
    let text = fs::read_to_string(&file).unwrap();
    fs::write(
        &file,
        text.replacen("\"orchestration:read\"", "\"review:write\"", 1),
    )
    .unwrap();
    let Loaded::State {
        state: loaded,
        dropped,
    } = dir.load(NOW).unwrap()
    else {
        panic!("state")
    };
    assert_eq!(
        dropped,
        vec![format!(
            "device {} was invalid and was dropped",
            device.session_id
        )]
    );
    assert_eq!(loaded.keys.public, state.keys.public);
    assert!(loaded.data.devices.is_empty());
    dir.write(&loaded).unwrap();
    assert!(
        !fs::read_to_string(&file)
            .unwrap()
            .contains(&device.session_id)
    );
}

#[test]
fn never_writes_what_it_would_not_read_back() {
    let root = scratch();
    let dir = StateDir::open(&root.join("gateway")).unwrap();
    let mut state = dir.first_start(ENV, None).unwrap();
    let file = root.join("gateway").join(STATE_FILE);
    let before = fs::read(&file).unwrap();
    let scopes = vec!["orchestration:read".to_owned()];
    let (link, _) = state
        .create_link(Subject::Device, None, scopes, 60_000, "admin", NOW)
        .unwrap();
    let device = state
        .pair_device(
            &link.id,
            &EnvironmentKeys::generate().unwrap().public,
            None,
            NOW,
        )
        .unwrap();

    let mut bad = State::decode(&fs::read(&file).unwrap()).unwrap().state;
    bad.data.devices.push(device.clone());
    bad.data.devices[0].label = Some("a\u{202E}b".into());
    assert!(matches!(dir.write(&bad), Err(StoreError::WontWrite(_))));
    assert_eq!(fs::read(&file).unwrap(), before);

    let mut huge = State::decode(&before).unwrap().state;
    let copies = MAX_STATE_BYTES / 600;
    huge.data.devices = vec![device; copies];
    assert!(matches!(dir.write(&huge), Err(StoreError::WontWrite(_))));
    assert_eq!(fs::read(&file).unwrap(), before);
}

#[test]
fn an_empty_environment_id_is_refused() {
    let dir = StateDir::open(&scratch().join("gateway")).unwrap();
    assert!(dir.first_start("  ", None).is_err());
}

/// The first gateways recorded an import of Node's keys; their files still load, as they are.
#[test]
fn an_old_import_record_is_ignored() {
    let root = scratch();
    let dir = StateDir::open(&root.join("gateway")).unwrap();
    let state = dir.first_start(ENV, None).unwrap();
    let file = root.join("gateway").join(STATE_FILE);
    let mut old: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    old["imported"] = serde_json::json!({ "keysFrom": "/x", "at": NOW });
    old["nodeKeyFilePending"] = serde_json::json!(true);
    fs::write(&file, old.to_string()).unwrap();
    let loaded = load_state(&dir);
    assert_eq!(loaded.data, state.data);
}

#[test]
fn devices_survive_a_round_trip() {
    let root = scratch();
    let dir = StateDir::open(&root.join("gateway")).unwrap();
    let mut state: State = dir.first_start(ENV, None).unwrap();
    let scopes = vec!["orchestration:read".to_owned(), "access:read".to_owned()];
    let (link, code) = state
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
    assert!(!text.contains(&code), "pairing codes are never stored");
    let loaded = load_state(&dir);
    assert_eq!(loaded.device(&device.session_id), Some(&device));
    assert_eq!(loaded.link(&open_link.id), Some(&open_link));
}
