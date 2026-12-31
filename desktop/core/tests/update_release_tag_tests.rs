use acme_desktop_core::update::{is_newer_release, parse_manifest, verify_manifest, verify_manifest_with_tag};

const PREVIEW2_MANIFEST: &str = include_str!("fixtures/update-preview2-manifest.json");
const PREVIEW2_SIGNATURE: &str = include_str!("fixtures/update-preview2-manifest.json.minisig");
const PUBLIC_KEY: &str = include_str!("fixtures/update-test.pub");

#[test]
fn preview_tags_order_by_sequence_when_native_versions_match() {
    assert!(is_newer_release("0.2.5", Some("v0.2.5-preview.1"), "0.2.5", Some("v0.2.5-preview.2")).unwrap());
    assert!(!is_newer_release("0.2.5", Some("v0.2.5-preview.2"), "0.2.5", Some("v0.2.5-preview.1")).unwrap());
    assert!(!is_newer_release("0.2.5", Some("v0.2.5-preview.1"), "0.2.5", Some("v0.2.5-preview.1")).unwrap());
    // Preview advances to a formal release of the same native version.
    assert!(is_newer_release("0.2.5", Some("v0.2.5-preview.2"), "0.2.5", Some("v0.2.5")).unwrap());
    // A formal release never downgrades to a preview of the same native version.
    assert!(!is_newer_release("0.2.5", Some("v0.2.5"), "0.2.5", Some("v0.2.5-preview.9")).unwrap());
    // Native version bump upgrades from legacy untagged build.
    assert!(is_newer_release("0.2.4", None, "0.2.5", Some("v0.2.5-preview.1")).unwrap());
    assert!(is_newer_release("0.2.5", Some("v0.2.5-preview.9"), "0.2.6", Some("v0.2.6-preview.1")).unwrap());
    assert!(!is_newer_release("0.2.5", Some("v0.2.5-preview.1"), "0.2.5", None).unwrap());
    assert!(is_newer_release("bad", None, "0.2.5", None).is_err());
}

#[test]
fn signed_preview_manifest_verifies_release_tag_and_android_version_code() {
    let parsed = parse_manifest(PREVIEW2_MANIFEST).unwrap();
    assert_eq!(parsed.release_tag.as_deref(), Some("v0.2.5-preview.2"));
    assert_eq!(parsed.platforms["mobile-android"].version_code, Some(6));
    assert_eq!(parsed.platforms["windows-x86_64"].version_code, None);

    let from_preview1 = verify_manifest_with_tag(
        PREVIEW2_MANIFEST,
        PREVIEW2_SIGNATURE,
        PUBLIC_KEY.trim(),
        "mobile-android",
        "0.2.5",
        Some("v0.2.5-preview.1"),
    )
    .unwrap();
    assert!(from_preview1.update_available);
    assert_eq!(from_preview1.release_tag.as_deref(), Some("v0.2.5-preview.2"));
    assert_eq!(from_preview1.version_code, Some(6));

    let legacy = verify_manifest(PREVIEW2_MANIFEST, PREVIEW2_SIGNATURE, PUBLIC_KEY.trim(), "mobile-android", "0.2.5").unwrap();
    assert!(!legacy.update_available);
}
