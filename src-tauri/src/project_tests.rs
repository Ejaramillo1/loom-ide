use super::*;

fn path() -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::env::temp_dir()
        .join(format!(
            "loom-project-test-{}-{}-{nonce}",
            std::process::id(),
            NEXT_ID.fetch_add(1, Ordering::Relaxed)
        ))
        .join("projects.json")
}

#[test]
fn project_lock_is_shared_across_processes() {
    let path = path();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_extension("lock"))
        .unwrap();
    lock.try_lock().unwrap();
    let run_child = |mode: &str| {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "project::tests::project_lock_child",
                "--nocapture",
            ])
            .env("LOOM_PROJECT_LOCK_TEST_PATH", &path)
            .env("LOOM_PROJECT_LOCK_TEST_MODE", mode)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    };
    run_child("locked");
    assert!(!path.exists());
    drop(lock);
    run_child("unlocked");
    assert_eq!(ProjectStore::load(path).unwrap().list().projects.len(), 1);
}

#[test]
fn project_lock_child() {
    let Some(path) = std::env::var_os("LOOM_PROJECT_LOCK_TEST_PATH") else {
        return;
    };
    let mut store = ProjectStore::load(path.into()).unwrap();
    let result = store.create("Child project".into(), String::new());
    match std::env::var("LOOM_PROJECT_LOCK_TEST_MODE").as_deref() {
        Ok("locked") => assert!(result.unwrap_err().contains("cannot be locked")),
        Ok("unlocked") => assert!(result.is_ok()),
        _ => panic!("missing project lock test mode"),
    }
}

#[test]
fn projects_and_explicit_source_links_persist_without_conflating_sources() {
    let path = path();
    let mut store = ProjectStore::load(path.clone()).unwrap();
    assert!(store.list().projects.is_empty());
    let created = store
        .create(" Work ".into(), " Description ".into())
        .unwrap();
    let id = created.active_project_id.unwrap();
    store
        .add_trace_project(&id, "source-a".into(), "same-name".into())
        .unwrap();
    store
        .add_trace_project(&id, "source-b".into(), "same-name".into())
        .unwrap();
    assert!(
        store
            .add_trace_project(&id, "source-a".into(), "same-name".into())
            .is_err()
    );
    let second = store.create("Other".into(), "".into()).unwrap();
    assert_ne!(second.active_project_id.as_deref(), Some(id.as_str()));
    store.select(&id).unwrap();
    let loaded = ProjectStore::load(path).unwrap().list();
    assert_eq!(loaded.active_project_id.as_deref(), Some(id.as_str()));
    assert_eq!(loaded.projects[0].name, "Work");
    assert_eq!(loaded.projects[0].trace_projects.len(), 2);
}

#[test]
fn corrupt_and_external_changes_are_preserved() {
    let path = path();
    let mut store = ProjectStore::load(path.clone()).unwrap();
    store.create("First".into(), "".into()).unwrap();
    fs::write(&path, b"external edit").unwrap();
    assert!(store.create("Second".into(), "".into()).is_err());
    assert_eq!(store.list().projects.len(), 1);
    assert_eq!(fs::read(&path).unwrap(), b"external edit");
    assert!(ProjectStore::load(path.clone()).is_err());
    assert_eq!(fs::read(path).unwrap(), b"external edit");
}

#[test]
fn concurrent_stores_do_not_overwrite_each_other() {
    use std::sync::{Arc, Barrier};
    use std::thread;

    let path = path();
    let first = ProjectStore::load(path.clone()).unwrap();
    let second = ProjectStore::load(path.clone()).unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = [first, second]
        .into_iter()
        .enumerate()
        .map(|(index, mut store)| {
            let barrier = barrier.clone();
            thread::spawn(move || {
                barrier.wait();
                store.create(format!("Project {index}"), String::new())
            })
        })
        .collect();
    let results: Vec<_> = handles
        .into_iter()
        .map(|handle| handle.join().unwrap())
        .collect();
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    assert_eq!(ProjectStore::load(path).unwrap().list().projects.len(), 1);
}

#[test]
fn reload_recovers_from_concurrent_changes_without_losing_either_project() {
    let path = path();
    let mut first = ProjectStore::load(path.clone()).unwrap();
    let mut second = ProjectStore::load(path.clone()).unwrap();
    first.create("First".into(), "".into()).unwrap();
    assert!(second.create("Second".into(), "".into()).is_err());
    assert_eq!(second.reload().unwrap().projects.len(), 1);
    second.create("Second".into(), "".into()).unwrap();
    assert_eq!(ProjectStore::load(path).unwrap().list().projects.len(), 2);
}

#[test]
fn failed_reload_keeps_in_memory_state_and_the_existing_file() {
    let path = path();
    let mut store = ProjectStore::load(path.clone()).unwrap();
    let before = store.create("First".into(), "".into()).unwrap();
    fs::write(&path, b"not valid JSON").unwrap();
    assert!(store.reload().is_err());
    assert_eq!(store.list(), before);
    assert_eq!(fs::read(path).unwrap(), b"not valid JSON");
}

#[test]
fn reload_does_not_replace_state_when_the_project_file_disappears() {
    let path = path();
    let mut store = ProjectStore::load(path.clone()).unwrap();
    let before = store.create("First".into(), "".into()).unwrap();
    let moved = path.with_extension("moved");
    fs::rename(&path, &moved).unwrap();
    assert!(store.reload().unwrap_err().contains("missing"));
    assert_eq!(store.list(), before);
    assert!(moved.exists());
    assert!(!path.exists());
}
