use acme_desktop_core::cache::DiskCache;
use acme_desktop_core::grants::{GrantError, GrantStore};
use acme_desktop_core::handoff::{export_file, import_file};
use acme_desktop_core::upload::{base64_decode, base64_encode, part_len, plan_upload, resume_plan, sha256_hex};
use std::fs;
use std::path::PathBuf;

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("acme-desktop-test-{}-{}", name, std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn grant_store_refuses_ungranted_and_escaping_paths() {
    let root = temp_dir("grants");
    let granted = root.join("granted");
    let other = root.join("other");
    fs::create_dir_all(&granted).unwrap();
    fs::create_dir_all(&other).unwrap();
    fs::write(granted.join("note.txt"), b"hello").unwrap();
    fs::write(other.join("secret.txt"), b"secret").unwrap();

    let mut store = GrantStore::new();
    assert_eq!(store.resolve(&granted.join("note.txt")), Err(GrantError::NotGranted));
    assert_eq!(store.grant(&granted.join("note.txt")), Err(GrantError::NotADirectory));
    let canonical_root = store.grant(&granted).unwrap();
    assert_eq!(store.resolve(&granted.join("note.txt")), Ok(fs::canonicalize(granted.join("note.txt")).unwrap()));
    assert_eq!(store.resolve(&other.join("secret.txt")), Err(GrantError::EscapesGrant));
    // ".." cannot widen a grant even though it lexically contains the granted root.
    assert_eq!(store.resolve(&granted.join("..").join("other").join("secret.txt")), Err(GrantError::EscapesGrant));

    let mut persisted = GrantStore::load(&root.join("grants.json"));
    assert!(persisted.roots().is_empty());
    persisted.grant(&granted).unwrap();
    persisted.save(&root.join("grants.json")).unwrap();
    let reloaded = GrantStore::load(&root.join("grants.json"));
    assert!(reloaded.is_granted(&canonical_root));
    assert!(store.revoke(&canonical_root));
    assert!(!store.revoke(&canonical_root));
    assert_eq!(store.read_file(&granted.join("note.txt"), 1024), Err(GrantError::NotGranted));

    let store = reloaded;
    assert_eq!(store.read_file(&granted.join("note.txt"), 1024).unwrap(), b"hello");
    assert_eq!(store.read_file(&granted.join("note.txt"), 2), Err(GrantError::TooLarge));
    assert_eq!(
        store.file_summary(&granted.join("note.txt"), 1024).unwrap(),
        (5, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824".to_string()),
    );
    assert_eq!(store.file_summary(&granted.join("note.txt"), 2), Err(GrantError::TooLarge));
    assert_eq!(store.file_summary(&other.join("secret.txt"), 1024), Err(GrantError::EscapesGrant));
    assert_eq!(store.list(&granted).unwrap().iter().map(|e| e.name.clone()).collect::<Vec<_>>(), vec!["note.txt"]);
    let (chunk, total, name) = store.read_chunk(&granted.join("note.txt"), 1, 3).unwrap();
    assert_eq!((chunk.as_slice(), total, name.as_str()), (&b"ell"[..], 5, "note.txt"));
    assert!(store.read_chunk(&granted.join("note.txt"), 9, 2).is_err());
    assert!(store.read_chunk(&other.join("secret.txt"), 0, 2).is_err());
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn grant_store_write_refuses_traversal_and_overwrite_unless_allowed() {
    let root = temp_dir("write");
    let dir = root.join("out");
    fs::create_dir_all(&dir).unwrap();
    let mut store = GrantStore::new();
    store.grant(&dir).unwrap();

    let written = store.write_file(&dir, "export.mp4", b"abc", false).unwrap();
    assert_eq!(fs::read(&written).unwrap(), b"abc");
    assert_eq!(store.write_file(&dir, "export.mp4", b"new", false), Err(GrantError::AlreadyExists));
    store.write_file(&dir, "export.mp4", b"new", true).unwrap();
    assert_eq!(fs::read(&written).unwrap(), b"new");
    assert_eq!(store.write_file(&dir, "../escape.txt", b"x", false), Err(GrantError::InvalidName));
    assert_eq!(store.write_file(&dir, "sub/escape.txt", b"x", false), Err(GrantError::InvalidName));
    assert_eq!(store.write_file(&root, "escape.txt", b"x", false), Err(GrantError::EscapesGrant));
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn upload_plan_and_resume_match_server_semantics() {
    let plan = plan_upload(10, Some(4)).unwrap();
    assert_eq!(plan.total_chunks, 3);
    assert_eq!(part_len(&plan, 1), 4);
    assert_eq!(part_len(&plan, 3), 2);
    assert_eq!(part_len(&plan, 4), 0);

    let resume = resume_plan(&plan, &[1, 3, 3, 99]);
    assert_eq!(resume.missing_parts, vec![2]);
    assert_eq!(resume.received_bytes, 6);
    assert_eq!(resume.total_bytes, 10);

    let whole = plan_upload(3, None).unwrap();
    assert_eq!((whole.chunk_size, whole.total_chunks), (3, 1));
    assert_eq!(plan_upload(0, None), Err("EMPTY_FILE"));
    assert_eq!(plan_upload(512 * 1024 * 1024 + 1, None), Err("TOO_LARGE"));
    assert_eq!(plan_upload(10, Some(0)), Err("INVALID_CHUNK_SIZE"));
    assert_eq!(plan_upload(10, Some(4 * 1024 * 1024 + 1)), Err("INVALID_CHUNK_SIZE"));
}

#[test]
fn upload_base64_and_sha256_match_known_vectors() {
    assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert_eq!(base64_encode(b""), "");
    assert_eq!(base64_encode(b"f"), "Zg==");
    assert_eq!(base64_encode(b"fo"), "Zm8=");
    assert_eq!(base64_encode(b"foo"), "Zm9v");
    assert_eq!(base64_encode(b"hello"), "aGVsbG8=");
    assert_eq!(base64_decode("aGVsbG8=").unwrap(), b"hello");
    assert_eq!(base64_decode("aGVs\r\nbG8=").unwrap(), b"hello");
    assert_eq!(base64_decode("abc"), None);
    assert_eq!(base64_decode("ab$d"), None);
}

#[test]
fn disk_cache_is_bounded_and_verifies_checksums() {
    let root = temp_dir("cache");
    let mut cache = DiskCache::open(&root, 2, 10).unwrap();
    let mut evictions = 0;
    let cs_a = cache.put("p:f1", b"12345", &mut evictions).unwrap();
    cache.put("p:f2", b"67890", &mut evictions).unwrap();
    assert_eq!(cache.get("p:f1", Some(&cs_a)).unwrap(), Some(b"12345".to_vec()));
    assert_eq!(cache.get("p:missing", None).unwrap(), None);
    // Third entry over the entry limit evicts the least recently used one (f2, touched before f1).
    cache.put("p:f3", b"abc", &mut evictions).unwrap();
    assert!(evictions >= 1);
    assert_eq!(cache.get("p:f2", None).unwrap(), None);
    assert_eq!(cache.get("p:f1", Some(&cs_a)).unwrap(), Some(b"12345".to_vec()));
    // A wrong checksum drops the cached copy instead of serving corrupt bytes.
    assert_eq!(cache.get("p:f1", Some("deadbeef")).unwrap(), None);
    assert_eq!(cache.get("p:f1", None).unwrap(), None);
    // Invalid keys and oversized entries are refused before touching the filesystem.
    assert!(cache.put("../escape", b"x", &mut evictions).is_err());
    assert!(cache.put("p:big", &vec![1u8; 11], &mut evictions).is_err());
    cache.clear();
    assert_eq!(cache.stats(0, 0, 0).entries, 0);
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn handoff_export_verifies_checksum_and_import_reads_only_granted_files() {
    let root = temp_dir("handoff");
    let out = root.join("exports");
    fs::create_dir_all(&out).unwrap();
    let mut grants = GrantStore::new();
    grants.grant(&out).unwrap();
    let bytes = b"fake-mp4-bytes";
    let checksum = sha256_hex(bytes);
    let exported = export_file(&grants, &out, "cut-r1.mp4", bytes, Some(&checksum), false).unwrap();
    assert_eq!(exported.checksum, checksum);
    assert_eq!(fs::read(&exported.path).unwrap(), bytes);
    assert!(export_file(&grants, &out, "cut-r1.mp4", bytes, Some("0000"), true).is_err());
    assert!(export_file(&grants, &root, "escape.mp4", bytes, None, false).is_err());

    let zip = out.join("package.zip");
    fs::write(&zip, [b'P', b'K', 3, 4, 0, 0]).unwrap();
    let imported = import_file(&grants, &zip).unwrap();
    assert_eq!(imported.name, "package.zip");
    assert!(imported.looks_like_zip);
    assert_eq!(imported.byte_size, 6);
    let outside = root.join("outside.txt");
    fs::write(&outside, b"x").unwrap();
    assert_eq!(import_file(&grants, &outside).unwrap_err(), GrantError::EscapesGrant);
    fs::remove_dir_all(&root).unwrap();
}
