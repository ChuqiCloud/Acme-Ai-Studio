use acme_desktop_core::update::verify_manifest;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 7 {
        eprintln!("usage: verify_manifest <manifest.json> <manifest.json.minisig> <pubkey-base64> <target> <current-version> <artifact-path>");
        std::process::exit(2);
    }
    let manifest = std::fs::read_to_string(&args[1]).expect("read manifest");
    let signature = std::fs::read_to_string(&args[2]).expect("read signature");
    let verified = verify_manifest(&manifest, &signature, args[3].trim(), &args[4], &args[5]).expect("manifest signature verification failed");
    acme_desktop_core::update::verify_artifact_file(std::path::Path::new(&args[6]), &verified.sha256, verified.size)
        .expect("artifact verification failed");
    println!("verified ok: version={} target={} sha256={} size={}", verified.version, verified.target, verified.sha256, verified.size);
}
