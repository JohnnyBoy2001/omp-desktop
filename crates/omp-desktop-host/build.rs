// Common-Controls v6 dependency, same as tauri-build's default app manifest. A workspace build that includes the GUI
// (`cargo build -p omp-desktop -p omp-desktop-host`, `cargo build`/`cargo test --workspace`) unifies tauri's default
// `common-controls-v6` feature into the host's muda (via tray-icon), which then imports `TaskDialogIndirect` from
// comctl32.dll. Only the v6 side-by-side comctl32 exports it, so without this manifest the loader binds the System32
// v5.82 copy and the host dies at startup with 0xC0000139 STATUS_ENTRYPOINT_NOT_FOUND.
const APP_MANIFEST: &str = r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity
        type="win32"
        name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0"
        processorArchitecture="*"
        publicKeyToken="6595b64144ccf1df"
        language="*"
      />
    </dependentAssembly>
  </dependency>
</assembly>"#;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=assets/icon.ico");
    // Exe icon + version info: Explorer, Task Manager's Startup apps (login Run entry) and the toast protocol's
    // DefaultIcon (`"<exe>",0`) all show it. Tray and toast icons are embedded PNGs (see tray.rs, main.rs).
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = tauri_winres::WindowsResource::new();
        res.set_icon("assets/icon.ico")
            .set_manifest(APP_MANIFEST)
            .set("ProductName", "OMP Desktop")
            .set("FileDescription", "OMP Desktop host")
            .set("OriginalFilename", "omp-desktop-host.exe")
            .set("InternalName", "omp-desktop-host");
        res.compile().expect("compile Windows resources");
    }
}
