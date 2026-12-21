use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

fn collect_files(root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if path.is_dir() {
            if matches!(name_str.as_ref(), "target" | "node_modules" | "dist" | ".git") {
                continue;
            }
            collect_files(&path, out);
        } else if path.is_file() {
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
            if ext == "rs" || name_str == "Cargo.toml" {
                out.push(path);
            }
        }
    }
}

fn compute_native_hash(repo_root: &Path) -> String {
    let mut files = vec![
        repo_root.join("Cargo.toml"),
        repo_root.join("Cargo.lock"),
        repo_root.join("src-tauri/tauri.conf.json"),
        repo_root.join("src-tauri/Cargo.toml"),
        repo_root.join("src-tauri/build.rs"),
    ];
    collect_files(&repo_root.join("src-tauri/src"), &mut files);
    collect_files(&repo_root.join("crates"), &mut files);

    files.retain(|p| p.is_file());
    let mut rel_pairs: Vec<(String, PathBuf)> = files
        .into_iter()
        .map(|p| {
            let rel = p
                .strip_prefix(repo_root)
                .unwrap_or(&p)
                .to_string_lossy()
                .replace('\\', "/");
            (rel, p)
        })
        .collect();
    rel_pairs.sort_by(|a, b| a.0.cmp(&b.0));
    rel_pairs.dedup_by(|a, b| a.0 == b.0);

    let mut hasher = Sha256::new();
    for (rel, path) in rel_pairs {
        let raw = fs::read(&path).unwrap_or_default();
        // Normalize CRLF to LF so Windows and Unix checkouts agree on the native hash.
        let mut norm = Vec::with_capacity(raw.len());
        let mut i = 0;
        while i < raw.len() {
            if raw[i] == b'\r' && i + 1 < raw.len() && raw[i + 1] == b'\n' {
                i += 1;
                continue;
            }
            norm.push(raw[i]);
            i += 1;
        }
        hasher.update(rel.as_bytes());
        hasher.update(b"\n");
        hasher.update(&norm);
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

fn main() {
    println!("cargo:rerun-if-changed=../web/app/dist");
    println!("cargo:rerun-if-changed=../Cargo.toml");
    println!("cargo:rerun-if-changed=../Cargo.lock");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=Cargo.toml");
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src");
    println!("cargo:rerun-if-changed=../crates");

    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".into()));
    let repo_root = manifest_dir.parent().unwrap_or(&manifest_dir);
    let native_hash = compute_native_hash(repo_root);
    println!("cargo:rustc-env=BITCHORD_NATIVE_HASH={native_hash}");

    tauri_build::build()
}
