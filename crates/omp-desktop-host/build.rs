fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=assets/icon.ico");
    // Exe icon + version info: Explorer, Task Manager's Startup apps (login Run entry) and the toast protocol's
    // DefaultIcon (`"<exe>",0`) all show it. Tray and toast icons are embedded PNGs (see tray.rs, main.rs).
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = tauri_winres::WindowsResource::new();
        res.set_icon("assets/icon.ico")
            .set("ProductName", "OMP Desktop")
            .set("FileDescription", "OMP Desktop host")
            .set("OriginalFilename", "omp-desktop-host.exe")
            .set("InternalName", "omp-desktop-host");
        res.compile().expect("compile Windows resources");
    }
}
