//! Node.js backend process discovery, launch, health verification, and teardown.

use std::collections::VecDeque;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use url::Url;

use crate::job_object::{attach_child_to_job, JobObject};

const LISTENING_PREFIX: &str = "OpenVideoAnalyzer GUI listening on ";
const LEGACY_LISTENING_PREFIX: &str = "AV1Scope GUI listening on ";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(20);
const HEALTH_POLL_INTERVAL: Duration = Duration::from_millis(120);
const MAX_STDERR_LINES: usize = 40;
const MAX_STDERR_BYTES: usize = 8 * 1024;

fn read_env_with_legacy(primary: &str, legacy: &str) -> Option<String> {
    env::var(primary)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| env::var(legacy).ok().filter(|v| !v.trim().is_empty()))
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendStatusPayload {
    pub state: String,
    pub message: Option<String>,
    pub url: Option<String>,
    pub error: Option<String>,
    pub node_source: Option<String>,
    pub ffmpeg_source: Option<String>,
    pub backend_root: Option<String>,
    pub stderr_tail: Option<String>,
}

impl BackendStatusPayload {
    pub fn starting(message: impl Into<String>) -> Self {
        Self {
            state: "starting".to_string(),
            message: Some(message.into()),
            url: None,
            error: None,
            node_source: None,
            ffmpeg_source: None,
            backend_root: None,
            stderr_tail: None,
        }
    }

    pub fn ready(url: String, resolution: &RuntimeResolution) -> Self {
        Self {
            state: "ready".to_string(),
            message: Some("OpenVideoAnalyzer service ready".to_string()),
            url: Some(url),
            error: None,
            node_source: Some(resolution.node_source.clone()),
            ffmpeg_source: Some(resolution.ffmpeg_source.clone()),
            backend_root: Some(resolution.backend_root.display().to_string()),
            stderr_tail: None,
        }
    }

    pub fn failed(
        error: impl Into<String>,
        resolution: Option<&RuntimeResolution>,
        stderr_tail: Option<String>,
    ) -> Self {
        Self {
            state: "failed".to_string(),
            message: None,
            url: None,
            error: Some(error.into()),
            node_source: resolution.map(|r| r.node_source.clone()),
            ffmpeg_source: resolution.map(|r| r.ffmpeg_source.clone()),
            backend_root: resolution.map(|r| r.backend_root.display().to_string()),
            stderr_tail: stderr_tail.filter(|s| !s.trim().is_empty()),
        }
    }
}

#[derive(Debug, Clone)]
pub struct RuntimeResolution {
    pub backend_root: PathBuf,
    pub node_bin: PathBuf,
    pub node_source: String,
    pub ffmpeg_dir: Option<PathBuf>,
    pub ffmpeg_source: String,
    pub native_demux_worker: Option<PathBuf>,
    pub native_inspection_worker: Option<PathBuf>,
    pub h264_inspector: Option<PathBuf>,
    pub ff_block_inspector: Option<PathBuf>,
    pub hevc_inspector: Option<PathBuf>,
    pub vp9_inspector: Option<PathBuf>,
    pub snapshot_dir: PathBuf,
}

#[derive(Debug)]
pub struct RunningBackend {
    pub url: Url,
    pub resolution: RuntimeResolution,
    child: Child,
    job_object: Option<JobObject>,
}

impl RunningBackend {
    pub fn shutdown(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        // Dropping the Windows Job Object guarantees any remaining child/grandchild
        // processes (worker threads, ffmpeg, native workers) are terminated.
        self.job_object = None;
    }
}

impl Drop for RunningBackend {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn is_valid_backend_root(candidate: &Path) -> bool {
    candidate.join("bin").join("open-video-analyzer-gui.mjs").is_file()
        && candidate.join("src").join("gui-server.js").is_file()
        && candidate.join("public").join("index.html").is_file()
}

fn find_in_path(executable_names: &[&str], path_env: Option<&OsString>) -> Option<PathBuf> {
    let raw = path_env?;
    for dir in env::split_paths(raw) {
        for name in executable_names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn node_executable_names() -> &'static [&'static str] {
    if cfg!(windows) {
        &["node.exe", "node.cmd", "node"]
    } else {
        &["node"]
    }
}

fn ffmpeg_executable_names() -> &'static [&'static str] {
    if cfg!(windows) {
        &["ffmpeg.exe", "ffmpeg"]
    } else {
        &["ffmpeg"]
    }
}

fn native_worker_filename(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

/// Resolves backend payload root, Node.js executable, optional bundled FFmpeg
/// directory, and optional bundled native workers.
///
/// Priority:
/// 1. Explicit environment override (`OVA_APP_ROOT`, `OVA_NODE_BIN`)
/// 2. Bundled files under `<resource_dir>/backend` and `<resource_dir>/runtime`
/// 3. Development repository / system `PATH` fallback
pub fn resolve_runtime_paths(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    snapshot_dir: PathBuf,
    dev_repo_hint: Option<&Path>,
) -> Result<RuntimeResolution, String> {
    let mut backend_candidates: Vec<PathBuf> = Vec::new();
    if let Some(env_root) = read_env_with_legacy("OVA_APP_ROOT", "AV1SCOPE_APP_ROOT") {
        backend_candidates.push(PathBuf::from(env_root));
    }
    if let Some(res) = resource_dir {
        backend_candidates.push(res.join("backend"));
        backend_candidates.push(res.join("resources").join("backend"));
    }
    if let Some(exe) = exe_dir {
        backend_candidates.push(exe.join("backend"));
        backend_candidates.push(exe.join("resources").join("backend"));
    }
    if let Some(hint) = dev_repo_hint {
        backend_candidates.push(hint.to_path_buf());
    }
    if let Ok(cwd) = env::current_dir() {
        for ancestor in cwd.ancestors().take(4) {
            backend_candidates.push(ancestor.to_path_buf());
        }
    }

    let backend_root = backend_candidates
        .iter()
        .find(|p| is_valid_backend_root(p))
        .cloned()
        .ok_or_else(|| {
            let searched = backend_candidates
                .iter()
                .map(|p| format!("  - {}", p.display()))
                .collect::<Vec<_>>()
                .join("\n");
            format!(
                "Could not locate OpenVideoAnalyzer backend files (bin/open-video-analyzer-gui.mjs, src/gui-server.js, public/index.html).\nSearched:\n{searched}"
            )
        })?;

    let mut runtime_roots: Vec<PathBuf> = Vec::new();
    if let Some(res) = resource_dir {
        runtime_roots.push(res.join("runtime"));
        runtime_roots.push(res.join("resources").join("runtime"));
    }
    if let Some(exe) = exe_dir {
        runtime_roots.push(exe.join("runtime"));
        runtime_roots.push(exe.join("resources").join("runtime"));
    }
    if let Some(hint) = dev_repo_hint {
        runtime_roots.push(
            hint.join("desktop")
                .join("src-tauri")
                .join("resources")
                .join("runtime"),
        );
    }

    let path_env = env::var_os("PATH");

    // 1. Node.js executable resolution
    let (node_bin, node_source) = resolve_node_executable(&runtime_roots, path_env.as_ref())?;

    // 2. FFmpeg directory resolution (bundled preferred, PATH fallback)
    let (ffmpeg_dir, ffmpeg_source) = resolve_ffmpeg_directory(&runtime_roots, path_env.as_ref());

    // 3. Optional bundled native workers
    let native_demux_worker = find_bundled_native_worker(
        &runtime_roots,
        &native_worker_filename("ova_ffmpeg_demux_worker"),
    );
    let native_inspection_worker = find_bundled_native_worker(
        &runtime_roots,
        &native_worker_filename("ova_inspection_worker"),
    );
    let h264_inspector = find_bundled_native_worker(
        &runtime_roots,
        &native_worker_filename("ova_h264_inspector"),
    );
    let ff_block_inspector = find_bundled_native_worker(
        &runtime_roots,
        &native_worker_filename("ova_ff_block_inspector"),
    );
    let hevc_inspector = find_bundled_native_worker(
        &runtime_roots,
        &native_worker_filename("ova_hevc_inspector"),
    );
    let vp9_inspector = find_bundled_native_worker(
        &runtime_roots,
        &native_worker_filename("ova_vp9_inspector"),
    );

    Ok(RuntimeResolution {
        backend_root,
        node_bin,
        node_source,
        ffmpeg_dir,
        ffmpeg_source,
        native_demux_worker,
        native_inspection_worker,
        h264_inspector,
        ff_block_inspector,
        hevc_inspector,
        vp9_inspector,
        snapshot_dir,
    })
}

fn resolve_node_executable(
    runtime_roots: &[PathBuf],
    path_env: Option<&OsString>,
) -> Result<(PathBuf, String), String> {
    if let Some(env_node) = read_env_with_legacy("OVA_NODE_BIN", "AV1SCOPE_NODE_BIN") {
        let p = PathBuf::from(env_node.trim());
        if p.is_file() {
            return Ok((p.clone(), format!("env ({})", p.display())));
        }
    }

    for root in runtime_roots {
        let node_root = root.join("node");
        for rel in [
            PathBuf::from("node.exe"),
            PathBuf::from("bin").join("node"),
            PathBuf::from("node"),
        ] {
            let candidate = node_root.join(rel);
            if candidate.is_file() {
                return Ok((
                    candidate.clone(),
                    format!("bundled ({})", candidate.display()),
                ));
            }
        }
    }

    if let Some(found) = find_in_path(node_executable_names(), path_env) {
        return Ok((found.clone(), format!("system PATH ({})", found.display())));
    }

    Err(
        "Node.js 20+ runtime was not found. Either install Node.js 20+ on Windows (https://nodejs.org/) or use the standalone OpenVideoAnalyzer installer with bundled runtime."
            .to_string(),
    )
}

fn resolve_ffmpeg_directory(
    runtime_roots: &[PathBuf],
    path_env: Option<&OsString>,
) -> (Option<PathBuf>, String) {
    for root in runtime_roots {
        for sub in [root.join("ffmpeg").join("bin"), root.join("ffmpeg")] {
            for name in ffmpeg_executable_names() {
                if sub.join(name).is_file() {
                    return (Some(sub.clone()), format!("bundled ({})", sub.display()));
                }
            }
        }
    }

    if let Some(found) = find_in_path(ffmpeg_executable_names(), path_env) {
        return (None, format!("system PATH ({})", found.display()));
    }

    (
        None,
        "not found (container analysis & frame previews will be unavailable)".to_string(),
    )
}

fn find_bundled_native_worker(runtime_roots: &[PathBuf], filename: &str) -> Option<PathBuf> {
    for root in runtime_roots {
        let candidate = root.join("native").join(filename);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Builds the `PATH` environment variable for the Node.js child process,
/// prepending the bundled FFmpeg directory (and Node directory) if available.
pub fn build_child_path(
    prepend_dirs: &[PathBuf],
    existing_path: Option<&OsString>,
) -> Option<OsString> {
    let mut entries: Vec<PathBuf> = prepend_dirs.to_vec();
    if let Some(existing) = existing_path {
        entries.extend(env::split_paths(existing));
    }
    if entries.is_empty() {
        return None;
    }
    env::join_paths(entries).ok()
}

/// Parses the `OpenVideoAnalyzer GUI listening on http://127.0.0.1:<port>` line emitted
/// by `bin/open-video-analyzer-gui.mjs` and strictly validates that the target is loopback.
pub fn parse_listening_url(line: &str) -> Option<Url> {
    let trimmed = line.trim();
    let raw_url = trimmed
        .strip_prefix(LISTENING_PREFIX)
        .or_else(|| trimmed.strip_prefix(LEGACY_LISTENING_PREFIX))?
        .trim();
    let parsed = Url::parse(raw_url).ok()?;
    if parsed.scheme() != "http" {
        return None;
    }
    let host = parsed.host_str()?;
    let is_loopback = matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1");
    if !is_loopback || parsed.port().is_none() {
        return None;
    }
    Some(parsed)
}

fn wait_for_health(url: &Url, child: &mut Child, deadline: Instant) -> Result<(), String> {
    let host = url.host_str().unwrap_or("127.0.0.1");
    let port = url
        .port()
        .ok_or_else(|| "backend URL missing port".to_string())?;
    let addr: SocketAddr = match host {
        "127.0.0.1" | "localhost" => SocketAddr::from(([127, 0, 0, 1], port)),
        "::1" | "[::1]" => SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)),
        other => return Err(format!("refusing non-loopback backend host: {other}")),
    };

    while Instant::now() < deadline {
        if let Ok(Some(exit_status)) = child.try_wait() {
            return Err(format!(
                "OpenVideoAnalyzer backend exited before passing health check ({exit_status})."
            ));
        }
        if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
            let req = format!(
                "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            );
            if stream.write_all(req.as_bytes()).is_ok() {
                let mut buf = [0u8; 256];
                if let Ok(n) = stream.read(&mut buf) {
                    let head = String::from_utf8_lossy(&buf[..n]);
                    if head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200") {
                        return Ok(());
                    }
                }
            }
        }
        thread::sleep(HEALTH_POLL_INTERVAL);
    }

    Err(format!(
        "Timed out waiting for OpenVideoAnalyzer backend health check at {url}"
    ))
}

/// Spawns the Node.js OpenVideoAnalyzer GUI server, attaches it to a Windows Job Object,
/// waits for the ephemeral loopback URL, and verifies `/api/health`.
pub fn spawn_backend(resolution: RuntimeResolution) -> Result<RunningBackend, (String, String)> {
    fs::create_dir_all(&resolution.snapshot_dir).map_err(|err| {
        (
            format!(
                "Failed to create snapshot cache directory {}: {err}",
                resolution.snapshot_dir.display()
            ),
            String::new(),
        )
    })?;

    let gui_entry = resolution.backend_root.join("bin").join("open-video-analyzer-gui.mjs");
    let mut command = Command::new(&resolution.node_bin);
    command
        .arg(&gui_entry)
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg("0")
        .arg("--snapshot-dir")
        .arg(&resolution.snapshot_dir)
        .current_dir(&resolution.backend_root)
        .env("OVA_DESKTOP", "1")
        .env("AV1SCOPE_DESKTOP", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Some(worker) = &resolution.native_demux_worker {
        command.arg("--native-demux-worker").arg(worker);
    }
    if let Some(worker) = &resolution.native_inspection_worker {
        command.arg("--native-inspection-worker").arg(worker);
    }
    if let Some(inspector) = &resolution.h264_inspector {
        command.env("OVA_H264_INSPECTOR", inspector);
    }
    if let Some(inspector) = &resolution.ff_block_inspector {
        command.env("OVA_FF_BLOCK_INSPECTOR", inspector);
    }
    if let Some(inspector) = &resolution.hevc_inspector {
        command.env("OVA_HEVC_INSPECTOR", inspector);
    }
    if let Some(inspector) = &resolution.vp9_inspector {
        command.env("OVA_VP9_INSPECTOR", inspector);
    }

    let mut prepend_dirs = Vec::new();
    if let Some(ffmpeg_dir) = &resolution.ffmpeg_dir {
        prepend_dirs.push(ffmpeg_dir.clone());
    }
    if let Some(node_parent) = resolution.node_bin.parent() {
        if !node_parent.as_os_str().is_empty() {
            prepend_dirs.push(node_parent.to_path_buf());
        }
    }
    if let Some(new_path) = build_child_path(&prepend_dirs, env::var_os("PATH").as_ref()) {
        command.env("PATH", new_path);
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = command.spawn().map_err(|err| {
        (
            format!(
                "Failed to launch Node.js backend ({}): {err}",
                resolution.node_bin.display()
            ),
            String::new(),
        )
    })?;

    let job_object = match attach_child_to_job(&child) {
        Ok(job) => Some(job),
        Err(warn) => {
            eprintln!("open-video-analyzer-desktop warning: {warn}");
            None
        }
    };

    let stdout = child.stdout.take().ok_or_else(|| {
        let _ = child.kill();
        (
            "Failed to capture backend stdout pipe".to_string(),
            String::new(),
        )
    })?;
    let stderr = child.stderr.take().ok_or_else(|| {
        let _ = child.kill();
        (
            "Failed to capture backend stderr pipe".to_string(),
            String::new(),
        )
    })?;

    let stderr_ring: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let stderr_ring_writer = Arc::clone(&stderr_ring);
    thread::spawn(move || {
        let reader = BufReader::new(stderr);
        let mut total_bytes = 0usize;
        for line in reader.lines().map_while(Result::ok) {
            if let Ok(mut guard) = stderr_ring_writer.lock() {
                total_bytes += line.len() + 1;
                guard.push_back(line);
                while guard.len() > MAX_STDERR_LINES || total_bytes > MAX_STDERR_BYTES {
                    if let Some(removed) = guard.pop_front() {
                        total_bytes = total_bytes.saturating_sub(removed.len() + 1);
                    } else {
                        break;
                    }
                }
            }
        }
    });

    let (tx, rx) = mpsc::channel::<Url>();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if let Some(url) = parse_listening_url(&line) {
                let _ = tx.send(url);
            }
        }
    });

    let deadline = Instant::now() + STARTUP_TIMEOUT;
    let url = loop {
        match rx.recv_timeout(Duration::from_millis(150)) {
            Ok(found_url) => break found_url,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                thread::sleep(Duration::from_millis(50));
                let status_note = child
                    .try_wait()
                    .ok()
                    .flatten()
                    .map(|s| format!(" ({s})"))
                    .unwrap_or_default();
                let _ = child.kill();
                let _ = child.wait();
                let tail = collect_stderr(&stderr_ring);
                return Err((
                    format!(
                        "OpenVideoAnalyzer backend closed stdout before reporting listening URL{status_note}."
                    ),
                    tail,
                ));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if let Ok(Some(exit_status)) = child.try_wait() {
            thread::sleep(Duration::from_millis(50));
            let tail = collect_stderr(&stderr_ring);
            return Err((
                format!("OpenVideoAnalyzer backend exited prematurely ({exit_status})."),
                tail,
            ));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let tail = collect_stderr(&stderr_ring);
            return Err((
                format!(
                    "Timed out after {}s waiting for OpenVideoAnalyzer backend to start.",
                    STARTUP_TIMEOUT.as_secs()
                ),
                tail,
            ));
        }
    };

    if let Err(health_err) = wait_for_health(&url, &mut child, deadline) {
        let _ = child.kill();
        let _ = child.wait();
        let tail = collect_stderr(&stderr_ring);
        return Err((health_err, tail));
    }

    Ok(RunningBackend {
        url,
        resolution,
        child,
        job_object,
    })
}

fn collect_stderr(ring: &Arc<Mutex<VecDeque<String>>>) -> String {
    ring.lock()
        .map(|guard| guard.iter().cloned().collect::<Vec<_>>().join("\n"))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_loopback_listening_urls() {
        let parsed = parse_listening_url("OpenVideoAnalyzer GUI listening on http://127.0.0.1:54321\r\n");
        assert_eq!(
            parsed.as_ref().map(Url::as_str),
            Some("http://127.0.0.1:54321/")
        );

        let ipv6 = parse_listening_url("OpenVideoAnalyzer GUI listening on http://[::1]:4173");
        assert_eq!(ipv6.as_ref().map(Url::as_str), Some("http://[::1]:4173/"));
    }

    #[test]
    fn rejects_non_loopback_or_malformed_urls() {
        assert!(parse_listening_url("OpenVideoAnalyzer GUI listening on http://192.168.1.5:4173").is_none());
        assert!(parse_listening_url("OpenVideoAnalyzer GUI listening on https://example.com:443").is_none());
        assert!(parse_listening_url("OpenVideoAnalyzer GUI listening on http://127.0.0.1").is_none());
        assert!(parse_listening_url("unrelated stdout line").is_none());
    }

    #[test]
    fn prepends_bundled_directories_before_existing_path() {
        let bundled = PathBuf::from("/opt/ova/ffmpeg/bin");
        let existing = env::join_paths([PathBuf::from("/usr/bin")]).unwrap();
        let combined = build_child_path(std::slice::from_ref(&bundled), Some(&existing)).unwrap();
        let parts: Vec<PathBuf> = env::split_paths(&combined).collect();
        assert_eq!(parts[0], bundled);
        assert_eq!(parts[1], PathBuf::from("/usr/bin"));
    }

    #[test]
    fn prefers_bundled_node_and_ffmpeg_when_present() {
        let unique = format!(
            "open-video-analyzer-desktop-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = env::temp_dir().join(unique);
        let res_dir = root.join("resources");
        let backend_dir = res_dir.join("backend");
        let node_dir = res_dir.join("runtime").join("node");
        let ffmpeg_bin = res_dir.join("runtime").join("ffmpeg").join("bin");

        fs::create_dir_all(backend_dir.join("bin")).unwrap();
        fs::create_dir_all(backend_dir.join("src")).unwrap();
        fs::create_dir_all(backend_dir.join("public")).unwrap();
        fs::write(backend_dir.join("bin").join("open-video-analyzer-gui.mjs"), "").unwrap();
        fs::write(backend_dir.join("src").join("gui-server.js"), "").unwrap();
        fs::write(backend_dir.join("public").join("index.html"), "").unwrap();

        fs::create_dir_all(&node_dir).unwrap();
        let bundled_node = if cfg!(windows) {
            node_dir.join("node.exe")
        } else {
            node_dir.join("node")
        };
        fs::write(&bundled_node, "").unwrap();

        fs::create_dir_all(&ffmpeg_bin).unwrap();
        let bundled_ffmpeg = if cfg!(windows) {
            ffmpeg_bin.join("ffmpeg.exe")
        } else {
            ffmpeg_bin.join("ffmpeg")
        };
        fs::write(&bundled_ffmpeg, "").unwrap();

        let resolved =
            resolve_runtime_paths(Some(&res_dir), None, root.join("cache"), None).unwrap();
        assert_eq!(resolved.backend_root, backend_dir);
        assert_eq!(resolved.node_bin, bundled_node);
        assert!(resolved.node_source.starts_with("bundled"));
        assert_eq!(resolved.ffmpeg_dir, Some(ffmpeg_bin));
        assert!(resolved.ffmpeg_source.starts_with("bundled"));

        let _ = fs::remove_dir_all(&root);
    }
}
