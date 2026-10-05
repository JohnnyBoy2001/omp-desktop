//! OMP config-root paths shared by every profile.

use std::path::PathBuf;

/// OMP's base config root: `<home>/<PI_CONFIG_DIR or ".omp">` (upstream `getBaseConfigRoot`).
pub fn base_config_root() -> PathBuf {
    let dir_name = std::env::var_os("PI_CONFIG_DIR")
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| ".omp".into());
    home_dir().join(dir_name)
}

/// Profile-independent discovery directory: `<base config root>/run/collab-hosts`.
pub fn collab_hosts_dir() -> PathBuf {
    base_config_root().join("run").join("collab-hosts")
}

fn home_dir() -> PathBuf {
    #[cfg(windows)]
    let var = "USERPROFILE";
    #[cfg(not(windows))]
    let var = "HOME";
    std::env::var_os(var)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}
