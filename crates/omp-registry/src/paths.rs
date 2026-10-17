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

/// The user's home (`USERPROFILE`, else the profile directory Windows reports; `HOME`, else the
/// passwd entry, elsewhere). Never a path relative to the working directory: without a home
/// there is no OMP config root to read.
fn home_dir() -> PathBuf {
    std::env::home_dir()
        .filter(|p| p.is_absolute())
        .expect("cannot determine the user's home directory")
}

#[cfg(test)]
mod tests {
    #[test]
    fn config_root_is_never_relative_to_the_working_directory() {
        assert!(super::base_config_root().is_absolute());
    }
}
