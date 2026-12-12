fn main() {
    println!("cargo:rerun-if-changed=../dist");
    let profile = std::env::var("PROFILE").unwrap_or_default();
    if profile == "release" {
        if std::env::var("CARGO_FEATURE_CUSTOM_PROTOCOL").is_err() {
            panic!(
                "Refusing to build a release binary without `--features custom-protocol`. \
                 Without `custom-protocol`, Tauri connects to devUrl (http://127.0.0.1:1420) \
                 instead of serving embedded ../dist assets."
            );
        }
        if !std::path::Path::new("../dist/index.html").is_file() {
            panic!(
                "Refusing to build a release binary because ../dist/index.html is missing. \
                 Run `npm run build` before building the release binary."
            );
        }
    }
    // Unit-test executables also need Common Controls v6. tauri-build embeds
    // the application resource in the main binary, but not the test harness.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        let attributes = tauri_build::Attributes::new()
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
        tauri_build::try_build(attributes).expect("Could not build Windows resources");
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
    } else {
        tauri_build::build();
    }
}
