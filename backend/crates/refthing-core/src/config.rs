use std::path::PathBuf;

use crate::error::CoreError;

pub const DEFAULT_HOST: &str = "127.0.0.1";
pub const DEFAULT_PORT: u16 = 7171;
pub const DEFAULT_DATA_DIR: &str = "./data";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppConfig {
    pub host: String,
    pub port: u16,
    pub data_dir: PathBuf,
    /// Directory with a built frontend to serve as an SPA fallback (the
    /// desktop app points this at the bundled `frontend/dist`; plain server
    /// deployments leave it unset).
    pub static_dir: Option<PathBuf>,
    /// Where every board is kept as a `.ref` file by default (the desktop
    /// app passes `<Documents>\RefThing`; the Settings choice, kept in
    /// the database, overrides it). `None` — plain servers, tests — keeps
    /// no board files unless one is asked for.
    pub boards_dir: Option<PathBuf>,
    /// The version of the app this server runs inside (the desktop app
    /// passes its own; `/api/health` reports it). `None` — a plain server —
    /// reports the server crate's version.
    pub app_version: Option<String>,
    /// The VST host program (`refthing-vst-host`, built from `vst-host/`):
    /// plugins run in it, not in the server. The desktop app passes the one
    /// it ships with. `None` — plain servers, tests — means no plugins.
    pub vst_host: Option<PathBuf>,
    /// Lets `items:fetch` download from this machine's own addresses
    /// (loopback). Off everywhere but the test harnesses, which serve their
    /// pictures locally (`REFTHING_FETCH_LOOPBACK=1`): a dragged address
    /// must never reach a service on this computer.
    pub fetch_loopback: bool,
    /// Where YouTube thumbnails and titles are looked up, in place of
    /// `i.ytimg.com` and `www.youtube.com` — the test harnesses only
    /// (`REFTHING_YOUTUBE_BASE`), which serve them locally.
    pub youtube_base: Option<String>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            host: DEFAULT_HOST.to_string(),
            port: DEFAULT_PORT,
            data_dir: PathBuf::from(DEFAULT_DATA_DIR),
            static_dir: None,
            boards_dir: None,
            app_version: None,
            vst_host: None,
            fetch_loopback: false,
            youtube_base: None,
        }
    }
}

impl AppConfig {
    /// Builds a config from `REFTHING_HOST`, `REFTHING_PORT`,
    /// `REFTHING_DATA_DIR`, `REFTHING_STATIC_DIR`, `REFTHING_BOARDS_DIR` and
    /// `REFTHING_VST_HOST` environment variables (and the test harness's
    /// `REFTHING_FETCH_LOOPBACK` and `REFTHING_YOUTUBE_BASE`), falling back
    /// to defaults.
    ///
    /// # Errors
    /// Returns [`CoreError::Config`] if `REFTHING_PORT` is not a valid `u16`.
    pub fn from_env() -> Result<Self, CoreError> {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, CoreError> {
        let mut config = Self::default();

        if let Some(host) = lookup("REFTHING_HOST").filter(|v| !v.is_empty()) {
            config.host = host;
        }

        if let Some(port) = lookup("REFTHING_PORT").filter(|v| !v.is_empty()) {
            config.port = port.parse::<u16>().map_err(|source| CoreError::Config {
                key: "REFTHING_PORT".to_string(),
                value: port,
                source,
            })?;
        }

        if let Some(dir) = lookup("REFTHING_DATA_DIR").filter(|v| !v.is_empty()) {
            config.data_dir = PathBuf::from(dir);
        }

        if let Some(dir) = lookup("REFTHING_STATIC_DIR").filter(|v| !v.is_empty()) {
            config.static_dir = Some(PathBuf::from(dir));
        }

        if let Some(dir) = lookup("REFTHING_BOARDS_DIR").filter(|v| !v.is_empty()) {
            config.boards_dir = Some(PathBuf::from(dir));
        }

        if let Some(program) = lookup("REFTHING_VST_HOST").filter(|v| !v.is_empty()) {
            config.vst_host = Some(PathBuf::from(program));
        }

        config.fetch_loopback = lookup("REFTHING_FETCH_LOOPBACK").is_some_and(|v| v == "1");
        config.youtube_base = lookup("REFTHING_YOUTUBE_BASE").filter(|v| !v.is_empty());

        Ok(config)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lookup_from<'a>(
        vars: &'a [(&'a str, &'a str)],
    ) -> impl Fn(&str) -> Option<String> + use<'a> {
        move |key| {
            vars.iter()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| (*v).to_string())
        }
    }

    #[test]
    fn defaults_are_applied() {
        let config = AppConfig::default();
        assert_eq!(config.host, "127.0.0.1");
        assert_eq!(config.port, 7171);
        assert_eq!(config.data_dir, PathBuf::from("./data"));
        assert_eq!(config.static_dir, None);
    }

    #[test]
    fn missing_env_vars_fall_back_to_defaults() {
        let config = AppConfig::from_lookup(|_| None).expect("config loads");
        assert_eq!(config, AppConfig::default());
    }

    #[test]
    fn env_overrides_defaults() {
        let vars = [
            ("REFTHING_HOST", "0.0.0.0"),
            ("REFTHING_PORT", "8080"),
            ("REFTHING_DATA_DIR", "/tmp/refthing-test"),
        ];
        let config = AppConfig::from_lookup(lookup_from(&vars)).expect("config loads");
        assert_eq!(config.host, "0.0.0.0");
        assert_eq!(config.port, 8080);
        assert_eq!(config.data_dir, PathBuf::from("/tmp/refthing-test"));
    }

    #[test]
    fn empty_env_vars_are_ignored() {
        let vars = [("REFTHING_HOST", ""), ("REFTHING_PORT", "")];
        let config = AppConfig::from_lookup(lookup_from(&vars)).expect("config loads");
        assert_eq!(config, AppConfig::default());
    }

    #[test]
    fn static_dir_is_loaded_from_env() {
        let vars = [("REFTHING_STATIC_DIR", "frontend/dist")];
        let config = AppConfig::from_lookup(lookup_from(&vars)).expect("config loads");
        assert_eq!(config.static_dir, Some(PathBuf::from("frontend/dist")));

        let vars = [("REFTHING_STATIC_DIR", "")];
        let config = AppConfig::from_lookup(lookup_from(&vars)).expect("config loads");
        assert_eq!(config.static_dir, None);
    }

    #[test]
    fn invalid_port_is_rejected() {
        let vars = [("REFTHING_PORT", "not-a-port")];
        let result = AppConfig::from_lookup(lookup_from(&vars));
        assert!(matches!(result, Err(CoreError::Config { .. })));
    }
}
