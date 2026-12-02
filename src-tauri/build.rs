fn main() {
    println!("cargo:rerun-if-env-changed=UPDATE_SERVER_SCHEME");
    println!("cargo:rerun-if-env-changed=UPDATE_SERVER_HOST");
    println!("cargo:rerun-if-env-changed=UPDATE_SERVER_PORT");
    println!("cargo:rerun-if-env-changed=VITE_UPDATER_MIRROR_URLS");
    tauri_build::build()
}
