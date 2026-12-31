use serde::Serialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::mem::size_of;

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimitInformation {
        basic_limit_information: BasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: u32 = 9;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(h_job: *mut c_void, info_class: u32, lp_job_object_info: *mut c_void, cb_job_object_info_length: u32) -> i32;
        fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    pub struct JobGuard(*mut c_void);
    unsafe impl Send for JobGuard {}

    impl Drop for JobGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CloseHandle(self.0) };
                self.0 = std::ptr::null_mut();
            }
        }
    }

    pub fn attach(child_handle: *mut c_void) -> Option<JobGuard> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job.is_null() { return None; }
            let mut info = ExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok_info = SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, &mut info as *mut _ as *mut c_void, size_of::<ExtendedLimitInformation>() as u32);
            let ok_assign = AssignProcessToJobObject(job, child_handle);
            if ok_info == 0 || ok_assign == 0 {
                CloseHandle(job);
                return None;
            }
            Some(JobGuard(job))
        }
    }
}

pub struct LocalServerHandle {
    child: Mutex<Child>,
    #[cfg(windows)]
    _job: Option<win_job::JobGuard>,
    pub info: LocalServerInfo,
    pub setup_key: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct LocalServerInfo {
    pub port: u16,
    pub loopback_url: String,
    pub lan_urls: Vec<String>,
    pub link_secret: String,
}

struct PlainHttpResponse {
    status: u16,
    body: String,
}

fn decode_chunked(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < raw.len() {
        let Some(line_end) = raw[pos..].windows(2).position(|w| w == b"\r\n").map(|i| pos + i) else { break };
        let size_hex = String::from_utf8_lossy(&raw[pos..line_end]).trim().split(';').next().unwrap_or("0").to_string();
        let Ok(size) = usize::from_str_radix(size_hex.trim(), 16) else { break };
        pos = line_end + 2;
        if size == 0 { break; }
        if pos + size > raw.len() { break; }
        out.extend_from_slice(&raw[pos..pos + size]);
        pos += size + 2;
    }
    out
}

fn http_request(method: &str, port: u16, path: &str, headers: &[(&str, &str)], body: &str) -> Result<PlainHttpResponse, String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| format!("connect 127.0.0.1:{port} failed: {e}"))?;
    stream.set_read_timeout(Some(Duration::from_secs(20))).ok();
    stream.set_write_timeout(Some(Duration::from_secs(20))).ok();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        body.len()
    );
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    req.push_str(body);
    stream.write_all(req.as_bytes()).map_err(|e| format!("write http request failed: {e}"))?;

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| format!("read http response failed: {e}"))?;
    let text = String::from_utf8_lossy(&raw).to_string();
    let head_end = text.find("\r\n\r\n").ok_or_else(|| "malformed http response".to_string())?;
    let head = &text[..head_end];
    let status = head.split_whitespace().nth(1).and_then(|s| s.parse::<u16>().ok()).unwrap_or(0);
    let is_chunked = head.to_ascii_lowercase().contains("transfer-encoding:") && head.to_ascii_lowercase().contains("chunked");
    let body = if is_chunked {
        String::from_utf8_lossy(&decode_chunked(&raw[head_end + 4..])).to_string()
    } else {
        text[head_end + 4..].to_string()
    };
    Ok(PlainHttpResponse { status, body })
}

fn random_hex(bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).map_err(|e| format!("system CSPRNG unavailable: {e}"))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

fn detect_lan_ipv4() -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(local) = sock.local_addr() {
                let ip = local.ip().to_string();
                if !ip.starts_with("127.") && !ip.starts_with("169.254.") {
                    out.push(ip);
                }
            }
        }
    }
    out
}

/// Strips Windows verbatim path prefix (\\?\) so child processes (node.exe) and Node's
/// internal path parser never mis-handle extended-length paths like \\?\D:\... -> D:
fn clean_path(p: &Path) -> PathBuf {
    let s = p.to_string_lossy().to_string();
    if let Some(rest) = s.strip_prefix("\\\\?\\UNC\\") {
        return PathBuf::from(format!("\\\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix("\\\\?\\") {
        return PathBuf::from(rest);
    }
    p.to_path_buf()
}

fn resource_root(app: &tauri::AppHandle) -> PathBuf {
    use tauri::Manager;
    if let Ok(dir) = app.path().resource_dir() {
        if dir.join("server").join("server.mjs").exists() {
            return clean_path(&dir);
        }
        if dir.join("resources").join("server").join("server.mjs").exists() {
            return clean_path(&dir.join("resources"));
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources")
}

fn spawn_server_child(
    res_root: &Path,
    data_dir: &Path,
    setup_key: &str,
    link_secret: &str,
    ffmpeg_path: Option<&Path>,
    ffprobe_path: Option<&Path>,
) -> Result<(Child, u16), String> {
    let node_exe = if cfg!(windows) {
        let bundled = clean_path(&res_root.join("runtime").join("node.exe"));
        if bundled.exists() { bundled } else { PathBuf::from("node") }
    } else {
        PathBuf::from("node")
    };
    let script = clean_path(&res_root.join("server").join("server.mjs"));
    if !script.exists() {
        return Err(format!("embedded server script not found at {}", script.display()));
    }
    let migrations = clean_path(&res_root.join("server").join("migrations"));
    let data_dir_clean = clean_path(data_dir);
    std::fs::create_dir_all(&data_dir_clean).map_err(|e| format!("create data dir failed: {e}"))?;
    std::fs::create_dir_all(data_dir_clean.join("media")).map_err(|e| format!("create media dir failed: {e}"))?;

    // Persist linkSecret inside the embedded server's data dir so it survives app restarts and
    // matches the file embedded-main.ts reads (p2p-link-secret).
    let link_file = data_dir_clean.join("p2p-link-secret");
    let _ = std::fs::write(&link_file, format!("{link_secret}\n"));

    let log_path = data_dir_clean.join("server.log");
    let log_file = std::fs::OpenOptions::new().create(true).append(true).open(&log_path)
        .map_err(|e| format!("open server log failed: {e}"))?;
    let log_err = log_file.try_clone().map_err(|e| e.to_string())?;

    let mut cmd = Command::new(&node_exe);
    cmd.arg(&script)
        .current_dir(&data_dir_clean)
        .env("ACME_EMBEDDED_SERVER", "1")
        .env("ACME_MIGRATIONS_DIR", &migrations)
        .env("ACME_LOCAL_PORT", "0")
        .env("ACME_P2P_LINK_SECRET", link_secret)
        .env("LOG_LEVEL", "warn")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log_err));
    if let Some(ff) = ffmpeg_path {
        cmd.env("ACME_FFMPEG_PATH", clean_path(ff));
    }
    if let Some(fp) = ffprobe_path {
        cmd.env("ACME_FFPROBE_PATH", clean_path(fp));
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd.spawn().map_err(|e| format!("failed to start embedded node runtime ({}): {e}", node_exe.display()))?;
    let mut stdin = child.stdin.take().ok_or_else(|| "cannot open embedded server stdin".to_string())?;
    let payload = json!({
        "setupKey": setup_key,
        "dataDir": data_dir_clean.to_string_lossy(),
        "ffmpegPath": ffmpeg_path.map(|p| p.to_string_lossy().to_string()),
        "ffprobePath": ffprobe_path.map(|p| p.to_string_lossy().to_string()),
    });
    let write_res = writeln!(stdin, "{payload}").and_then(|_| stdin.flush());
    // Drop stdin immediately: only the first line is needed and closing stdin never leaks it further.
    drop(stdin);
    write_res.map_err(|e| format!("failed to write startup key to embedded server: {e}"))?;

    let stdout = child.stdout.take().ok_or_else(|| "cannot read embedded server stdout".to_string())?;
    let (tx, rx) = std::sync::mpsc::channel::<u16>();
    let log_path_for_thread = log_path.clone();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        let mut port_sent = false;
        for line in reader.lines() {
            let Ok(line) = line else { break };
            if !port_sent {
                if let Some(rest) = line.strip_prefix("ACME_LOCAL_SERVER_READY ") {
                    if let Ok(v) = serde_json::from_str::<Value>(rest) {
                        if let Some(p) = v.get("port").and_then(|x| x.as_u64()) {
                            let _ = tx.send(p as u16);
                            port_sent = true;
                            continue;
                        }
                    }
                }
            }
            // Never persist the readiness line or potential secret-bearing lines into server.log.
            if !line.contains("linkSecret") && !line.contains("setupKey") {
                if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&log_path_for_thread) {
                    let _ = writeln!(f, "{line}");
                }
            }
        }
    });

    let read_log_tail = |p: &Path| -> String {
        std::fs::read_to_string(p).ok()
            .map(|s| {
                let lines: Vec<&str> = s.lines()
                    .filter(|l| !l.contains("ExperimentalWarning") && !l.contains("trace-warnings") && !l.trim().is_empty())
                    .collect();
                lines.iter().rev().take(8).rev().cloned().collect::<Vec<_>>().join(" | ")
            })
            .unwrap_or_default()
    };
    // Poll readiness + child liveness every 200ms; fail fast if child exits so user never waits 90s on a crash.
    let deadline = std::time::Instant::now() + Duration::from_secs(60);
    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            let _ = child.kill();
            let _ = child.wait();
            let tail = read_log_tail(&log_path); return Err(format!("内置服务端 60 秒内未就绪。日志：{}。最近错误：{}", log_path.display(), tail));
        }
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(port) => return Ok((child, port)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        let tail = read_log_tail(&log_path); return Err(format!("内置服务端进程提前退出（{}）。最近错误：{}（完整日志：{}）", status, tail, log_path.display()));
                    }
                    Ok(None) => {}
                    Err(e) => {
                        return Err(format!("检查内置服务端状态失败: {e}"));
                    }
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("内置服务端输出管道意外关闭，请查看日志 {}", log_path.display()));
            }
        }
    }
}

fn fetch_local_session(port: u16, setup_key: &str) -> Result<Value, String> {
    let res = http_request("POST", port, "/__acme_local/session", &[("x-acme-local-key", setup_key)], "{}")?;
    if res.status != 200 {
        return Err(format!("local session issue failed (HTTP {}): {}", res.status, res.body));
    }
    serde_json::from_str(&res.body).map_err(|e| format!("invalid local session JSON: {e}"))
}

pub fn start_local_server(app: &tauri::AppHandle, data_dir: PathBuf) -> Result<LocalServerHandle, String> {
    let res_root = resource_root(app);
    let ffmpeg = res_root.join("ffmpeg").join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" });
    let ffprobe = res_root.join("ffmpeg").join(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
    let setup_key = random_hex(32)?;
    let server_dir = data_dir.join("local-server");
    std::fs::create_dir_all(&server_dir).map_err(|e| format!("create local server dir failed: {e}"))?;
    // Reuse persisted linkSecret if present so phones stay paired across desktop restarts.
    let link_secret_file = server_dir.join("p2p-link-secret");
    let persisted = std::fs::read_to_string(&link_secret_file).unwrap_or_default().trim().to_string();
    let link_secret = if persisted.len() >= 32 { persisted } else { random_hex(24)? };

    let (child, port) = spawn_server_child(
        &res_root,
        &server_dir,
        &setup_key,
        &link_secret,
        if ffmpeg.exists() { Some(ffmpeg.as_path()) } else { None },
        if ffprobe.exists() { Some(ffprobe.as_path()) } else { None },
    )?;

    let lan_urls = detect_lan_ipv4().into_iter().map(|ip| format!("http://{ip}:{port}")).collect();
    #[cfg(windows)]
    let _job = {
        use std::os::windows::io::AsRawHandle;
        win_job::attach(child.as_raw_handle())
    };

    Ok(LocalServerHandle {
        child: Mutex::new(child),
        #[cfg(windows)]
        _job,
        info: LocalServerInfo {
            port,
            loopback_url: format!("http://127.0.0.1:{port}"),
            lan_urls,
            link_secret,
        },
        setup_key,
    })
}

impl LocalServerHandle {
    pub fn is_alive(&self) -> bool {
        if let Ok(mut guard) = self.child.lock() {
            return matches!(guard.try_wait(), Ok(None));
        }
        false
    }

    pub fn current_session(&self) -> Result<Value, String> {
        let mut s = fetch_local_session(self.info.port, &self.setup_key)?;
        s["instanceUrl"] = Value::String(self.info.loopback_url.clone());
        s["linkSecret"] = Value::String(self.info.link_secret.clone());
        s["mode"] = Value::String("local".to_string());
        Ok(s)
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.child.lock() {
            let _ = guard.kill();
            let _ = guard.wait();
        }
    }
}
