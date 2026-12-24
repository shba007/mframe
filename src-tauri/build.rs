fn main() {
    // The version comes from package.json; without this a rebuild keeps the old one in the exe.
    println!("cargo:rerun-if-changed=../package.json");
    tauri_build::build()
}
