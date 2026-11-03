//! One running language server: process, `initialize` handshake, readiness, document sync.

use std::{
    collections::HashMap,
    io::Read,
    path::Path,
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use parking_lot::{Condvar, Mutex};
use serde_json::{Value, json};

use super::{
    LspState,
    config::{CSHARP, ServerConfig, TYPESCRIPT},
    rpc::{Connection, RpcError},
    spawn::{Job, spawn_in_job},
    uri,
};
use crate::panes::error::{CmdError, CmdResult};

const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(60);
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Bound on waiting for Roslyn's project load before answering the first request.
const PROJECT_LOAD_TIMEOUT: Duration = Duration::from_secs(120);
/// Stderr kept for error messages.
const STDERR_TAIL: usize = 4 * 1024;

/// Roslyn sends this notification once the solution/projects it auto-loaded finished loading
/// (`LanguageServerProjectSystem.OpenSolutionAsync`/`OpenProjectsAsync` →
/// `ProjectInitializationHandler.SendProjectInitializationCompleteNotificationAsync`):
/// https://github.com/dotnet/roslyn/blob/main/src/LanguageServer/Microsoft.CodeAnalysis.LanguageServer/HostWorkspace/ProjectInitializationHandler.cs
/// https://github.com/dotnet/roslyn/blob/main/src/LanguageServer/Microsoft.CodeAnalysis.LanguageServer/HostWorkspace/LanguageServerProjectSystem.cs
/// Requests answered before it only see part of the solution.
const ROSLYN_PROJECTS_LOADED: &str = "workspace/projectInitializationComplete";

/// Reports state transitions of one `(server, project root)` to the registry/UI.
pub type Notify = Arc<dyn Fn(LspState, Option<String>) + Send + Sync>;

struct Doc {
    version: i32,
    text: String,
}

/// The server process and the job owning its tree.
struct Process {
    child: Mutex<Child>,
    job: Job,
}

pub struct Server {
    pub config: ServerConfig,
    conn: Arc<Connection>,
    /// `None` only for in-memory test servers.
    process: Option<Process>,
    /// Open documents by URI.
    docs: Mutex<HashMap<String, Doc>>,
    /// Set before an intentional kill so the exit is not reported as a crash.
    stopping: Arc<AtomicBool>,
    notify: Notify,
}

#[derive(Default)]
struct Flag {
    set: Mutex<bool>,
    changed: Condvar,
}

impl Flag {
    fn set(&self) {
        *self.set.lock() = true;
        self.changed.notify_all();
    }

    /// Waits until set or `deadline`, waking periodically to check `abort`.
    fn wait(&self, deadline: Instant, abort: impl Fn() -> bool) -> bool {
        let mut set = self.set.lock();
        while !*set && !abort() {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let step = (deadline - now).min(Duration::from_millis(250));
            self.changed.wait_for(&mut set, step);
        }
        *set
    }
}

fn with_stderr(message: String, stderr: &Mutex<Vec<u8>>) -> String {
    let tail = String::from_utf8_lossy(&stderr.lock()).trim().to_owned();
    if tail.is_empty() {
        message
    } else {
        format!("{message}\n{tail}")
    }
}

impl Server {
    /// Spawns the server in `root`, performs the `initialize` handshake and, for Roslyn, waits
    /// (bounded) for project loading. Reports `starting`/`ready` through `notify`; a later
    /// unexpected exit is reported as `error`.
    pub fn start(
        config: ServerConfig,
        program: &Path,
        root: &Path,
        notify: Notify,
    ) -> CmdResult<Arc<Self>> {
        notify(
            LspState::Starting,
            Some(format!("Starting {}…", config.name)),
        );
        let failed = |message: String| CmdError::new("lsp_failed", message);

        let mut command = Command::new(program);
        command
            .args(&config.args)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let (mut child, job) = spawn_in_job(&mut command).map_err(|e| {
            failed(format!(
                "could not start {} ({}): {e}",
                config.name,
                program.display()
            ))
        })?;
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let mut stderr = child.stderr.take().expect("piped stderr");

        // Drained continuously (a full pipe would block the server); the tail explains crashes.
        let stderr_tail = Arc::new(Mutex::new(Vec::new()));
        {
            let stderr_tail = stderr_tail.clone();
            let _ = std::thread::Builder::new()
                .name("lsp-stderr".into())
                .spawn(move || {
                    let mut chunk = [0u8; 4096];
                    while let Ok(n) = stderr.read(&mut chunk) {
                        if n == 0 {
                            break;
                        }
                        let mut buf = stderr_tail.lock();
                        buf.extend_from_slice(&chunk[..n]);
                        let excess = buf.len().saturating_sub(STDERR_TAIL);
                        buf.drain(..excess);
                    }
                });
        }

        let root_uri = uri::from_path(root);
        let root_name = root
            .file_name()
            .map_or_else(|| root.to_string_lossy(), |n| n.to_string_lossy())
            .into_owned();
        let folders = json!([{ "uri": root_uri, "name": root_name }]);

        let projects_loaded = Arc::new(Flag::default());
        let stopping = Arc::new(AtomicBool::new(false));
        let conn = {
            let projects_loaded = projects_loaded.clone();
            let stopping = stopping.clone();
            let stderr_tail = stderr_tail.clone();
            let notify = notify.clone();
            let name = config.name.clone();
            Connection::start(
                stdin,
                stdout,
                folders.clone(),
                move |method, _params| {
                    if method == ROSLYN_PROJECTS_LOADED {
                        projects_loaded.set();
                    }
                },
                move || {
                    if !stopping.load(Ordering::Acquire) {
                        // Give the stderr reader a moment to collect the last words.
                        std::thread::sleep(Duration::from_millis(100));
                        notify(
                            LspState::Error,
                            Some(with_stderr(
                                format!("{name} exited unexpectedly"),
                                &stderr_tail,
                            )),
                        );
                    }
                },
            )
            .map_err(|e| failed(format!("could not start {}: {e}", config.name)))?
        };

        let server = Arc::new(Self {
            config,
            conn,
            process: Some(Process {
                child: Mutex::new(child),
                job,
            }),
            docs: Mutex::new(HashMap::new()),
            stopping,
            notify: notify.clone(),
        });
        let rpc_failed = |what: &str, err: RpcError| {
            failed(with_stderr(
                format!("{} {what} failed: {err}", server.config.name),
                &stderr_tail,
            ))
        };

        let mut params = json!({
            "processId": std::process::id(),
            "clientInfo": { "name": "OMP Desktop" },
            "rootUri": root_uri,
            "rootPath": root.to_string_lossy(),
            "workspaceFolders": folders,
            "capabilities": {
                "general": { "positionEncodings": ["utf-16"] },
                "workspace": {
                    "workspaceFolders": true,
                    "configuration": true,
                    "applyEdit": false,
                },
                "textDocument": {
                    "synchronization": {
                        "dynamicRegistration": false,
                        "willSave": false,
                        "willSaveWaitUntil": false,
                        "didSave": false,
                    },
                    "definition": { "dynamicRegistration": false, "linkSupport": true },
                    "implementation": { "dynamicRegistration": false, "linkSupport": true },
                    "references": { "dynamicRegistration": false },
                    "documentSymbol": {
                        "dynamicRegistration": false,
                        "hierarchicalDocumentSymbolSupport": true,
                        "symbolKind": { "valueSet": (1..=26).collect::<Vec<u32>>() },
                    },
                },
                "window": { "workDoneProgress": false },
            },
        });
        if server.config.id == TYPESCRIPT {
            // While tsserver loads the project, typescript-language-server answers definition and
            // references from a syntax-only tsserver that knows just the open files (a JSX tag's
            // definition lands on its import, references miss unopened files). A single semantic
            // server makes those requests wait for the project instead.
            params["initializationOptions"] = json!({ "tsserver": { "useSyntaxServer": "never" } });
        }
        server
            .conn
            .request("initialize", params, INITIALIZE_TIMEOUT)
            .map_err(|e| rpc_failed("initialize", e))?;
        server
            .conn
            .notify("initialized", json!({}), INITIALIZE_TIMEOUT)
            .map_err(|e| rpc_failed("initialized", e))?;

        if server.config.id == CSHARP {
            notify(
                LspState::Starting,
                Some(format!("{}: loading projects…", server.config.name)),
            );
            let loaded = projects_loaded.wait(Instant::now() + PROJECT_LOAD_TIMEOUT, || {
                server.conn.is_closed()
            });
            if server.conn.is_closed() {
                return Err(rpc_failed("project load", RpcError::Closed));
            }
            if !loaded {
                notify(
                    LspState::Ready,
                    Some(format!(
                        "Project loading did not finish within {}s; results may be incomplete.",
                        PROJECT_LOAD_TIMEOUT.as_secs()
                    )),
                );
                return Ok(server);
            }
        }
        notify(LspState::Ready, None);
        Ok(server)
    }

    pub fn alive(&self) -> bool {
        !self.conn.is_closed()
    }

    /// A server that stopped reading its input is killed (process tree included) and reported
    /// `error`; the next request starts a new one.
    fn checked<T>(&self, result: Result<T, RpcError>) -> Result<T, RpcError> {
        if matches!(result, Err(RpcError::Stalled)) && !self.stopping.swap(true, Ordering::AcqRel) {
            if let Some(process) = &self.process {
                process.job.terminate();
                let _ = process.child.lock().kill();
            }
            (self.notify)(
                LspState::Error,
                Some(format!(
                    "{} stopped reading its input and was stopped; the next request starts it again.",
                    self.config.name
                )),
            );
        }
        result
    }

    pub fn request(&self, method: &str, params: Value) -> CmdResult<Value> {
        self.checked(self.conn.request(method, params, REQUEST_TIMEOUT))
            .map_err(|err| {
                let code = match err {
                    RpcError::Timeout => "lsp_timeout",
                    _ => "lsp_failed",
                };
                CmdError::new(code, format!("{} {method}: {err}", self.config.name))
            })
    }

    fn notify(&self, method: &str, params: Value) -> CmdResult<()> {
        self.checked(self.conn.notify(method, params, REQUEST_TIMEOUT))
            .map_err(|err| {
                CmdError::new(
                    "lsp_failed",
                    format!("{} {method}: {err}", self.config.name),
                )
            })
    }

    /// Opens `path` with `text` (`didOpen`), or sends the full text (`didChange`) when it
    /// differs from what the server last saw. Returns the document URI. Callers serialize
    /// operations per document (`Lsp::with_document`).
    pub fn sync(&self, path: &Path, language_id: &str, text: &str) -> CmdResult<String> {
        let uri = uri::from_path(path);
        let message = {
            let mut docs = self.docs.lock();
            match docs.get_mut(&uri) {
                Some(doc) if doc.text == text => None,
                Some(doc) => {
                    doc.version += 1;
                    doc.text = text.to_owned();
                    Some((
                        "textDocument/didChange",
                        json!({
                            "textDocument": { "uri": uri, "version": doc.version },
                            "contentChanges": [{ "text": text }],
                        }),
                    ))
                }
                None => {
                    docs.insert(
                        uri.clone(),
                        Doc {
                            version: 1,
                            text: text.to_owned(),
                        },
                    );
                    Some((
                        "textDocument/didOpen",
                        json!({
                            "textDocument": {
                                "uri": uri,
                                "languageId": language_id,
                                "version": 1,
                                "text": text,
                            },
                        }),
                    ))
                }
            }
        };
        if let Some((method, params)) = message {
            self.notify(method, params)?;
        }
        Ok(uri)
    }

    /// `didClose` for an open document; no-op otherwise.
    pub fn close(&self, path: &Path) {
        let uri = uri::from_path(path);
        if self.docs.lock().remove(&uri).is_some() {
            let _ = self.notify(
                "textDocument/didClose",
                json!({ "textDocument": { "uri": uri } }),
            );
        }
    }

    /// Text the server has for `path` when it is open.
    pub fn open_text(&self, path: &Path) -> Option<String> {
        self.docs
            .lock()
            .get(&uri::from_path(path))
            .map(|doc| doc.text.clone())
    }

    /// A server on an existing connection, without a process (tests).
    #[cfg(test)]
    pub fn connected(config: ServerConfig, conn: Arc<Connection>) -> Arc<Self> {
        Arc::new(Self {
            config,
            conn,
            process: None,
            docs: Mutex::new(HashMap::new()),
            stopping: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(|_, _| {}),
        })
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        // The job's drop (after this) kills the whole tree; this covers platforms without jobs.
        if let Some(process) = &self.process {
            let _ = process.child.lock().kill();
        }
    }
}
