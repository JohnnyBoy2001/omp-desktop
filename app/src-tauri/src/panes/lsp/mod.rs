//! Code navigation for the Files tab: language servers (typescript-language-server,
//! roslyn-language-server, or servers from the `lsp.servers` setting) run as children of the GUI,
//! one per `(server id, project root)`, started lazily by the first navigation request and killed
//! with their job object when replaced or when the GUI exits.
//!
//! The server list comes from OMP Desktop's settings (`lsp.servers` in the host-stored
//! `settings.json`); the UI owns those settings and pushes them here with `lsp_configure`.

mod config;
mod locations;
mod rpc;
mod server;
mod spawn;
mod uri;

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, EventTarget, State};

use self::{
    config::{CSHARP, ServerConfig, TYPESCRIPT},
    locations::LspLocation,
    server::{Notify, Server},
};
use super::{
    MAIN_WEBVIEW, PanesState,
    error::{CmdError, CmdResult},
    fs::{MAX_TEXT_BYTES, blocking},
    paths::{canonical_root, simplify},
    text,
};

pub const LSP_STATUS_EVENT: &str = "lsp-status";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LspState {
    Unsupported,
    Missing,
    Idle,
    Starting,
    Ready,
    Error,
}

/// A running server is keyed by its id and project root.
type Key = (String, PathBuf);

/// The server of one key. `start` serializes starting it; `server` is held only briefly, so a
/// close reaches every running server without waiting for one that is starting.
#[derive(Default)]
struct Slot {
    start: Mutex<()>,
    server: Mutex<Option<Arc<Server>>>,
}

/// Last reported state per key (`idle` when absent).
type States = Arc<Mutex<HashMap<Key, (LspState, Option<String>)>>>;

pub struct Lsp {
    servers: Mutex<Vec<ServerConfig>>,
    slots: Mutex<HashMap<Key, Arc<Slot>>>,
    states: States,
    /// Per-document operation locks by URI (see `with_document`); dropped when unused.
    documents: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl Default for Lsp {
    fn default() -> Self {
        Self {
            servers: Mutex::new(config::builtins()),
            slots: Mutex::default(),
            states: States::default(),
            documents: Mutex::default(),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusEvent {
    server_id: String,
    root: String,
    state: LspState,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

fn set_state(
    app: &AppHandle,
    states: &States,
    key: &Key,
    state: LspState,
    message: Option<String>,
) {
    states.lock().insert(key.clone(), (state, message.clone()));
    let _ = app.emit_to(
        EventTarget::webview(MAIN_WEBVIEW),
        LSP_STATUS_EVENT,
        StatusEvent {
            server_id: key.0.clone(),
            root: key.1.to_string_lossy().into_owned(),
            state,
            message,
        },
    );
}

/// What a request for one file resolves to.
struct Target {
    config: ServerConfig,
    language_id: String,
    file: PathBuf,
    files_root: PathBuf,
    project_root: PathBuf,
}

impl Target {
    fn key(&self) -> Key {
        (self.config.id.clone(), self.project_root.clone())
    }
}

fn unsupported(path: &Path) -> CmdError {
    CmdError::new(
        "unsupported",
        format!("No language server is configured for {}", path.display()),
    )
}

fn missing(config: &ServerConfig) -> CmdError {
    CmdError::new("lsp_missing", missing_message(config))
}

fn missing_message(config: &ServerConfig) -> String {
    let mut message = format!(
        "{} is not installed (`{}` not found).",
        config.name, config.command
    );
    if let Some(install) = &config.install_command {
        message.push_str(&format!(" Install it with: {install}"));
    }
    message
}

impl Lsp {
    fn target(&self, root: &str, path: &str) -> CmdResult<Option<Target>> {
        let files_root = canonical_root(root)?;
        let file = simplify(PathBuf::from(path));
        if !file.is_absolute() {
            return Err(CmdError::invalid(format!(
                "path must be absolute: {path:?}"
            )));
        }
        let servers = self.servers.lock();
        let Some((config, language_id)) = config::for_file(&servers, &file) else {
            return Ok(None);
        };
        Ok(Some(Target {
            project_root: config::project_root(&file, &files_root, &config.root_markers),
            config: config.clone(),
            language_id: language_id.to_owned(),
            file,
            files_root,
        }))
    }

    /// The running server for `target`, starting it (blocking until ready) when there is none
    /// or the previous one exited.
    fn server(&self, app: &AppHandle, target: &Target) -> CmdResult<Arc<Server>> {
        let program =
            spawn::find_program(&target.config.command).ok_or_else(|| missing(&target.config))?;
        let key = target.key();
        let slot = self.slots.lock().entry(key.clone()).or_default().clone();
        let _starting = slot.start.lock();
        let current = slot.server.lock().clone();
        if let Some(server) = current.filter(|s| s.alive()) {
            return Ok(server);
        }
        // A crashed server is dropped (its job kills any leftovers) and replaced.
        slot.server.lock().take();
        let notify: Notify = {
            let app = app.clone();
            let states = self.states.clone();
            let key = key.clone();
            Arc::new(move |state, message| set_state(&app, &states, &key, state, message))
        };
        match Server::start(
            target.config.clone(),
            &program,
            &target.project_root,
            notify.clone(),
        ) {
            Ok(server) => {
                *slot.server.lock() = Some(server.clone());
                Ok(server)
            }
            Err(err) => {
                notify(LspState::Error, Some(err.message.clone()));
                Err(err)
            }
        }
    }

    /// Runs `f` holding `file`'s operation lock, so a sync together with the queries that rely
    /// on its text, and closing the document, never interleave with another operation on it. A
    /// request holds the lock while its server starts too, so a close sent meanwhile waits and
    /// then also reaches the new server.
    fn with_document<T>(&self, file: &Path, f: impl FnOnce() -> T) -> T {
        let key = uri::from_path(file);
        let lock = self
            .documents
            .lock()
            .entry(key.clone())
            .or_default()
            .clone();
        let result = {
            let _guard = lock.lock();
            f()
        };
        let mut documents = self.documents.lock();
        // Only the map and this call hold it: nobody else uses or waits for it.
        if Arc::strong_count(&lock) == 2 {
            documents.remove(&key);
        }
        result
    }

    fn status(&self, root: &str, path: &str) -> CmdResult<LspStatus> {
        let Some(target) = self.target(root, path)? else {
            return Ok(LspStatus {
                server: None,
                state: LspState::Unsupported,
                message: None,
                root: None,
            });
        };
        let info = Some(LspServerInfo {
            id: target.config.id.clone(),
            name: target.config.name.clone(),
            install_command: target.config.install_command.clone(),
        });
        let root = Some(target.project_root.to_string_lossy().into_owned());
        if spawn::find_program(&target.config.command).is_none() {
            return Ok(LspStatus {
                server: info,
                state: LspState::Missing,
                message: Some(missing_message(&target.config)),
                root,
            });
        }
        let (state, message) = self
            .states
            .lock()
            .get(&target.key())
            .cloned()
            .unwrap_or((LspState::Idle, None));
        Ok(LspStatus {
            server: info,
            state,
            message,
            root,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn request(
        &self,
        app: &AppHandle,
        root: &str,
        path: &str,
        text: Option<String>,
        op: LspOp,
        line: u32,
        character: u32,
    ) -> CmdResult<Locations> {
        let target = self
            .target(root, path)?
            .ok_or_else(|| unsupported(Path::new(path)))?;
        self.with_document(&target.file, || {
            let server = self.server(app, &target)?;
            let (uri, temporary) = open_document(&server, &target, text)?;
            let mut params = json!({
                "textDocument": { "uri": uri },
                "position": { "line": line, "character": character },
            });
            let method = match op {
                LspOp::Definition => "textDocument/definition",
                LspOp::Implementation => "textDocument/implementation",
                LspOp::References => {
                    params["context"] = json!({ "includeDeclaration": false });
                    "textDocument/references"
                }
            };
            let result = server.request(method, params);
            if temporary {
                server.close(&target.file);
            }
            let raw = locations::parse_locations(&result?);
            Ok(Locations {
                locations: locations::finish(raw, &target.files_root, None, |p| {
                    server.open_text(p)
                }),
            })
        })
    }

    fn file_references(
        &self,
        app: &AppHandle,
        root: &str,
        path: &str,
        text: Option<String>,
    ) -> CmdResult<Locations> {
        let target = self
            .target(root, path)?
            .ok_or_else(|| unsupported(Path::new(path)))?;
        let id = target.config.id.as_str();
        if id != TYPESCRIPT && id != CSHARP {
            return Err(CmdError::new(
                "unsupported",
                format!(
                    "Finding the files that use a file is not supported for {}",
                    target.config.name
                ),
            ));
        }
        self.with_document(&target.file, || {
            let server = self.server(app, &target)?;
            let (uri, temporary) = open_document(&server, &target, text)?;
            let raw = if id == TYPESCRIPT {
                typescript_file_references(&server, &target.file)
            } else {
                csharp_file_references(&server, &uri)
            };
            if temporary {
                server.close(&target.file);
            }
            Ok(Locations {
                locations: locations::finish(raw?, &target.files_root, Some(&target.file), |p| {
                    server.open_text(p)
                }),
            })
        })
    }

    /// `didClose` for `path` in every running server that has it open: servers are per project
    /// root, so several can hold one file while the editor counts open tabs by path only.
    fn close(&self, path: &str) -> CmdResult<()> {
        let file = simplify(PathBuf::from(path));
        if !file.is_absolute() {
            return Err(CmdError::invalid(format!(
                "path must be absolute: {path:?}"
            )));
        }
        self.with_document(&file, || {
            let slots: Vec<Arc<Slot>> = self.slots.lock().values().cloned().collect();
            for slot in slots {
                let server = slot.server.lock().clone();
                if let Some(server) = server {
                    server.close(&file);
                }
            }
        });
        Ok(())
    }

    /// Applies a new server list; servers whose definition changed are stopped (the next
    /// request starts them with the new one).
    fn configure(&self, app: &AppHandle, setting: Option<Value>) -> CmdResult<()> {
        let new = config::effective(setting).map_err(CmdError::invalid)?;
        let changed: Vec<String> = {
            let mut servers = self.servers.lock();
            let changed = servers
                .iter()
                .filter(|old| !new.contains(old))
                .map(|old| old.id.clone())
                .collect();
            *servers = new;
            changed
        };
        let stopped: Vec<(Key, Arc<Slot>)> = {
            let mut slots = self.slots.lock();
            let keys: Vec<Key> = slots
                .keys()
                .filter(|(id, _)| changed.contains(id))
                .cloned()
                .collect();
            keys.into_iter()
                .filter_map(|key| slots.remove(&key).map(|slot| (key, slot)))
                .collect()
        };
        // Dropping the slots (outside the map lock) kills idle servers now; one still starting
        // dies when its in-flight request lets go of it.
        for (key, slot) in stopped {
            slot.server.lock().take();
            set_state(app, &self.states, &key, LspState::Idle, None);
        }
        Ok(())
    }
}

/// Syncs `target`'s text: the editor buffer when given (it stays open), else the file on disk,
/// opened only for this query (`true`: the caller closes it again). Without a buffer the disk
/// wins even over text the server still holds, so a discarded buffer is never queried again.
fn open_document(
    server: &Server,
    target: &Target,
    text: Option<String>,
) -> CmdResult<(String, bool)> {
    let (text, temporary) = match text {
        Some(text) => (text, false),
        None => (read_text(&target.file)?, true),
    };
    let uri = server.sync(&target.file, &target.language_id, &text)?;
    Ok((uri, temporary))
}

fn read_text(path: &Path) -> CmdResult<String> {
    let display = path.display();
    let metadata = std::fs::metadata(path).map_err(|e| CmdError::io(&display, e))?;
    if metadata.len() > MAX_TEXT_BYTES {
        return Err(CmdError::invalid(format!("{display} is too large")));
    }
    let bytes = std::fs::read(path).map_err(|e| CmdError::io(&display, e))?;
    text::decode(&bytes)
        .map(|decoded| decoded.text)
        .ok_or_else(|| CmdError::invalid(format!("{display} is not a text file")))
}

/// tsserver's `fileReferences` (the importers of a module) through typescript-language-server's
/// `typescript.tsserverRequest` command.
fn typescript_file_references(
    server: &Server,
    file: &Path,
) -> CmdResult<Vec<locations::RawLocation>> {
    let response = server.request(
        "workspace/executeCommand",
        json!({
            "command": "typescript.tsserverRequest",
            "arguments": ["fileReferences", { "file": file.to_string_lossy() }],
        }),
    )?;
    locations::tsserver_file_references(&response)
        .map_err(|message| CmdError::new("lsp_failed", message))
}

/// References (declarations excluded) to every type the C# file declares, nested types
/// included.
fn csharp_file_references(server: &Server, uri: &str) -> CmdResult<Vec<locations::RawLocation>> {
    let symbols = server.request(
        "textDocument/documentSymbol",
        json!({ "textDocument": { "uri": uri } }),
    )?;
    let mut raw = Vec::new();
    for (line, character) in locations::type_symbol_positions(&symbols) {
        let result = server.request(
            "textDocument/references",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": line, "character": character },
                "context": { "includeDeclaration": false },
            }),
        )?;
        raw.extend(locations::parse_locations(&result));
    }
    Ok(raw)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspServerInfo {
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    install_command: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspStatus {
    server: Option<LspServerInfo>,
    state: LspState,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    /// Project root the server for this file runs in (matches `lsp-status` events' `root`).
    #[serde(skip_serializing_if = "Option::is_none")]
    root: Option<String>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LspOp {
    Definition,
    References,
    Implementation,
}

#[derive(Serialize)]
pub struct Locations {
    locations: Vec<LspLocation>,
}

#[derive(Serialize)]
pub struct InstallResult {
    ok: bool,
    output: String,
}

/// Which server handles `path` and its state; never starts a server.
#[tauri::command]
pub async fn lsp_status(
    state: State<'_, PanesState>,
    root: String,
    path: String,
) -> CmdResult<LspStatus> {
    let lsp = state.lsp.clone();
    blocking(move || lsp.status(&root, &path)).await
}

/// Runs the server's configured install command (the UI confirms with the user first), then
/// checks that the program is now found.
#[tauri::command]
pub async fn lsp_install(
    state: State<'_, PanesState>,
    server_id: String,
) -> CmdResult<InstallResult> {
    let lsp = state.lsp.clone();
    blocking(move || {
        let config = lsp
            .servers
            .lock()
            .iter()
            .find(|server| server.id == server_id)
            .cloned()
            .ok_or_else(|| CmdError::invalid(format!("unknown language server {server_id:?}")))?;
        let install = config.install_command.clone().ok_or_else(|| {
            CmdError::invalid(format!("{} has no install command", config.name))
        })?;
        let out = spawn::run_install(&install).map_err(|e| CmdError::io("install command", e))?;
        let mut output = out.output;
        if out.timed_out {
            output.push_str(
                "\nThe install command timed out; it and every process it started were stopped.",
            );
        }
        if out.truncated {
            output.push_str(
                "\nThe install command printed more than 1 MiB of output; it and every process it started were stopped.",
            );
        }
        spawn::forget_npm_prefix();
        let mut ok = out.success;
        if ok && spawn::find_program(&config.command).is_none() {
            ok = false;
            output.push_str(&format!(
                "\nThe install finished, but `{}` is still not found on PATH or in the dotnet/npm global tool folders.",
                config.command
            ));
        }
        Ok(InstallResult { ok, output })
    })
    .await
}

/// Definition/references/implementation at a 0-based UTF-16 position of `path`. `text` = the
/// editor buffer when the file is open in one, else `null` (the file is read from disk). Starts
/// the server on first use.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lsp_request(
    app: AppHandle,
    state: State<'_, PanesState>,
    root: String,
    path: String,
    text: Option<String>,
    op: LspOp,
    line: u32,
    character: u32,
) -> CmdResult<Locations> {
    let lsp = state.lsp.clone();
    blocking(move || lsp.request(&app, &root, &path, text, op, line, character)).await
}

/// The places in other files that use `path` (TypeScript: importers; C#: references to the
/// types it declares). `text` = unsaved editor text, else the file is read from disk.
#[tauri::command]
pub async fn lsp_file_references(
    app: AppHandle,
    state: State<'_, PanesState>,
    root: String,
    path: String,
    text: Option<String>,
) -> CmdResult<Locations> {
    let lsp = state.lsp.clone();
    blocking(move || lsp.file_references(&app, &root, &path, text)).await
}

/// `didClose` in every server holding `path` when its last editor tab closes; never starts a
/// server.
#[tauri::command]
pub async fn lsp_close(state: State<'_, PanesState>, path: String) -> CmdResult<()> {
    let lsp = state.lsp.clone();
    blocking(move || lsp.close(&path)).await
}

/// Applies the `lsp.servers` setting (`null` = built-ins only).
#[tauri::command]
pub async fn lsp_configure(
    app: AppHandle,
    state: State<'_, PanesState>,
    servers: Option<Value>,
) -> CmdResult<()> {
    let lsp = state.lsp.clone();
    blocking(move || lsp.configure(&app, servers)).await
}

#[cfg(test)]
mod tests {
    use std::{
        io::{PipeWriter, Read},
        sync::mpsc,
        time::Duration,
    };

    use super::*;

    const WAIT: Duration = Duration::from_secs(5);

    /// A server without a process whose messages, as `(method, document URI)`, arrive on the
    /// returned channel. The writer keeps its (silent) stdout open.
    fn fake_server() -> (Arc<Server>, mpsc::Receiver<(String, String)>, PipeWriter) {
        let (mut from_client, to_server) = std::io::pipe().unwrap();
        let (stdout, keep_open) = std::io::pipe().unwrap();
        let conn = rpc::Connection::start(to_server, stdout, json!([]), |_, _| {}, || {}).unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut frames = rpc::FrameReader::default();
            let mut chunk = [0u8; 4096];
            while let Ok(n @ 1..) = from_client.read(&mut chunk) {
                frames.push(&chunk[..n]);
                while let Ok(Some(body)) = frames.next_frame() {
                    let message: Value = serde_json::from_slice(&body).unwrap();
                    let field = |v: &Value| v.as_str().unwrap_or_default().to_owned();
                    let _ = tx.send((
                        field(&message["method"]),
                        field(&message["params"]["textDocument"]["uri"]),
                    ));
                }
            }
        });
        let config = config::builtins()
            .into_iter()
            .find(|s| s.id == CSHARP)
            .unwrap();
        (Server::connected(config, conn), rx, keep_open)
    }

    fn install(lsp: &Lsp, root: &str, server: &Arc<Server>) -> Arc<Slot> {
        let slot = Arc::new(Slot::default());
        *slot.server.lock() = Some(server.clone());
        lsp.slots
            .lock()
            .insert((CSHARP.to_owned(), PathBuf::from(root)), slot.clone());
        slot
    }

    fn expect(rx: &mpsc::Receiver<(String, String)>, method: &str, uri: &str) {
        assert_eq!(
            rx.recv_timeout(WAIT).unwrap(),
            (method.to_owned(), uri.to_owned())
        );
    }

    /// A file under two project roots is open in both servers; closing it reaches both.
    #[test]
    fn close_reaches_every_server_holding_the_document() {
        let lsp = Lsp::default();
        let file = PathBuf::from(r"C:\repo\proj\A.cs");
        let uri = uri::from_path(&file);
        let fakes: Vec<_> = [r"C:\repo", r"C:\repo\proj"]
            .into_iter()
            .map(|root| {
                let (server, rx, keep) = fake_server();
                install(&lsp, root, &server);
                server.sync(&file, "csharp", "unsaved").unwrap();
                (server, rx, keep)
            })
            .collect();
        lsp.close(file.to_str().unwrap()).unwrap();
        for (server, rx, _keep) in &fakes {
            expect(rx, "textDocument/didOpen", &uri);
            expect(rx, "textDocument/didClose", &uri);
            assert!(server.open_text(&file).is_none());
        }
    }

    /// A close sent while a request is starting the server waits for that request, then closes
    /// the text it opened instead of leaving it in the new server.
    #[test]
    fn close_during_server_start_closes_what_the_request_opened() {
        let lsp = Arc::new(Lsp::default());
        let file = PathBuf::from(r"C:\repo\B.cs");
        let uri = uri::from_path(&file);
        let slot = Arc::new(Slot::default());
        lsp.slots
            .lock()
            .insert((CSHARP.to_owned(), PathBuf::from(r"C:\repo")), slot.clone());
        let (server, rx, _keep) = fake_server();
        let (requesting, requested) = mpsc::channel();
        let closer = {
            let lsp = lsp.clone();
            let path = file.to_string_lossy().into_owned();
            std::thread::spawn(move || {
                requested.recv().unwrap();
                lsp.close(&path).unwrap();
            })
        };
        // What `request` does: the document lock is held while the server starts and syncs.
        lsp.with_document(&file, || {
            requesting.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(200));
            *slot.server.lock() = Some(server.clone());
            server.sync(&file, "csharp", "abandoned").unwrap();
        });
        closer.join().unwrap();
        expect(&rx, "textDocument/didOpen", &uri);
        expect(&rx, "textDocument/didClose", &uri);
        assert!(server.open_text(&file).is_none());
        assert!(lsp.documents.lock().is_empty());
    }
}
