use std::{env, path::PathBuf, process::Command};

fn run(cmd: &mut Command) {
    let status = cmd
        .status()
        .unwrap_or_else(|e| panic!("failed to spawn {cmd:?}: {e}"));
    assert!(status.success(), "{cmd:?} exited with {status}");
}

fn main() {
    assert_eq!(
        env::var("TARGET").as_deref(),
        Ok("aarch64-apple-darwin"),
        "hs-qwen-metal requires Apple Silicon macOS (aarch64-apple-darwin)"
    );

    println!("cargo:rerun-if-changed=shaders");

    let out_dir = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let air_path = out_dir.join("hs_qwen35.air");
    let metallib_path = out_dir.join("hs_qwen35.metallib");

    // Try -std=metal4.0 first (macOS 26 / Xcode 26+), fallback to -std=metal3.1 if needed
    let std_flag = if Command::new("xcrun")
        .args(["-sdk", "macosx", "metal", "-std=metal4.0", "-v"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
    {
        "-std=metal4.0"
    } else {
        "-std=metal3.1"
    };

    run(Command::new("xcrun")
        .args([
            "-sdk",
            "macosx",
            "metal",
            "-O3",
            "-ffast-math",
            std_flag,
            "-I",
            "shaders",
            "-c",
            "shaders/hs_qwen35.metal",
            "-o",
        ])
        .arg(&air_path));

    run(Command::new("xcrun")
        .args(["-sdk", "macosx", "metallib"])
        .arg(&air_path)
        .arg("-o")
        .arg(&metallib_path));

    for framework in ["Metal", "Foundation"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
