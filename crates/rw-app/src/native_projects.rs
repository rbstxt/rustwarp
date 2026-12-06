// SPDX-License-Identifier: GPL-3.0-only
//! Remote project loading for the desktop shell.
//!
//! Mirrors `web/projects.js` and TurboWarp's `project-fetcher-hoc.jsx` /
//! `tw-project-meta-fetcher-hoc.jsx`:
//!
//! - project ids (`#123`, `123`) resolve a token through the TurboWarp trampoline
//!   (`https://trampoline.turbowarp.org/api/projects/123`) and download
//!   `https://projects.scratch.mit.edu/123?token=...`;
//! - direct project URLs are fetched as-is (`.sb3` archives or `project.json`);
//! - assets referenced by a downloaded `project.json` come from
//!   `https://assets.scratch.mit.edu/internalapi/asset/<md5ext>/get/` and are packed into an
//!   in-memory `.sb3` so the existing `Sb3Project`/scratch-vm load path stays unchanged.
//!
//! Error kinds mirror `tw-load-project-error.js` so the existing
//! `Event::ProjectLoadError` UI (unshared / legal / generic) is reused.

use std::collections::HashMap;
use std::time::Duration;

use rw_core::ProjectLoadErrorKind;
use rw_host_core::project_guard::{guard_project_json, guard_svg_upload};
use rw_host_core::sb3::{Sb3Project, plan_initial_asset_priority};
use rw_host_core::ProjectLimits;
use serde_json::Value;

const DEFAULT_PROJECT_HOST: &str = "https://projects.scratch.mit.edu";
const DEFAULT_ASSET_HOST: &str = "https://assets.scratch.mit.edu";
const DEFAULT_METADATA_HOSTS: [&str; 2] =
    ["https://trampoline.turbowarp.org", "https://trampoline.turbowarp.xyz"];

/// Hosts and URL bases used for remote project loading (injected in tests).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteProjectEndpoints {
    pub metadata_hosts: Vec<String>,
    pub project_host: String,
    pub asset_host: String,
}

impl Default for RemoteProjectEndpoints {
    fn default() -> Self {
        Self {
            metadata_hosts: DEFAULT_METADATA_HOSTS
                .iter()
                .map(|host| (*host).to_owned())
                .collect(),
            project_host: DEFAULT_PROJECT_HOST.to_owned(),
            asset_host: DEFAULT_ASSET_HOST.to_owned(),
        }
    }
}

/// TurboWarp project metadata (`trampoline` response fields used by the editor).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RemoteProjectMetadata {
    pub title: Option<String>,
    pub project_id: String,
    pub author_username: Option<String>,
    pub author_id: Option<String>,
    pub author_thumbnail: Option<String>,
    pub instructions: String,
    pub credits: String,
    pub project_token: Option<String>,
}

/// A fully downloaded project ready for `DesktopRuntimeState::load_sb3_bytes`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteProject {
    pub bytes: Vec<u8>,
    pub metadata: RemoteProjectMetadata,
}

/// Error mapped by the native shell to `Event::ProjectLoadError`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteProjectError {
    pub kind: ProjectLoadErrorKind,
    pub message: String,
    pub more_url: Option<String>,
}

impl RemoteProjectError {
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            kind: ProjectLoadErrorKind::Invalid,
            message: message.into(),
            more_url: None,
        }
    }
}

/// What a CLI argument or `?project_url=` value points at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProjectSource {
    /// A Scratch project id plus an optional explicit token (`#123?token=...`).
    Id { id: String, token: Option<String> },
    /// An arbitrary HTTP(S) `.sb3`/`project.json` URL.
    Url(String),
}

/// Returns `true` when a CLI argument should be treated as a remote project rather than a local
/// file path.
pub fn is_remote_project_input(input: &str) -> bool {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('#') {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return true;
    }
    let without_query = lower.split(['?', '#']).next().unwrap_or("");
    if !without_query.is_empty() && without_query.chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    let host_part = without_query.split('/').next().unwrap_or("");
    matches!(
        host_part,
        "scratch.mit.edu"
            | "www.scratch.mit.edu"
            | "turbowarp.org"
            | "www.turbowarp.org"
            | "turbowarp.xyz"
            | "www.turbowarp.xyz"
            | "projects.scratch.mit.edu"
    )
}

/// Parse `#123`, `123?token=...`, Scratch/TurboWarp project URLs, or a direct project URL.
pub fn parse_project_input(input: &str) -> Result<ProjectSource, RemoteProjectError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(RemoteProjectError::invalid("A project URL is required"));
    }
    if let Some(rest) = trimmed.strip_prefix('#') {
        return parse_id_and_token(rest);
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return parse_url_source(trimmed);
    }
    if !trimmed.contains('/')
        && trimmed
            .split('?')
            .next()
            .unwrap_or("")
            .chars()
            .all(|c| c.is_ascii_digit())
    {
        return parse_id_and_token(trimmed);
    }
    // Bare `scratch.mit.edu/projects/123` / `turbowarp.org/123`.
    if is_remote_project_input(trimmed) {
        return parse_url_source(&format!("https://{trimmed}"));
    }
    Err(RemoteProjectError::invalid(format!(
        "Invalid Scratch project ID: {trimmed}"
    )))
}

fn parse_id_and_token(input: &str) -> Result<ProjectSource, RemoteProjectError> {
    let (id, query) = match input.split_once('?') {
        Some((id, query)) => (id, Some(query)),
        None => (input, None),
    };
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) {
        return Err(RemoteProjectError::invalid(format!(
            "Invalid Scratch project ID: {id}"
        )));
    }
    Ok(ProjectSource::Id {
        id: id.to_owned(),
        token: query.and_then(|query| query_param(query, "token")),
    })
}

fn parse_url_source(input: &str) -> Result<ProjectSource, RemoteProjectError> {
    let (scheme, rest) = input
        .split_once("://")
        .ok_or_else(|| RemoteProjectError::invalid("A project URL is required"))?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(RemoteProjectError::invalid(format!(
            "Unsupported project URL scheme: {scheme}"
        )));
    }
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let host = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host)
        .split(':')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let path_and_query = &rest[authority_end..];
    let path_end = path_and_query
        .find(['?', '#'])
        .unwrap_or(path_and_query.len());
    let path = &path_and_query[..path_end];
    let query = path_and_query[path_end..]
        .strip_prefix('?')
        .unwrap_or("")
        .split('#')
        .next()
        .unwrap_or("");

    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let scratch_id = match host.as_str() {
        "scratch.mit.edu" | "www.scratch.mit.edu" => segments
            .windows(2)
            .find(|pair| pair[0].eq_ignore_ascii_case("projects"))
            .map(|pair| pair[1]),
        "turbowarp.org" | "www.turbowarp.org" | "turbowarp.xyz" | "www.turbowarp.xyz" => {
            segments.first().copied()
        }
        "projects.scratch.mit.edu" => segments.first().copied(),
        _ => None,
    };
    if let Some(id) = scratch_id
        && !id.is_empty()
        && id.chars().all(|c| c.is_ascii_digit())
    {
        return Ok(ProjectSource::Id {
            id: id.to_owned(),
            token: query_param(query, "token"),
        });
    }

    Ok(ProjectSource::Url(input.to_owned()))
}

fn query_param(query: &str, name: &str) -> Option<String> {
    query.split('&').find_map(|part| {
        let (key, value) = part.split_once('=')?;
        if percent_decode(key) == name && !value.is_empty() {
            Some(percent_decode(value))
        } else {
            None
        }
    })
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(hi), Some(lo)) = (hi, lo) {
                    out.push((hi << 4 | lo) as u8);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Download a project by id or URL.
pub fn fetch_remote_project(
    input: &str,
    endpoints: &RemoteProjectEndpoints,
) -> Result<RemoteProject, RemoteProjectError> {
    let source = parse_project_input(input)?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(30)))
        .http_status_as_error(false)
        .build()
        .into();

    match source {
        ProjectSource::Id { id, token } => {
            if id == "0" {
                return Err(RemoteProjectError::invalid(
                    "Project id 0 is the built-in default project",
                ));
            }
            let metadata_result = fetch_project_metadata(&agent, &id, endpoints);
            let metadata = match metadata_result {
                Ok(metadata) => Some(metadata),
                Err(err) if err.kind == ProjectLoadErrorKind::Unshared || err.kind == ProjectLoadErrorKind::Legal => {
                    return Err(err);
                }
                Err(err) => {
                    if token.is_none() {
                        return Err(err);
                    }
                    None
                }
            };
            let token = token.or_else(|| {
                metadata
                    .as_ref()
                    .and_then(|metadata| metadata.project_token.clone())
            });

            let mut url = format!(
                "{}/{}",
                endpoints.project_host.trim_end_matches('/'),
                id
            );
            if let Some(token) = &token {
                url.push_str("?token=");
                url.push_str(token);
            }
            let (status, body) = http_get(&agent, &url).map_err(|err| {
                RemoteProjectError::invalid(format!("Could not load project: {err}"))
            })?;
            if !(200..300).contains(&status) {
                return Err(RemoteProjectError::invalid(format!(
                    "Could not load project: HTTP {status}"
                )));
            }
            let bytes = project_body_to_sb3(&agent, body, endpoints)?;
            let mut metadata = metadata.unwrap_or_else(|| RemoteProjectMetadata {
                project_id: id.clone(),
                ..Default::default()
            });
            metadata.project_id = id;
            Ok(RemoteProject { bytes, metadata })
        }
        ProjectSource::Url(url) => {
            let (status, body) = http_get(&agent, &url).map_err(|err| {
                RemoteProjectError::invalid(format!("Could not load project: {err}"))
            })?;
            if !(200..300).contains(&status) {
                return Err(RemoteProjectError::invalid(format!(
                    "Could not load project: HTTP {status}"
                )));
            }
            let bytes = project_body_to_sb3(&agent, body, endpoints)?;
            Ok(RemoteProject {
                bytes,
                metadata: RemoteProjectMetadata::default(),
            })
        }
    }
}

fn fetch_project_metadata(
    agent: &ureq::Agent,
    id: &str,
    endpoints: &RemoteProjectEndpoints,
) -> Result<RemoteProjectMetadata, RemoteProjectError> {
    let mut first_error: Option<String> = None;
    for host in &endpoints.metadata_hosts {
        let url = format!(
            "{}/api/projects/{}?rudebuster={}",
            host.trim_end_matches('/'),
            id,
            cache_buster()
        );
        let (status, body) = match http_get(agent, &url) {
            Ok(response) => response,
            Err(err) => {
                first_error.get_or_insert(format!("Fetching {url} failed: {err}"));
                continue;
            }
        };
        if status == 400 || status == 404 {
            return Err(RemoteProjectError {
                kind: ProjectLoadErrorKind::Unshared,
                message: format!(
                    "Project is probably unshared or does not exist; HTTP {status}"
                ),
                more_url: None,
            });
        }
        if status == 451 {
            let more_url = serde_json::from_slice::<Value>(&body)
                .ok()
                .and_then(|value| {
                    value
                        .get("url")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                });
            return Err(RemoteProjectError {
                kind: ProjectLoadErrorKind::Legal,
                message: "Project is unavailable for legal reasons".to_owned(),
                more_url,
            });
        }
        if !(200..300).contains(&status) {
            first_error.get_or_insert(format!("Fetching {url} failed: HTTP {status}"));
            continue;
        }
        let value: Value = serde_json::from_slice(&body).map_err(|err| {
            RemoteProjectError::invalid(format!(
                "Fetching {url} failed: invalid JSON: {err}"
            ))
        })?;
        return Ok(metadata_from_json(id, &value));
    }
    Err(RemoteProjectError::invalid(
        first_error.unwrap_or_else(|| format!("Could not fetch metadata for project {id}")),
    ))
}

fn metadata_from_json(id: &str, value: &Value) -> RemoteProjectMetadata {
    let title = value
        .get("title")
        .and_then(Value::as_str)
        .filter(|title| !title.is_empty())
        .map(str::to_owned);
    let author = value.get("author");
    let author_username = author
        .and_then(|author| author.get("username"))
        .and_then(Value::as_str)
        .filter(|username| !username.is_empty())
        .map(str::to_owned);
    let author_id = author
        .and_then(|author| author.get("id"))
        .and_then(|id| {
            id.as_str()
                .map(str::to_owned)
                .or_else(|| id.as_u64().map(|id| id.to_string()))
        });
    let author_thumbnail = author_id
        .as_ref()
        .map(|id| format!("https://trampoline.turbowarp.org/avatars/{id}"));
    let instructions = value
        .get("instructions")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let credits = value
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let project_token = value
        .get("project_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .map(str::to_owned);
    RemoteProjectMetadata {
        title,
        project_id: id.to_owned(),
        author_username,
        author_id,
        author_thumbnail,
        instructions,
        credits,
        project_token,
    }
}

/// Accept either a zipped `.sb3` or a bare Scratch 3 `project.json`, packing the latter together
/// with its downloaded assets into an in-memory `.sb3`.
///
/// Every byte the network hands over is bounded: the compressed body, the parsed `project.json`,
/// and the total rebuilt archive all pass through `rw_host_core::ProjectLimits` before this
/// returns, so the UI thread never receives an archive it must defend itself against.
fn project_body_to_sb3(
    agent: &ureq::Agent,
    body: Vec<u8>,
    endpoints: &RemoteProjectEndpoints,
) -> Result<Vec<u8>, RemoteProjectError> {
    let limits = ProjectLimits::default();
    let trimmed_start = body
        .iter()
        .position(|byte| !byte.is_ascii_whitespace())
        .unwrap_or(body.len());
    if body.len() >= 2 && &body[..2] == b"PK" {
        if body.len() > limits.max_compressed_bytes {
            return Err(RemoteProjectError::invalid(format!(
                "Could not load project: the project archive is larger than the {} limit",
                limits.max_compressed_bytes / (1024 * 1024)
            )));
        }
        return Ok(body);
    }
    if body.get(trimmed_start) != Some(&b'{') {
        return Err(RemoteProjectError::invalid(
            "Could not load project: unsupported project data",
        ));
    }
    if body.len() > limits.max_project_json_bytes {
        return Err(RemoteProjectError::invalid(format!(
            "Could not load project: project.json is larger than the {} limit",
            limits.max_project_json_bytes / (1024 * 1024)
        )));
    }
    let project_json: Value = serde_json::from_slice(&body).map_err(|err| {
        RemoteProjectError::invalid(format!("Could not load project: invalid project.json: {err}"))
    })?;
    // Target, block, list and asset ceilings before downloading anything the project names.
    if let Err(err) = guard_project_json(&project_json, limits, true) {
        return Err(RemoteProjectError::invalid(format!(
            "Could not load project: {err}"
        )));
    }
    let plan = plan_initial_asset_priority(&project_json);
    let mut assets: HashMap<String, Vec<u8>> = HashMap::new();
    let mut total = 0usize;
    for md5ext in plan
        .priority_assets
        .iter()
        .chain(plan.deferred_assets.iter())
    {
        let url = format!(
            "{}/internalapi/asset/{md5ext}/get/",
            endpoints.asset_host.trim_end_matches('/')
        );
        let (status, bytes) = http_get(agent, &url).map_err(|err| {
            RemoteProjectError::invalid(format!(
                "Could not load project: asset {md5ext}: {err}"
            ))
        })?;
        if !(200..300).contains(&status) {
            return Err(RemoteProjectError::invalid(format!(
                "Could not load project: HTTP {status} for asset {md5ext}"
            )));
        }
        total = total.saturating_add(bytes.len());
        if total > limits.max_uncompressed_total || bytes.len() > limits.max_entry_bytes {
            return Err(RemoteProjectError::invalid(
                "Could not load project: the project assets exceed the size limit",
            ));
        }
        // An SVG asset must satisfy the same element/nesting ceilings as an uploaded costume
        // (bug #51); a remote `.sb3` gets this from `Sb3Project::from_zip_bytes_limited`, but this
        // bare-`project.json` path re-packs the assets itself.
        if md5ext.to_ascii_lowercase().ends_with(".svg")
            && let Err(err) = guard_svg_upload(md5ext, &bytes, limits)
        {
            return Err(RemoteProjectError::invalid(format!(
                "Could not load project: {err}"
            )));
        }
        assets.insert(md5ext.clone(), bytes);
    }
    let sb3 = Sb3Project::new(project_json, assets)
        .to_zip_bytes()
        .map_err(|err| RemoteProjectError::invalid(format!("Could not load project: {err}")))?;
    if sb3.len() > limits.max_compressed_bytes {
        return Err(RemoteProjectError::invalid(format!(
            "Could not load project: the project archive is larger than the {} limit",
            limits.max_compressed_bytes / (1024 * 1024)
        )));
    }
    Ok(sb3)
}

fn http_get(agent: &ureq::Agent, url: &str) -> Result<(u16, Vec<u8>), String> {
    let mut response = agent
        .get(url)
        .call()
        .map_err(|err| err.to_string())?;
    let status = response.status().as_u16();
    let body = response
        .body_mut()
        .read_to_vec()
        .map_err(|err| err.to_string())?;
    Ok((status, body))
}

fn cache_buster() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    const PROJECT_TOKEN: &str = "token123";
    const ASSET_MD5EXT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.svg";
    const ASSET_BYTES: &[u8] = b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>";

    /// Upper bound for one fake connection (request read + response write). Bounded so a stalled
    /// client cannot wedge `FakeServer::drop`'s join on a slow CI runner.
    const CONNECTION_TIMEOUT: Duration = Duration::from_secs(10);

    struct FakeServer {
        base: String,
        address: SocketAddr,
        requests: Arc<Mutex<Vec<String>>>,
        shutdown: Arc<AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl FakeServer {
        fn start(routes: Vec<(String, u16, Vec<u8>)>) -> Self {
            // The listener is blocked on `accept` in a dedicated thread and is *not* put in
            // non-blocking mode: polling it in a sleep loop made the server miss connections and,
            // on BSD kernels (macOS CI runners), handed out accepted sockets that inherited
            // `O_NONBLOCK`, so the handler's first `read` failed with `WouldBlock` and the
            // connection was dropped mid-request. That surfaced as a spurious client IO error
            // instead of an HTTP response.
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind fake server");
            // `bind` runs before `start` returns, so a client connecting immediately is queued in
            // the kernel's listen backlog. No readiness handshake and no sleep loop are needed.
            let address = listener.local_addr().expect("fake server address");
            let base = format!("http://{address}");
            let requests = Arc::new(Mutex::new(Vec::new()));
            let shutdown = Arc::new(AtomicBool::new(false));
            let routes = Arc::new(routes);
            let thread_requests = Arc::clone(&requests);
            let thread_shutdown = Arc::clone(&shutdown);
            let handle = std::thread::spawn(move || {
                loop {
                    let (stream, _) = match listener.accept() {
                        Ok(accepted) => accepted,
                        Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    };
                    if thread_shutdown.load(Ordering::SeqCst) {
                        break;
                    }
                    // Serve inline: connections are handled in arrival order, nothing outlives the
                    // test, and `request_paths()` can never race a detached handler thread.
                    serve_connection(stream, &routes, &thread_requests);
                }
            });
            Self {
                base,
                address,
                requests,
                shutdown,
                handle: Some(handle),
            }
        }

        fn endpoints(&self) -> RemoteProjectEndpoints {
            RemoteProjectEndpoints {
                metadata_hosts: vec![self.base.clone()],
                project_host: self.base.clone(),
                asset_host: self.base.clone(),
            }
        }

        fn request_paths(&self) -> Vec<String> {
            self.requests
                .lock()
                .unwrap()
                .iter()
                .map(|line| line.split_whitespace().nth(1).unwrap_or("").to_owned())
                .collect()
        }
    }

    impl Drop for FakeServer {
        fn drop(&mut self) {
            // Unblock the dedicated `accept` thread with one throwaway connection instead of
            // polling for a shutdown flag. The listener thread sees the flag right after `accept`
            // returns and exits without serving it.
            self.shutdown.store(true, Ordering::SeqCst);
            let _ = TcpStream::connect_timeout(&self.address, CONNECTION_TIMEOUT);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    fn serve_connection(
        mut stream: TcpStream,
        routes: &[(String, u16, Vec<u8>)],
        requests: &Mutex<Vec<String>>,
    ) {
        // Defensive: an accepted socket must be blocking for the reads below to wait for a request
        // that has not arrived yet. A handler that gives up on `WouldBlock` closes the socket with
        // the request still unread, which the peer sees as a reset (`ECONNRESET`), and ureq then
        // reports `io: Invalid argument (os error 22)` when it arms its read timeout on the dead
        // socket instead of receiving the response.
        if stream.set_nonblocking(false).is_err() {
            return;
        }
        // Bounded waits: a bug in the client fails the test instead of hanging the runner.
        if stream.set_read_timeout(Some(CONNECTION_TIMEOUT)).is_err() {
            return;
        }
        if stream.set_write_timeout(Some(CONNECTION_TIMEOUT)).is_err() {
            return;
        }
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 1024];
        while !buffer.windows(4).any(|window| window == b"\r\n\r\n") {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => buffer.extend_from_slice(&chunk[..n]),
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return,
            }
            if buffer.len() > 64 * 1024 {
                return;
            }
        }
        let line = String::from_utf8_lossy(&buffer)
            .lines()
            .next()
            .unwrap_or("")
            .to_owned();
        let path = line
            .split_whitespace()
            .nth(1)
            .unwrap_or("")
            .split('?')
            .next()
            .unwrap_or("")
            .to_owned();
        requests.lock().unwrap().push(line);

        let route = routes.iter().find(|(route, _, _)| *route == path);
        let (status, body): (u16, &[u8]) = match route {
            Some((_, status, body)) => (*status, body.as_slice()),
            None => (404, b""),
        };
        let reason = match status {
            200 => "OK",
            451 => "Unavailable For Legal Reasons",
            _ => "Not Found",
        };
        let header = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\nContent-Type: application/octet-stream\r\n\r\n",
            body.len()
        );
        let _ = stream.write_all(header.as_bytes());
        let _ = stream.write_all(body);
        let _ = stream.flush();
    }

    fn project_json() -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "targets": [
                {
                    "isStage": true,
                    "name": "Stage",
                    "currentCostume": 0,
                    "costumes": [
                        {
                            "name": "backdrop1",
                            "assetId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                            "dataFormat": "svg",
                            "md5ext": ASSET_MD5EXT
                        }
                    ],
                    "sounds": []
                }
            ],
            "meta": { "semver": "3.0.0" }
        }))
        .unwrap()
    }

    fn metadata_json() -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "id": 123,
            "title": "Remote Project",
            "instructions": "Do the thing",
            "description": "Credits here",
            "project_token": PROJECT_TOKEN,
            "author": { "id": 42, "username": "Scratcher" }
        }))
        .unwrap()
    }

    #[test]
    fn parses_ids_and_project_urls() {
        assert!(is_remote_project_input("#123"));
        assert!(is_remote_project_input("123"));
        assert!(is_remote_project_input("https://scratch.mit.edu/projects/123/"));
        assert!(is_remote_project_input("scratch.mit.edu/projects/123"));
        assert!(!is_remote_project_input("project.sb3"));
        assert!(!is_remote_project_input("./123"));

        assert_eq!(
            parse_project_input("#123?token=abc").unwrap(),
            ProjectSource::Id {
                id: "123".into(),
                token: Some("abc".into())
            }
        );
        for url in [
            "https://scratch.mit.edu/projects/123/editor",
            "https://turbowarp.org/123",
            "https://turbowarp.org/123/embed?token=abc",
            "https://projects.scratch.mit.edu/123",
            "123",
        ] {
            let parsed = parse_project_input(url).unwrap();
            match parsed {
                ProjectSource::Id { id, .. } => assert_eq!(id, "123", "{url}"),
                other => panic!("expected id for {url}, got {other:?}"),
            }
        }
        assert_eq!(
            parse_project_input("https://turbowarp.org/123?token=abc").unwrap(),
            ProjectSource::Id {
                id: "123".into(),
                token: Some("abc".into())
            }
        );
        assert_eq!(
            parse_project_input("https://example.test/game.sb3").unwrap(),
            ProjectSource::Url("https://example.test/game.sb3".into())
        );
        assert!(parse_project_input("not a project").is_err());
    }

    #[test]
    fn fetches_metadata_project_and_assets_by_id() {
        let server = FakeServer::start(vec![
            (
                "/api/projects/123".into(),
                200,
                metadata_json(),
            ),
            (
                "/123".into(),
                200,
                project_json(),
            ),
            (
                format!("/internalapi/asset/{ASSET_MD5EXT}/get/"),
                200,
                ASSET_BYTES.to_vec(),
            ),
        ]);
        let project = fetch_remote_project("#123", &server.endpoints()).unwrap();
        assert_eq!(project.metadata.title.as_deref(), Some("Remote Project"));
        assert_eq!(project.metadata.author_username.as_deref(), Some("Scratcher"));
        assert_eq!(project.metadata.author_id.as_deref(), Some("42"));
        assert_eq!(
            project.metadata.author_thumbnail.as_deref(),
            Some("https://trampoline.turbowarp.org/avatars/42")
        );
        assert_eq!(project.metadata.instructions, "Do the thing");
        assert_eq!(project.metadata.credits, "Credits here");
        assert_eq!(project.metadata.project_id, "123");

        let parsed = Sb3Project::from_zip_bytes(&project.bytes).unwrap();
        assert_eq!(
            parsed.assets.get(ASSET_MD5EXT).map(Vec::as_slice),
            Some(ASSET_BYTES)
        );

        let paths = server.request_paths();
        assert!(paths.iter().any(|path| path.starts_with("/api/projects/123?")));
        assert!(paths.iter().any(|path| path == &format!("/123?token={PROJECT_TOKEN}")));
        assert!(paths.iter().any(|path| path == &format!("/internalapi/asset/{ASSET_MD5EXT}/get/")));
    }

    #[test]
    fn maps_unshared_legal_and_project_http_errors() {
        let unshared = FakeServer::start(vec![("/api/projects/404".into(), 404, Vec::new())]);
        let err = fetch_remote_project("#404", &unshared.endpoints()).unwrap_err();
        assert_eq!(err.kind, ProjectLoadErrorKind::Unshared);
        assert_eq!(err.message, "Project is probably unshared or does not exist; HTTP 404");

        let legal = FakeServer::start(vec![(
            "/api/projects/451".into(),
            451,
            br#"{"url":"https://example.test/legal"}"#.to_vec(),
        )]);
        let err = fetch_remote_project("#451", &legal.endpoints()).unwrap_err();
        assert_eq!(err.kind, ProjectLoadErrorKind::Legal);
        assert_eq!(err.message, "Project is unavailable for legal reasons");
        assert_eq!(err.more_url.as_deref(), Some("https://example.test/legal"));

        let project_error = FakeServer::start(vec![
            ("/api/projects/123".into(), 200, metadata_json()),
            ("/123".into(), 403, Vec::new()),
        ]);
        let err = fetch_remote_project("#123", &project_error.endpoints()).unwrap_err();
        assert_eq!(err.message, "Could not load project: HTTP 403");
    }

    #[test]
    fn direct_url_zip_and_json_projects_work() {
        let zip = Sb3Project::new(
            serde_json::from_slice(&project_json()).unwrap(),
            [(ASSET_MD5EXT.to_owned(), ASSET_BYTES.to_vec())]
                .into_iter()
                .collect(),
        )
        .to_zip_bytes()
        .unwrap();
        let server = FakeServer::start(vec![
            ("/game.sb3".into(), 200, zip.clone()),
            ("/game.json".into(), 200, project_json()),
            (
                format!("/internalapi/asset/{ASSET_MD5EXT}/get/"),
                200,
                ASSET_BYTES.to_vec(),
            ),
        ]);
        let endpoints = server.endpoints();
        let zipped = fetch_remote_project(&format!("{}/game.sb3", server.base), &endpoints).unwrap();
        assert_eq!(zipped.bytes, zip);

        let json =
            fetch_remote_project(&format!("{}/game.json", server.base), &endpoints).unwrap();
        let parsed = Sb3Project::from_zip_bytes(&json.bytes).unwrap();
        assert_eq!(
            parsed.assets.get(ASSET_MD5EXT).map(Vec::as_slice),
            Some(ASSET_BYTES)
        );
    }

    /// Regression for the CI flake in run 46227380652: the fake server used to `accept` on a
    /// non-blocking listener, and the accepted socket inherited `O_NONBLOCK`, so the handler's
    /// first `read` could see `WouldBlock`, give up, and close a socket whose request was still in
    /// flight. The client then reported `io: Invalid argument (os error 22)` instead of receiving
    /// the response. A client that connects and pauses before writing reproduces that ordering
    /// deterministically.
    #[test]
    fn fake_server_serves_a_client_that_writes_after_connecting() {
        let server = FakeServer::start(vec![("/slow".into(), 200, b"pong".to_vec())]);
        let mut stream = TcpStream::connect_timeout(&server.address, CONNECTION_TIMEOUT)
            .expect("connect fake server");
        stream
            .set_read_timeout(Some(CONNECTION_TIMEOUT))
            .expect("client read timeout");
        // Idle between connect and write, the way a preempted client does under load.
        std::thread::sleep(Duration::from_millis(250));
        stream
            .write_all(b"GET /slow HTTP/1.1\r\nHost: fake\r\nConnection: close\r\n\r\n")
            .expect("write request");
        let mut response = Vec::new();
        stream.read_to_end(&mut response).expect("read response");
        let response = String::from_utf8(response).expect("utf-8 response");

        assert!(
            response.starts_with("HTTP/1.1 200 OK"),
            "expected a served response, got {response:?}"
        );
        assert!(response.ends_with("pong"), "got {response:?}");
        // `request_paths()` returns the request-target column of each request line.
        assert_eq!(server.request_paths(), vec!["/slow".to_owned()]);
    }
}
