// SPDX-License-Identifier: GPL-3.0-only
//! Pure-native desktop host wiring for the `rustwarp` binary.
//!
//! Combines:
//! - [`rw_native_runtime::NativeRuntime`] (embedded V8 152 JIT + TurboWarp `scratch-vm`)
//! - [`rw_stage_render::GpuStageRenderer`] / [`rw_stage_render::StageRenderer`] (live `wgpu 30`
//!   and RGBA8 stage presentation inside egui)
//! - [`rw_host_core`] (`.sb3` ZIP reader/writer, [`SecurityPolicy`], [`RestorePointManager`],
//!   [`MonitorLayout`])
//! - [`rw_native_extensions::NativeExtensions`] (built-in software Scratch extensions)
//! - [`rfd::FileDialog`] (native macOS / Linux / Windows `.sb3` open & save dialogs)

use std::cell::RefCell;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rw_bridge::Runtime;
use rw_core::{Command, Event, ProjectLoadErrorKind};
use rw_host_core::sb3::{Sb3Project, plan_initial_asset_priority};
use rw_host_core::{
    MonitorLayout, RestorePointInput, RestorePointKind, RestoreStore, SecurityCapability,
    SecurityDecision, SecurityPolicy,
};
use rw_native_extensions::BuiltinExtensionId;
use rw_native_audio::AudioBackend as _;
use rw_native_runtime::{NativeError, NativeRuntime};
use rw_stage_render::GpuStageRenderer;
use serde_json::{Value, json};

use crate::native_cloud::{self, CloudEvent, CloudSession};
use crate::native_media::DesktopMedia;
use crate::native_monitors::StageMonitors;
use crate::native_projects::{self, RemoteProject, RemoteProjectEndpoints, RemoteProjectError,
    RemoteProjectMetadata};
use crate::native_restore::RestoreRepository;
use crate::native_settings::{self, NativeSettings};

const DEFAULT_FPS: u32 = 30;
const MIN_FPS: u32 = 1;
const MAX_FPS: u32 = 250;

/// Raw methods already implemented inside `crates/rw-native-runtime/js/host.js`.
const V8_RAW_METHODS: &[&str] = &[
    "renameSprite",
    "postSpriteInfo",
    "setTargetPosition",
    "goToFront",
    "startDrag",
    "stopDrag",
    "clearDragTarget",
    "keyDown",
    "keyUp",
    "postIOData",
    "setCompilerOptions",
    "setRuntimeOptions",
    "setVariableValue",
    "precompile",
    "blockListener",
    "flyoutBlockListener",
    "monitorBlockListener",
    "variableListener",
    "clearFlyoutBlocks",
    "refreshWorkspace",
    "getSoundBuffer",
    "updateSoundBuffer",
    "setCostume",
    "updateSvg",
    "updateBitmap",
    "updateStageMonitor",
    "setStageMonitorValue",
    "editStageMonitorList",
    // `virtual-machine.js:352-357` `storeProjectOptions` writes the `_twconfig_` Stage
    // comment; the desktop window calls it from Advanced Settings
    // (`components/tw-settings-modal/settings-modal.jsx:383-412`).
    "storeProjectOptions",
];

/// What a native upload dialog is for, mirroring `web/asset-actions.js` `picker` handlers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UploadKind {
    Sprite,
    Costume,
    Backdrop,
    Sound,
}

/// A pending file-picker request (opened on the next tick so the click frame can finish).
#[derive(Clone, Debug)]
pub struct UploadRequest {
    pub kind: UploadKind,
    /// HD upload fitting (`better-img-uploads` addon): `None` for a normal upload.
    pub hd_fitting: Option<String>,
    /// Explicit target; `None` uses the editing target.
    pub target: Option<String>,
}

/// A list monitor import waiting for the column prompt answer.
#[derive(Clone, Debug)]
pub struct ListImportRequest {
    pub monitor_id: String,
    pub text: String,
    pub columns: usize,
    /// Egui prompt id once the window shell opens the column question.
    pub prompt_id: Option<u64>,
}

/// Result of converting an OS drop into project changes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DropSummary {
    pub costumes: usize,
    pub sounds: usize,
    pub sprites: usize,
    pub failed: usize,
}

/// Summary returned by [`run_smoke_sb3`] for headless verification & CI smoke tests.
#[derive(Clone, Debug)]
pub struct SmokeReport {
    pub stage_width: u32,
    pub stage_height: u32,
    pub rgba_bytes: usize,
    pub non_white_pixels: usize,
    pub bubble_text_pixels: usize,
    pub steps_executed: u32,
    pub saved_sb3_bytes: usize,
    pub target_count: usize,
    pub monitor_count: usize,
    pub costume_bytes: usize,
    pub sound_frames: usize,
    pub nonzero_mix_samples: usize,
    pub audio_mode: &'static str,
    pub stopped: bool,
}

/// Shared desktop runtime state accessed by both `RustWarpApp` (via [`DesktopNativeRuntime`])
/// and the native window shell (via [`DesktopRuntimeHandle`]).
pub struct DesktopRuntimeState {
    vm: NativeRuntime,
    media: DesktopMedia,
    security: SecurityPolicy,
    restore: RestoreRepository,
    settings: NativeSettings,
    data_dir: Option<PathBuf>,
    cloud: CloudController,
    remote_load: Option<RemoteLoadJob>,
    project_id: Option<String>,
    project_meta: Option<RemoteProjectMetadata>,
    project_changed_since_restore: bool,
    has_cloud_variables: bool,
    monitor_layout: MonitorLayout,
    monitors: StageMonitors,
    monitor_editor_controls: bool,
    interactive_dialogs: bool,
    fps: u32,
    turbo: bool,
    last_step_at: Option<Instant>,
    stage_rect: Option<[f32; 4]>,
    input_blocked: bool,
    popup_rects: Vec<[f32; 4]>,
    pointer_down_on_stage: bool,
    pointer_down_on_monitor: bool,
    pressed_keys: HashSet<&'static str>,
    project_title: String,
    default_project: Rc<[u8]>,
    current_file_path: Option<PathBuf>,
    pending_events: Vec<Event>,
    open_dialog_pending: bool,
    save_dialog_pending: bool,
    save_target_override: Option<PathBuf>,
    /// Libraries: CDN downloads with a disk cache.
    library_assets: crate::native_library::LibraryAssets,
    /// Stage drag state for the editor (`containers/stage.jsx`).
    stage_drag: crate::native_stage_input::StageDrag,
    /// A pending native file picker for an upload action.
    upload_pending: Option<UploadRequest>,
    /// List monitor import waiting for the column prompt.
    list_import_pending: Option<ListImportRequest>,
    /// VM commands waiting for their library assets to download.
    library_pending: Vec<PendingLibraryCommand>,    /// Voice id of a library sound preview (native mixer).
    sound_preview: Option<rw_native_audio::VoiceId>,
    /// Library sound whose bytes are still downloading for a preview.
    sound_preview_pending: Option<String>,
    /// A background `.sb3` inflation + validation job (`begin_sb3_load`).
    sb3_load: Option<Sb3LoadJob>,
    /// Whether the UI is in the editor. The player / fullscreen / embed never materialize a block
    /// workspace, matching TurboWarp's player (#700594743 plays there in ~2 s).
    in_editor: bool,
}

/// `.sb3` inflation and pre-validation running off the UI thread.
///
/// `load_sb3_bytes` used to inflate (`Sb3Project::from_zip_bytes`) and validate on the egui thread,
/// so a large archive froze the window. The worker only does the pure-Rust work; the VM command
/// still runs on the UI thread, where the V8 isolate lives.
struct Sb3LoadJob {
    handle: JoinHandle<Result<PreparedProject, String>>,
    metadata: Sb3LoadMetadata,
}

/// Pre-checked archive produced by the background worker.
struct PreparedProject {
    bytes: Vec<u8>,
    parsed: Sb3Project,
    plan: rw_host_core::AssetLoadPlan,
}

/// What the UI thread needs to restore file/project metadata after a background load.
#[derive(Clone, Debug, Default)]
struct Sb3LoadMetadata {
    project_title: Option<String>,
    file_path: Option<PathBuf>,
    file_name: Option<String>,
    /// Remote project identity, when the archive came from a project id or URL.
    project_id: Option<String>,
    project_meta: Option<RemoteProjectMetadata>,
}

/// Spawn a worker that validates and parses an `.sb3` archive with the malicious-project ceilings.
///
/// `validate_blocks` is set in editor mode only: the player never builds a workspace, so a project
/// TurboWarp's player runs must keep loading there. This runs the entire archive through
/// `project_guard` before a single byte reaches V8.
fn spawn_sb3_load(bytes: Vec<u8>, validate_blocks: bool) -> Result<JoinHandle<Result<PreparedProject, String>>, String> {
    std::thread::Builder::new()
        .name("rustwarp-sb3-load".into())
        .spawn(move || {
            let limits = rw_host_core::ProjectLimits::default();
            let parsed = Sb3Project::from_zip_bytes_limited(&bytes, limits, validate_blocks)
                .map_err(|err| err.to_string())?;
            let plan = plan_initial_asset_priority(&parsed.project_json);
            Ok(PreparedProject {
                bytes,
                parsed,
                plan,
            })
        })
        .map_err(|err| format!("Could not start the project loader: {err}"))
}

/// A `scratch-vm` command that needs library assets cached in storage first.
#[derive(Clone, Debug)]
pub struct PendingLibraryCommand {
    pub method: String,
    pub args_json: String,
    pub assets: Vec<String>,
    frames_waited: u32,
}

struct RemoteLoadJob {
    handle: JoinHandle<Result<RemoteProject, RemoteProjectError>>,
}

/// Cloud variables state that is not visible to the VM.
pub struct CloudController {
    session: Option<CloudSession>,
    connected_key: Option<(String, String)>,
    configured_host: Option<String>,
    username: String,
    enabled: bool,
    invalid_username: bool,
    /// Last state reported to the UI (`enabled`, `available`, host).
    last_state: (bool, bool, Option<String>),
}

/// Cloneable UI-thread handle sharing [`DesktopRuntimeState`] with `NativeDesktopApp`.
#[derive(Clone)]
pub struct DesktopRuntimeHandle {
    inner: Rc<RefCell<DesktopRuntimeState>>,
}

/// Pure-native desktop implementation of [`rw_bridge::Runtime`].
pub struct DesktopNativeRuntime {
    inner: Rc<RefCell<DesktopRuntimeState>>,
}

fn default_project_sb3() -> Result<Vec<u8>, NativeError> {
    use rw_i18n::{t, t_args};

    let mut project: serde_json::Value =
        serde_json::from_str(include_str!("../../../web/default-project/project.json"))
            .map_err(|err| NativeError::InvalidJson(err.to_string()))?;
    // scratch-gui lib/default-project/project-data.js:29-33,42,54,64 and
    // lib/shared-messages.js:4-18. The stored Stage name stays literal (line 28).
    let first = &[("index", "1")];
    let stage = &mut project["targets"][0];
    stage["variables"]["`jEk@4|i[#Fk?(8x)AV.-my variable"][0] =
        t("gui.defaultProject.variable", "my variable").into();
    stage["costumes"][0]["name"] =
        t_args("gui.sharedMessages.backdrop", "backdrop{index}", first).into();
    let sprite = &mut project["targets"][1];
    sprite["name"] = t_args("gui.sharedMessages.sprite", "Sprite{index}", first).into();
    sprite["costumes"][0]["name"] =
        t_args("gui.sharedMessages.costume", "costume{index}", first).into();

    let json =
        serde_json::to_vec(&project).map_err(|err| NativeError::InvalidJson(err.to_string()))?;
    Ok(rw_native_runtime::sb3::build_sb3_zip(&[
        ("project.json", &json),
        // scratch-gui lib/default-project/index.js:5-6,35-43 and project-data.js:43,66.
        (
            "cd21514d0531fdffb22204e0ec5ed84a.svg",
            include_bytes!("../../../web/default-project/cd21514d0531fdffb22204e0ec5ed84a.svg"),
        ),
        (
            "927d672925e7b99f7813735c484c6922.svg",
            include_bytes!("../../../web/default-project/dango-cat.svg"),
        ),
    ]))
}

impl DesktopRuntimeState {
    fn new(
        interactive_dialogs: bool,
        realtime_audio: bool,
        data_dir: Option<PathBuf>,
    ) -> Result<Self, NativeError> {
        let mut vm = if realtime_audio {
            NativeRuntime::new()?
        } else {
            NativeRuntime::new_headless(44_100)?
        };
        let media = DesktopMedia::install(&mut vm, interactive_dialogs);
        let mut pending_events = Vec::new();
        if interactive_dialogs && !vm.audio_engine().is_hardware_active() {
            pending_events.push(Event::Error {
                message: "Audio output is unavailable. Projects will run silently.".into(),
                operation: Some("audioOutput".into()),
            });
        }
        let mut security = SecurityPolicy::default();
        for ext in BuiltinExtensionId::ALL {
            security.register_builtin_extension(ext.as_scratch_id());
            security.register_builtin_extension(format!("builtin:{}", ext.as_scratch_id()));
        }

        let mut settings = NativeSettings::load(data_dir.as_deref());
        let username = settings
            .username()
            .filter(|name| !name.is_empty() && native_cloud::is_valid_username(name))
            .map(str::to_owned)
            .unwrap_or_else(|| {
                let generated = native_cloud::random_username();
                settings.username = Some(generated.clone());
                generated
            });
        settings.save(data_dir.as_deref());

        let interval_ms = settings.restore_interval_ms(rw_host_core::DEFAULT_INTERVAL_MS);
        let store = data_dir
            .as_deref()
            .map(|dir| RestoreStore::new(native_settings::restore_store_dir(dir)));
        let mut restore = RestoreRepository::load(store);
        restore.set_interval_ms(interval_ms);

        let cloud = CloudController {
            session: None,
            connected_key: None,
            configured_host: settings
                .cloud_host
                .as_deref()
                .map(str::trim)
                .filter(|host| !host.is_empty())
                .map(str::to_owned),
            username: username.clone(),
            enabled: settings.cloud_enabled(),
            invalid_username: false,
            last_state: (settings.cloud_enabled(), false, None),
        };
        pending_events.push(Event::UsernameChanged {
            username: username.clone(),
        });
        pending_events.push(Event::CloudVariablesChanged {
            enabled: cloud.enabled,
            available: Some(false),
            cloud_host: None,
        });
        vm_send_username(&mut vm, &username);

        Ok(Self {
            vm,
            // scratch-gui lib/project-fetcher-hoc.jsx:55-64, lib/storage.js:71-83.
            default_project: default_project_sb3()?.into(),
            media,
            security,
            restore,
            settings,
            data_dir,
            cloud,
            remote_load: None,
            project_id: None,
            project_meta: None,
            project_changed_since_restore: false,
            has_cloud_variables: false,
            monitor_layout: MonitorLayout::new(),
            monitors: StageMonitors::default(),
            monitor_editor_controls: true,
            interactive_dialogs,
            fps: DEFAULT_FPS,
            turbo: false,
            last_step_at: None,
            stage_rect: None,
            input_blocked: false,
            popup_rects: Vec::new(),
            pointer_down_on_stage: false,
            pointer_down_on_monitor: false,
            pressed_keys: HashSet::new(),
            project_title: "Project".to_owned(),
            current_file_path: None,
            pending_events,
            open_dialog_pending: false,
            save_dialog_pending: false,
            save_target_override: None,
            library_assets: crate::native_library::LibraryAssets::default(),
            stage_drag: crate::native_stage_input::StageDrag::default(),
            upload_pending: None,
            list_import_pending: None,
            library_pending: Vec::new(),
            sound_preview: None,
            sound_preview_pending: None,
            sb3_load: None,
            in_editor: true,
        })
    }

    fn frame_interval(&self) -> Duration {
        let fps = self.fps.clamp(MIN_FPS, MAX_FPS) as f64;
        Duration::from_secs_f64(1.0 / fps)
    }

    fn now_unix_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64)
    }

    /// Validate an `.sb3` archive with `rw-host-core`, reset per-project session state,
    /// and load it into the embedded V8 `scratch-vm`.
    ///
    /// Validation runs the malicious-project ceilings first: archive/JSON size limits and, in
    /// editor mode, the iterative single-owner block-graph walk. A rejected archive never reaches
    /// V8, so it cannot freeze the UI mid-deserialize either.
    pub fn load_sb3_bytes(&mut self, bytes: &[u8]) -> Result<(), String> {
        let limits = rw_host_core::ProjectLimits::default();
        let mode = if self.in_editor {
            rw_host_core::ProjectLoadMode::Editor
        } else {
            rw_host_core::ProjectLoadMode::Player
        };
        let parsed =
            Sb3Project::from_zip_bytes_limited(bytes, limits, mode.validate_blocks())
                .map_err(|err| err.to_string())?;
        let plan = plan_initial_asset_priority(&parsed.project_json);
        log::info!(
            "[rw-native-host] loading .sb3 ({} bytes, {} priority / {} deferred assets)",
            bytes.len(),
            plan.priority_assets.len(),
            plan.deferred_assets.len(),
        );

        // Check custom project extension URLs against TurboWarp's security policy.
        for untrusted_url in self
            .security
            .untrusted_project_extension_urls(&parsed.project_json)
        {
            log::warn!(
                "[rw-native-host] project declares untrusted custom extension URL: {untrusted_url}"
            );
        }

        self.media.reset(&mut self.vm);
        self.vm
            .load_project_sync(bytes)
            .map_err(|err| err.to_string())?;
        self.after_project_load()
    }

    /// Reset per-project session state after the VM accepted a project, and return success.
    ///
    /// Shared by the synchronous and background load paths so a background load cannot forget a
    /// step the synchronous one performs.
    fn after_project_load(&mut self) -> Result<(), String> {
        self.security.reset_session();
        self.monitor_layout.reset();
        self.monitors = StageMonitors::default();
        self.pointer_down_on_monitor = false;
        self.last_step_at = None;
        self.project_title = "Project".to_owned();
        self.current_file_path = None;
        self.project_id = None;
        self.project_meta = None;
        self.has_cloud_variables = false;
        self.project_changed_since_restore = false;
        self.disconnect_cloud();
        self.publish_file_metadata(true, None);
        let _ = self.vm.flush_stage_commands();
        self.restore.set_auto_save_baseline(Self::now_unix_ms());
        self.sync_cloud();
        Ok(())
    }

    /// Read and load an `.sb3` project from disk, updating window metadata and file handle state.
    pub fn load_sb3_file(&mut self, path: &Path) -> Result<(), String> {
        let bytes = std::fs::read(path)
            .map_err(|err| format!("Failed to read '{}': {err}", path.display()))?;
        self.load_sb3_bytes(&bytes)?;

        let title = path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Project")
            .to_owned();
        let file_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .map(str::to_owned);

        self.project_title = title;
        self.current_file_path = Some(path.to_path_buf());
        self.publish_file_metadata(false, file_name);
        Ok(())
    }

    /// Queue an `.sb3` load that inflates and validates on a worker thread.
    ///
    /// The UI keeps painting while the archive is inflated and checked, and the VM command itself
    /// runs on the next tick once the worker is done (`poll_sb3_load`). Without this, a large
    /// archive froze the egui loop for its whole inflation, and a malicious one froze it forever.
    pub fn begin_sb3_load(
        &mut self,
        bytes: Vec<u8>,
        metadata: Sb3LoadMetadata,
    ) -> Result<(), String> {
        if self.sb3_load.is_some() {
            return Err("A project is already loading".to_owned());
        }
        self.pending_events.push(Event::ProjectLoadStart { creating: false, remote: false });
        let validate_blocks = if self.in_editor {
            rw_host_core::ProjectLoadMode::Editor.validate_blocks()
        } else {
            rw_host_core::ProjectLoadMode::Player.validate_blocks()
        };
        match spawn_sb3_load(bytes, validate_blocks) {
            Ok(handle) => {
                self.sb3_load = Some(Sb3LoadJob { handle, metadata });
                Ok(())
            }
            Err(message) => {
                self.pending_events.push(Event::ProjectLoadEnd);
                Err(message)
            }
        }
    }

    /// Finish a background load once its worker is done; called once per UI frame.
    pub fn poll_sb3_load(&mut self) {
        let Some(job) = self.sb3_load.as_ref() else {
            return;
        };
        if !job.handle.is_finished() {
            return;
        }
        let job = self.sb3_load.take().expect("sb3_load checked above");
        let metadata = job.metadata;
        match job.handle.join() {
            Ok(Ok(prepared)) => {
                if let Err(message) = self.apply_prepared_project(prepared, &metadata) {
                    self.pending_events.push(Event::ProjectLoadEnd);
                    self.pending_events.push(Event::ProjectLoadError {
                        kind: ProjectLoadErrorKind::Invalid,
                        message,
                        more_url: None,
                    });
                }
            }
            Ok(Err(message)) => {
                log::warn!("[rw-native-host] project rejected: {message}");
                self.pending_events.push(Event::ProjectLoadEnd);
                self.pending_events.push(Event::ProjectLoadError {
                    kind: ProjectLoadErrorKind::Invalid,
                    message,
                    more_url: None,
                });
            }
            Err(_) => {
                self.pending_events.push(Event::ProjectLoadEnd);
                self.pending_events.push(Event::ProjectLoadError {
                    kind: ProjectLoadErrorKind::Invalid,
                    message: "The project loader stopped unexpectedly".into(),
                    more_url: None,
                });
            }
        }
    }

    /// Load a worker-prepared archive into V8 and restore its file/project metadata.
    fn apply_prepared_project(
        &mut self,
        prepared: PreparedProject,
        metadata: &Sb3LoadMetadata,
    ) -> Result<(), String> {
        log::info!(
            "[rw-native-host] loading .sb3 ({} bytes, {} priority / {} deferred assets)",
            prepared.bytes.len(),
            prepared.plan.priority_assets.len(),
            prepared.plan.deferred_assets.len(),
        );
        // Check custom project extension URLs against TurboWarp's security policy.
        for untrusted_url in self
            .security
            .untrusted_project_extension_urls(&prepared.parsed.project_json)
        {
            log::warn!(
                "[rw-native-host] project declares untrusted custom extension URL: {untrusted_url}"
            );
        }
        self.media.reset(&mut self.vm);
        self.vm
            .load_project_sync(&prepared.bytes)
            .map_err(|err| err.to_string())?;
        self.after_project_load()?;
        if let Some(title) = metadata.project_title.as_ref() {
            self.project_title.clone_from(title);
        }
        if let Some(path) = metadata.file_path.as_ref() {
            self.current_file_path = Some(path.clone());
        }
        if let Some(id) = metadata.project_id.as_ref() {
            self.project_id = Some(id.clone()).filter(|id| !id.is_empty());
        }
        if let Some(meta) = metadata.project_meta.as_ref() {
            self.project_meta = Some(meta.clone());
        }
        if metadata.project_id.is_some() {
            self.sync_cloud();
        }
        self.publish_file_metadata(false, metadata.file_name.clone());
        Ok(())
    }

    fn publish_file_metadata(&mut self, is_default: bool, file_name: Option<String>) {
        let meta = self.project_meta.clone().unwrap_or_default();
        self.pending_events.push(Event::ProjectMetadata {
            title: self.project_title.clone(),
            project_id: self.project_id.clone(),
            is_default: Some(is_default),
            author_username: meta.author_username,
            author_id: meta.author_id,
            author_thumbnail: meta.author_thumbnail,
            instructions: meta.instructions,
            credits: meta.credits,
        });
        self.pending_events.push(Event::FileSystemAccessChanged {
            available: true,
            handle_name: file_name,
        });
    }

    /// Load the localized TurboWarp template cached when the host was created.
    pub fn load_default_project(&mut self) -> Result<(), String> {
        let sb3 = Rc::clone(&self.default_project);
        self.load_sb3_bytes(&sb3)
    }

    /// Ask V8 `scratch-vm` to serialize the current project, pump until settled, and verify /
    /// normalize the resulting `.sb3` ZIP archive through [`Sb3Project`].
    pub fn save_sb3_bytes(&mut self) -> Result<Vec<u8>, String> {
        self.vm.send(Command::SaveProject);
        let mut raw_saved: Option<Vec<u8>> = None;
        for _ in 0..100 {
            let events = self.vm.poll();
            for ev in events {
                match ev {
                    Event::ProjectSaved { bytes } => {
                        raw_saved = Some(bytes);
                    }
                    Event::Error { message, operation }
                        if operation.as_deref() == Some("saveProject") =>
                    {
                        return Err(message);
                    }
                    other => self.pending_events.push(other),
                }
            }
            if raw_saved.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }

        let bytes = raw_saved.ok_or_else(|| "Timed out waiting for scratch-vm saveProject".to_owned())?;
        // Round-trip validate via rw-host-core's pure-Rust ZIP reader/writer so saved files are
        // deterministic and guaranteed to have valid CRC32 + project.json.
        let project = Sb3Project::from_zip_bytes(&bytes)
            .map_err(|err| format!("Saved .sb3 failed validation: {err}"))?;
        project
            .to_zip_bytes()
            .map_err(|err| format!("Failed to write .sb3 archive: {err}"))
    }

    /// Save the current project to `path` on disk and return the byte count written.
    pub fn save_sb3_to_file(&mut self, path: &Path) -> Result<usize, String> {
        let bytes = self.save_sb3_bytes()?;
        std::fs::write(path, &bytes)
            .map_err(|err| format!("Failed to write '{}': {err}", path.display()))?;
        self.current_file_path = Some(path.to_path_buf());
        let file_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .map(str::to_owned);
        self.pending_events.push(Event::FileSystemAccessChanged {
            available: true,
            handle_name: file_name,
        });
        Ok(bytes.len())
    }

    /// Open a native `rfd` file picker for `.sb3` projects and load the selected file.
    pub fn pick_and_load_file(&mut self) {
        if !self.interactive_dialogs {
            return;
        }
        let picked = rfd::FileDialog::new()
            .add_filter("Scratch 3 Project", &["sb3"])
            .add_filter("All Files", &["*"])
            .pick_file();
        let Some(path) = picked else {
            return;
        };
        if let Err(err) = self.load_sb3_file(&path) {
            log::error!("[rw-native-host] failed to load '{}': {err}", path.display());
            self.pending_events.push(Event::ProjectLoadError {
                kind: ProjectLoadErrorKind::Invalid,
                message: err,
                more_url: None,
            });
        }
    }

    /// Open a native `rfd` save dialog (or write directly to `target_override`) and persist `.sb3`.
    fn save_with_dialog(&mut self, target_override: Option<PathBuf>) {
        if !self.interactive_dialogs && target_override.is_none() {
            // Headless mode: emit ProjectSaved with validated bytes directly.
            match self.save_sb3_bytes() {
                Ok(bytes) => self.pending_events.push(Event::ProjectSaved { bytes }),
                Err(message) => self.pending_events.push(Event::Error {
                    message,
                    operation: Some("saveProject".into()),
                }),
            }
            return;
        }

        let target_path = if let Some(path) = target_override {
            Some(path)
        } else {
            let suggested = format!("{}.sb3", sanitize_filename(&self.project_title));
            rfd::FileDialog::new()
                .add_filter("Scratch 3 Project", &["sb3"])
                .set_file_name(&suggested)
                .save_file()
        };

        let Some(path) = target_path else {
            // User cancelled save dialog: close the "Saving..." alert cleanly.
            self.pending_events.push(Event::CloseAlert {
                alert_id: "saving".into(),
            });
            return;
        };

        let path = if path.extension().is_none() {
            path.with_extension("sb3")
        } else {
            path
        };
        self.pending_events.push(Event::CloseAlert {
            alert_id: "saving".into(),
        });
        match self.save_sb3_to_file(&path) {
            Ok(_) => {
                self.pending_events.push(Event::ProjectSaved { bytes: Vec::new() });
            }
            Err(message) => {
                log::error!("[rw-native-host] save failed: {message}");
                self.pending_events.push(Event::Error {
                    message,
                    operation: Some("saveProject".into()),
                });
            }
        }
    }

    /// Step the V8 `scratch-vm` once, flushing batched renderer commands into `StageRenderer`.
    pub fn step_frame(&mut self) -> Result<usize, NativeError> {
        let active_threads = self.vm.step()?;
        let _ = self.vm.flush_stage_commands();
        self.last_step_at = Some(Instant::now());
        Ok(active_threads)
    }

    /// Scratch runs monitor reporters and edge-activated hats even when the
    /// green flag is idle. Keep stepping on the VM's frame cadence.
    pub fn tick_frame(&mut self, now: Instant) -> Duration {
        self.poll_remote_load();
        self.poll_sb3_load();
        self.tick_cloud();
        self.maybe_auto_restore();
        if std::mem::take(&mut self.open_dialog_pending) {
            self.pick_and_load_file();
        }
        if std::mem::take(&mut self.save_dialog_pending) {
            let override_path = self.save_target_override.take();
            self.save_with_dialog(override_path);
        }
        self.pump_library_assets();
        self.pump_upload_queue();

        let interval = self.frame_interval();
        if let Some(prev) = self.last_step_at {
            let remaining = interval.saturating_sub(now.saturating_duration_since(prev));
            if !remaining.is_zero() {
                return remaining;
            }
        }
        if let Err(err) = self.step_frame() {
            log::error!("[rw-native-host] step error: {err}");
        }
        self.last_step_at = Some(Instant::now());
        interval
    }

    /// Immutable access to the embedded V8 `scratch-vm` for harness diagnostics.
    pub fn vm(&self) -> &NativeRuntime {
        &self.vm
    }

    /// Mutable access to the embedded V8 `scratch-vm` (used by the verification harness to
    /// inspect variables and thread counts).
    pub fn vm_mut(&mut self) -> &mut NativeRuntime {
        &mut self.vm
    }

    /// Advance `frames` VM ticks without the wall-clock frame limiter, polling events after each
    /// one so queued `Event`s (and monitor/target updates) are drained the way `tick_frame` does.
    /// Returns every event produced, in order.
    pub fn step_frames(&mut self, frames: u32) -> Result<Vec<Event>, String> {
        let mut events = Vec::new();
        for _ in 0..frames {
            self.step_frame().map_err(|err| err.to_string())?;
            events.extend(self.poll_events());
        }
        Ok(events)
    }

    /// Block until an in-flight remote project download has been applied (or failed), stepping the
    /// VM so `poll_remote_load` runs. Returns the events observed while waiting.
    ///
    /// Mirrors the editor's frame loop: the desktop shell polls the loader thread once per frame.
    pub fn wait_for_remote_load(&mut self, timeout: Duration) -> Result<Vec<Event>, String> {
        let deadline = Instant::now() + timeout;
        let mut events = Vec::new();
        while self.remote_load.is_some() {
            self.poll_remote_load();
            events.append(&mut self.pending_events);
            if self.remote_load.is_none() {
                break;
            }
            if Instant::now() >= deadline {
                return Err("Timed out waiting for the remote project download".to_owned());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        // Surface the load result: `poll_remote_load` pushes ProjectLoadEnd / ProjectLoadError.
        if let Some(Event::ProjectLoadError { message, .. }) = events
            .iter()
            .rev()
            .find(|event| matches!(event, Event::ProjectLoadError { .. }))
        {
            return Err(message.clone());
        }
        Ok(events)
    }

    /// Render the current stage frame to an RGBA8 pixel buffer `(width, height, pixels)`.
    pub fn render_stage_rgba(&mut self) -> (u32, u32, Vec<u8>) {
        let [w, h] = self.vm.stage_renderer().native_size();
        let rgba = self.vm.render_stage_rgba();
        (w, h, rgba)
    }

    /// Forward a keyboard event (`keyDown` / `keyUp`) into V8 `scratch-vm`.
    pub fn post_key(&mut self, key: &str, is_down: bool) {
        let method = if is_down { "keyDown" } else { "keyUp" };
        self.vm.send_raw(method, json!([key]));
    }

    /// Forward pointer coordinates & button state to V8 `scratch-vm`'s `mouse` IO device.
    ///
    /// Coordinates `(x, y)` are in stage canvas CSS pixels with top-left `(0, 0)` and
    /// dimensions `(canvas_w, canvas_h)`, matching `scratch-vm/src/io/mouse.js`.
    pub fn post_pointer(
        &mut self,
        x: f64,
        y: f64,
        is_down: Option<bool>,
        canvas_w: f64,
        canvas_h: f64,
    ) {
        self.post_pointer_with(x, y, is_down, canvas_w, canvas_h, false);
    }

    /// `scratch-vm/src/io/mouse.js:95`: `wasDragged` suppresses click hats at the end of a drag.
    fn post_pointer_with(
        &mut self,
        x: f64,
        y: f64,
        is_down: Option<bool>,
        canvas_w: f64,
        canvas_h: f64,
        was_dragged: bool,
    ) {
        let mut payload = serde_json::Map::new();
        payload.insert("x".into(), json!(x));
        payload.insert("y".into(), json!(y));
        payload.insert("canvasWidth".into(), json!(canvas_w.max(1.0)));
        payload.insert("canvasHeight".into(), json!(canvas_h.max(1.0)));
        if let Some(down) = is_down {
            payload.insert("isDown".into(), json!(down));
        }
        if was_dragged {
            payload.insert("wasDragged".into(), json!(true));
        }
        self.vm
            .send_raw("postIOData", json!(["mouse", Value::Object(payload)]));
    }

    // -----------------------------------------------------------------------
    // Sprite dragging (containers/stage.jsx)
    // -----------------------------------------------------------------------

    /// Advance the press/drag state machine. Returns whether a sprite drag is active, so the
    /// caller does not start a second press.
    #[allow(clippy::too_many_arguments)]
    fn update_stage_drag(
        &mut self,
        local_x: f32,
        local_y: f32,
        stage: [f32; 2],
        dt: f64,
        primary_down: bool,
        primary_pressed: bool,
        inside: bool,
        ctx: &egui::Context,
    ) -> bool {
        if self.input_blocked || egui::Popup::is_any_open(ctx) {
            self.cancel_stage_drag();
            return false;
        }
        if primary_pressed || !primary_down {
            return self.stage_drag.is_dragging();
        }
        let Some(press) = self.stage_drag.press().cloned() else {
            return self.stage_drag.is_dragging();
        };
        if self.stage_drag.is_dragging() {
            let native = self.native_stage_size();
            let scratch = crate::native_stage_input::scratch_coords(
                [local_x, local_y],
                stage,
                native,
            );
            if let Some([x, y]) = self.stage_drag.update_drag(scratch) {
                // The native stage has no separate drag-preview canvas, so the sprite follows
                // the pointer live (the `useEditorDragStyle: false` path of stage.jsx).
                self.vm.send_raw(
                    "postSpriteInfo",
                    json!([crate::native_stage_input::post_sprite_info(x, y, true)]),
                );
            }
            return true;
        }
        // Start on the 3px threshold or the 400ms hold.
        let crossed = self.stage_drag.update_pointer([local_x, local_y], dt);
        if !(crossed || press.timed_out()) {
            return false;
        }
        let Some(picked) = self.pick_stage_target(press.origin) else {
            self.stage_drag.cancel_press();
            return false;
        };
        let draggable = self
            .vm
            .eval_json(&format!(
                "vm.runtime.getTargetById({})?.draggable ?? false",
                serde_json::to_string(&picked.target).unwrap_or_default()
            ))
            .ok()
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        let editor_drag_style = self.monitor_editor_controls;
        if !crate::native_stage_input::StageDrag::should_start(
            Some(&picked),
            draggable,
            editor_drag_style,
        ) {
            self.stage_drag.cancel_press();
            return false;
        }
        let native = self.native_stage_size();
        let scratch = crate::native_stage_input::scratch_coords(press.origin, stage, native);
        let sprite = self
            .vm
            .eval_json(&format!(
                "(() => {{ const t = vm.runtime.getTargetById({}); return t ? [t.x, t.y] : null; }})()",
                serde_json::to_string(&picked.target).unwrap_or_default()
            ))
            .ok()
            .and_then(|value| {
                let values = value.as_array()?;
                Some([values.first()?.as_f64()?, values.get(1)?.as_f64()?])
            })
            .unwrap_or([0.0, 0.0]);
        // Dragging brings the target to the front (`containers/stage.jsx:390`)
        // and stops blocks from moving it while the pointer owns its position.
        self.vm
            .send_raw("goToFront", json!([picked.target.as_str()]));
        self.vm
            .send_raw("startDrag", json!([picked.target.as_str()]));
        let _ = inside;
        let _ = editor_drag_style;
        self.stage_drag.start(picked, sprite, scratch, false);
        true
    }

    /// Finish the drag, returning whether it moved the sprite (for `wasDragged`).
    fn finish_stage_drag(&mut self, released: bool, inside: bool) -> bool {
        let was_dragging = self.stage_drag.is_dragging();
        self.stage_drag.cancel_press();
        let Some(drag) = self.stage_drag.finish() else {
            return false;
        };
        let still_exists = self
            .vm
            .eval_json(&format!(
                "Boolean(vm.runtime.getTargetById({}))",
                serde_json::to_string(&drag.target).unwrap_or_default()
            ))
            .ok()
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        if still_exists {
            if drag.preview {
                // Editor drag style: put the sprite back at the final pointer position.
                self.vm
                    .send_raw("postSpriteInfo", json!([{"visible": true}]));
            }
            self.vm
                .send_raw("stopDrag", json!([drag.target.as_str()]));
        } else {
            // The VM keeps `_dragTarget` when a sprite is deleted mid-drag (`web/stage.js`).
            self.vm.send_raw("clearDragTarget", json!([]));
        }
        let _ = (released, inside);
        let _ = was_dragging;
        true
    }

    fn cancel_stage_drag(&mut self) {
        if self.stage_drag.is_dragging() {
            self.finish_stage_drag(false, false);
        } else {
            self.stage_drag.cancel_press();
        }
    }

    fn native_stage_size(&self) -> [f64; 2] {
        let [w, h] = self.vm.stage_renderer().native_size();
        [f64::from(w), f64::from(h)]
    }

    fn pick_stage_target(&mut self, position: [f32; 2]) -> Option<crate::native_stage_input::PickedTarget> {
        let target = self.vm.pick_target(f64::from(position[0]), f64::from(position[1])).ok()??;
        Some(crate::native_stage_input::PickedTarget {
            target,
            drawable_id: -1,
        })
    }

    /// Evaluate a TurboWarp security capability against the host [`SecurityPolicy`].
    pub fn evaluate_security_capability(
        &mut self,
        capability: &SecurityCapability,
    ) -> SecurityDecision {
        self.security.evaluate(capability)
    }

    fn emit_restore_points_updated(&mut self) {
        self.pending_events.push(Event::RestorePointsUpdated {
            points: self.restore.to_core_restore_points(),
            interval_minutes: self.restore.interval_minutes(),
            total_size: self.restore.total_bytes(),
        });
    }

    fn create_restore_point(&mut self, kind: RestorePointKind) {
        if kind == RestorePointKind::Manual {
            self.pending_events.push(Event::RestorePointStatus {
                status: "creating".into(),
            });
        }
        let thumbnail = self.capture_stage_png();
        let result = self.save_sb3_bytes().and_then(|bytes| {
            let parsed = Sb3Project::from_zip_bytes(&bytes).map_err(|err| err.to_string())?;
            let assets: BTreeMap<String, usize> = parsed
                .assets
                .iter()
                .map(|(k, v)| (k.clone(), v.len()))
                .collect();
            let project_size =
                serde_json::to_vec(&parsed.project_json).map_or(bytes.len(), |v| v.len());
            let [w, h] = self.vm.stage_renderer().native_size();
            let thumbnail_size = thumbnail.as_ref().map_or(0, Vec::len);
            let (_, evicted) = self.restore.add(
                RestorePointInput {
                    title: self.project_title.clone(),
                    kind,
                    project_size,
                    thumbnail_size,
                    thumbnail_width: w,
                    thumbnail_height: h,
                    assets,
                },
                bytes,
                thumbnail,
                Self::now_unix_ms(),
            );
            if !evicted.is_empty() {
                log::info!(
                    "[native-restore] removed {} restore point(s) by TurboWarp retention",
                    evicted.len()
                );
            }
            Ok(())
        });
        match result {
            Ok(()) => {
                self.project_changed_since_restore = false;
                if kind == RestorePointKind::Manual {
                    self.pending_events.push(Event::RestorePointStatus {
                        status: "success".into(),
                    });
                }
                self.emit_restore_points_updated();
            }
            Err(message) => {
                if kind == RestorePointKind::Manual {
                    self.pending_events.push(Event::RestorePointStatus {
                        status: "error".into(),
                    });
                }
                self.pending_events
                    .push(Event::RestorePointsError { message });
            }
        }
    }

    fn capture_stage_png(&mut self) -> Option<Vec<u8>> {
        let (width, height, rgba) = self.render_stage_rgba();
        if width == 0 || height == 0 || rgba.len() != width as usize * height as usize * 4 {
            return None;
        }
        let image = image::RgbaImage::from_raw(width, height, rgba)?;
        let mut png = Vec::new();
        image::ImageEncoder::write_image(
            image::codecs::png::PngEncoder::new(&mut png),
            image.as_raw(),
            image.width(),
            image.height(),
            image::ColorType::Rgba8.into(),
        )
        .ok()?;
        Some(png)
    }

    fn maybe_auto_restore(&mut self) {
        let now = Self::now_unix_ms();
        if !self.restore.should_auto_save(now) {
            return;
        }
        if self.project_changed_since_restore {
            self.create_restore_point(RestorePointKind::Automatic);
        } else {
            // The interval elapsed without edits; move the window forward like
            // `scheduleRestore`'s recurring `setTimeout` (web/editor-actions.js:196-207).
            self.restore.set_auto_save_baseline(now);
        }
    }

    fn begin_remote_load(&mut self, input: &str) {
        if self.remote_load.is_some() {
            log::warn!("[native-projects] a remote project is already loading");
            return;
        }
        let input = input.trim().to_owned();
        self.pending_events.push(Event::ProjectLoadStart { creating: false, remote: false });
        let spawn = std::thread::Builder::new()
            .name("rustwarp-project-fetch".into())
            .spawn(move || {
                native_projects::fetch_remote_project(&input, &RemoteProjectEndpoints::default())
            });
        match spawn {
            Ok(handle) => self.remote_load = Some(RemoteLoadJob { handle }),
            Err(err) => {
                self.pending_events.push(Event::ProjectLoadEnd);
                self.pending_events.push(Event::ProjectLoadError {
                    kind: ProjectLoadErrorKind::Invalid,
                    message: format!("Could not start the project loader: {err}"),
                    more_url: None,
                });
            }
        }
    }

    fn poll_remote_load(&mut self) {
        let Some(job) = self.remote_load.as_ref() else {
            return;
        };
        if !job.handle.is_finished() {
            return;
        }
        let job = self.remote_load.take().unwrap();
        match job.handle.join() {
            Ok(Ok(project)) => self.apply_remote_project(project),
            Ok(Err(err)) => {
                self.pending_events.push(Event::ProjectLoadEnd);
                self.pending_events.push(Event::ProjectLoadError {
                    kind: err.kind,
                    message: err.message,
                    more_url: err.more_url,
                });
            }
            Err(_) => {
                self.pending_events.push(Event::ProjectLoadEnd);
                self.pending_events.push(Event::ProjectLoadError {
                    kind: ProjectLoadErrorKind::Invalid,
                    message: "The remote project loader stopped unexpectedly".into(),
                    more_url: None,
                });
            }
        }
    }

    fn apply_remote_project(&mut self, project: RemoteProject) {
        if let Err(message) = self.load_sb3_bytes(&project.bytes) {
            self.pending_events.push(Event::ProjectLoadEnd);
            self.pending_events.push(Event::ProjectLoadError {
                kind: ProjectLoadErrorKind::Invalid,
                message,
                more_url: None,
            });
            return;
        }
        let metadata = project.metadata;
        self.project_title = metadata
            .title
            .clone()
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| format!("Project {}", metadata.project_id));
        self.project_id = Some(metadata.project_id.clone()).filter(|id| !id.is_empty());
        self.project_meta = Some(metadata);
        self.current_file_path = None;
        self.publish_file_metadata(false, None);
        self.sync_cloud();
    }
    fn set_username(&mut self, username: &str, persist: bool) {
        if !native_cloud::is_valid_username(username) {
            self.pending_events.push(Event::Error {
                message: "Invalid username".into(),
                operation: Some("cloud".into()),
            });
            return;
        }
        self.cloud.username = username.to_owned();
        self.cloud.invalid_username = false;
        vm_send_username(&mut self.vm, username);
        if persist {
            self.settings.username = Some(username.to_owned());
            self.settings.save(self.data_dir.as_deref());
        }
        self.pending_events.push(Event::UsernameChanged {
            username: username.to_owned(),
        });
        self.disconnect_cloud();
        self.sync_cloud();
    }

    fn set_cloud_enabled(&mut self, enabled: bool, persist: bool) {
        self.cloud.enabled = enabled;
        if persist {
            self.settings.cloud_enabled = Some(enabled);
            self.settings.save(self.data_dir.as_deref());
        }
        self.sync_cloud();
    }

    fn cloud_host(&self) -> Option<String> {
        let project_id = self.project_id.as_deref()?;
        if project_id.is_empty() {
            return None;
        }
        Some(
            self.cloud
                .configured_host
                .clone()
                .unwrap_or_else(|| native_cloud::DEFAULT_CLOUD_HOST.to_owned()),
        )
    }

    fn cloud_state(&self) -> (bool, bool, Option<String>) {
        (self.cloud.enabled, self.cloud_host().is_some(), self.cloud_host())
    }

    fn disconnect_cloud(&mut self) {
        if self.cloud.session.take().is_some() {
            self.vm.send_raw("setCloudProvider", json!([false]));
        }
        self.cloud.connected_key = None;
    }

    fn sync_cloud(&mut self) {
        let before = self.cloud.last_state.clone();
        let host = self.cloud_host();
        let project_id = self.project_id.clone();
        let should_connect = self.cloud.enabled
            && !self.cloud.invalid_username
            && self.has_cloud_variables
            && host.is_some()
            && project_id.is_some();
        if should_connect {
            let host = host.unwrap();
            let project_id = project_id.unwrap();
            let key = (host.clone(), project_id.clone());
            if self.cloud.connected_key.as_ref() != Some(&key) || self.cloud.session.is_none() {
                self.disconnect_cloud();
                let session =
                    CloudSession::start(&host, &self.cloud.username, &project_id);
                self.vm.send_raw("setCloudProvider", json!([true]));
                self.cloud.session = Some(session);
                self.cloud.connected_key = Some(key);
                log::info!("[native-cloud] connecting to {host} for project {project_id}");
            }
        } else if self.cloud.session.is_some() {
            self.disconnect_cloud();
        }
        let after = self.cloud_state();
        if before != after {
            self.cloud.last_state = after.clone();
            self.pending_events.push(Event::CloudVariablesChanged {
                enabled: after.0,
                available: Some(after.1),
                cloud_host: after.2,
            });
        }
    }

    fn tick_cloud(&mut self) {
        let events = self
            .cloud
            .session
            .as_ref()
            .map(CloudSession::poll)
            .unwrap_or_default();
        for event in events {
            match event {
                CloudEvent::Connected => {
                    log::info!("[native-cloud] connected to cloud data server");
                }
                CloudEvent::VarUpdate { name, value } => {
                    self.vm.send_raw(
                        "postIOData",
                        json!(["cloud", {"varUpdate": {"name": name, "value": value}}]),
                    );
                }
                CloudEvent::InvalidUsername => {
                    log::warn!("[native-cloud] server rejected the username");
                    self.disconnect_cloud();
                    self.cloud.invalid_username = true;
                    self.pending_events
                        .push(Event::OpenUsernameModal { must_change: true });
                }
                CloudEvent::Stopped { code } => {
                    log::warn!("[native-cloud] server closed the connection with code {code}");
                    self.disconnect_cloud();
                }
            }
        }
    }

    fn handle_cloud_send(
        &mut self,
        method: String,
        name: Option<String>,
        value: Option<Value>,
        new_name: Option<String>,
    ) {
        let Some(project_id) = self.project_id.as_deref() else {
            return;
        };
        let Some(session) = self.cloud.session.as_ref() else {
            return;
        };
        // TurboWarp only queues create/rename/delete while the socket is closed; `set`
        // messages are dropped (cloud-provider.js:172-178).
        if method == "set" && !session.is_connected() {
            return;
        }
        let message = native_cloud::cloud_message(
            &method,
            &native_cloud::anonymize_username(&self.cloud.username),
            project_id,
            name.as_deref(),
            value,
            new_name.as_deref(),
        );
        session.send(message);
    }

    fn export_restore_point(&mut self, id: u64) {
        let title = self
            .restore
            .get(id)
            .map(|entry| entry.title.clone())
            .unwrap_or_else(|| "Project".to_owned());
        let Some(bytes) = self.restore.archive(id) else {
            self.pending_events.push(Event::RestorePointsError {
                message: format!("Restore point {id} is unavailable"),
            });
            self.pending_events.push(Event::RestorePointExported { id });
            return;
        };
        if self.interactive_dialogs {
            let suggested = format!("{}.sb3", sanitize_filename(&title));
            if let Some(path) = rfd::FileDialog::new()
                .add_filter("Scratch 3 Project", &["sb3"])
                .set_file_name(&suggested)
                .save_file()
            {
                let path = if path.extension().is_none() {
                    path.with_extension("sb3")
                } else {
                    path
                };
                if let Err(err) = std::fs::write(&path, &bytes) {
                    self.pending_events.push(Event::RestorePointsError {
                        message: format!(
                            "Error exporting restore point: could not write '{}': {err}",
                            path.display()
                        ),
                    });
                }
            }
        }
        self.pending_events.push(Event::RestorePointExported { id });
    }

    fn handle_raw_command(&mut self, method: &str, args_json: &str) {
        if V8_RAW_METHODS.contains(&method) {
            self.vm.send(Command::Raw {
                method: method.to_owned(),
                args_json: args_json.to_owned(),
            });
            return;
        }

        let args: Value = serde_json::from_str(args_json).unwrap_or(Value::Null);
        let media_args = if args.is_array() { &args[0] } else { &args };
        if self.media.command(&mut self.vm, &mut self.pending_events, method, media_args) {
            return;
        }
        match method {
            "step" => {
                if let Err(err) = self.step_frame() {
                    log::error!("[rw-native-host] raw step error: {err}");
                }
            }
            "stagePointerDown" | "stagePointerMove" | "stagePointerUp" => {
                let x = args.get(0).and_then(Value::as_f64).unwrap_or(0.0);
                let y = args.get(1).and_then(Value::as_f64).unwrap_or(0.0);
                let [w, h] = self.vm.stage_renderer().native_size();
                let canvas_w = args.get(2).and_then(Value::as_f64).unwrap_or(w as f64);
                let canvas_h = args.get(3).and_then(Value::as_f64).unwrap_or(h as f64);
                let is_down = match method {
                    "stagePointerDown" => Some(true),
                    "stagePointerUp" => Some(false),
                    _ => None,
                };
                self.post_pointer(x, y, is_down, canvas_w, canvas_h);
            }
            "loadProjectFile" => self.open_dialog_pending = true,
            "tw.newProject" | "loadDefaultProject" => {
                if let Err(message) = self.load_default_project() {
                    self.pending_events.push(Event::ProjectLoadError {
                        kind: ProjectLoadErrorKind::Invalid,
                        message,
                        more_url: None,
                    });
                }
            }
            "tw.smartSave" | "tw.saveToHandle" => {
                self.save_target_override = self.current_file_path.clone();
                self.save_dialog_pending = true;
            }
            "tw.saveAsNew" => {
                self.save_target_override = None;
                self.save_dialog_pending = true;
            }
            "tw.setProjectTitle" => {
                if let Some(title) = args.get(0).and_then(Value::as_str) {
                    self.project_title = title.to_owned();
                }
            }
            "tw.setLocale" => {
                if let Some(locale) = args.get(0).and_then(Value::as_str) {
                    self.vm.send_raw("setLocale", json!([locale, args.get(1)]));
                }
            }
            "setEditorDragStyle" => {
                if let Some(enabled) = args.get(0).and_then(Value::as_bool) {
                    self.monitor_editor_controls = enabled;
                }
            }
            "setFramerate" => {
                if let Some(fps) = args.get(0).and_then(Value::as_u64) {
                    self.send_command(Command::SetFramerate { fps: fps as u32 });
                }
            }
            // Asset uploads (web/asset-actions.js `picker`). The native dialog opens on the next
            // tick so the click frame can finish first, like rfd's blocking pickers upstream.
            "uploadSprite" | "uploadHdSprite" => {
                let hd = method == "uploadHdSprite";
                self.queue_upload(UploadRequest {
                    kind: UploadKind::Sprite,
                    hd_fitting: hd.then(|| {
                        args.get(0)
                            .and_then(Value::as_str)
                            .unwrap_or("fit")
                            .to_owned()
                    }),
                    target: None,
                });
            }
            "uploadCostume" | "uploadHdCostume" => {
                let hd = method == "uploadHdCostume";
                self.queue_upload(UploadRequest {
                    kind: UploadKind::Costume,
                    hd_fitting: hd.then(|| {
                        args.get(0)
                            .and_then(Value::as_str)
                            .unwrap_or("fit")
                            .to_owned()
                    }),
                    target: None,
                });
            }
            "uploadBackdrop" | "uploadHdBackdrop" => {
                let hd = method == "uploadHdBackdrop";
                let stage = self
                    .vm
                    .eval_json("vm.runtime.getTargetForStage()?.id ?? null")
                    .ok()
                    .and_then(|value| value.as_str().map(str::to_owned));
                self.queue_upload(UploadRequest {
                    kind: UploadKind::Backdrop,
                    hd_fitting: hd.then(|| {
                        args.get(0)
                            .and_then(Value::as_str)
                            .unwrap_or("fit")
                            .to_owned()
                    }),
                    target: stage,
                });
            }
            "uploadSound" => self.queue_upload(UploadRequest {
                kind: UploadKind::Sound,
                hd_fitting: None,
                target: None,
            }),
            // Library selections: the modal only knows the descriptor, so the asset bytes come
            // from the CDN (with the disk cache) before `addCostumeFromLibrary`/`addSprite` run.
            "addCostumeFromLibrary" | "addBackdrop" | "addSound" => {
                let md5ext = args
                    .get(0)
                    .and_then(|value| value.as_str().or_else(|| value.get("md5").and_then(Value::as_str)))
                    .map(str::to_owned);
                match md5ext {
                    Some(md5ext) => {
                        self.library_assets.request(&md5ext);
                        self.library_pending.push(PendingLibraryCommand {
                            method: method.to_owned(),
                            args_json: args_json.to_owned(),
                            assets: vec![md5ext],
                            frames_waited: 0,
                        });
                    }
                    None => {
                        log::warn!("[rw-native-host] {method} without an asset id: {args_json}");
                    }
                }
            }
            "addSprite" => {
                let Some(sprite_json) = args.get(0).and_then(Value::as_str) else {
                    log::warn!("[rw-native-host] addSprite without a sprite object");
                    return;
                };
                let Ok(sprite) = serde_json::from_str::<Value>(sprite_json) else {
                    log::warn!("[rw-native-host] addSprite received invalid JSON");
                    return;
                };
                let assets = sprite_asset_ids(&sprite);
                if assets.is_empty() {
                    self.vm.send(Command::Raw {
                        method: method.to_owned(),
                        args_json: args_json.to_owned(),
                    });
                    return;
                }
                self.library_assets.request_many(assets.iter().cloned());
                self.library_pending.push(PendingLibraryCommand {
                    method: method.to_owned(),
                    args_json: args_json.to_owned(),
                    assets,
                    frames_waited: 0,
                });
            }
            "listImport" => {
                if let Some(id) = args.get(0).and_then(Value::as_str) {
                    self.begin_list_import(id);
                }
            }
            "listExport" => {
                let name = args
                    .get(1)
                    .and_then(Value::as_str)
                    .unwrap_or("list")
                    .to_owned();
                if let Some(values) = args.get(2) {
                    self.export_list(&name, values);
                }
            }
            // OS drag-and-drop (`web/asset-actions.js` dropFiles). Files arrive base64-encoded
            // because `rw-gui`/`rw-app/drop_zones.rs` names the zone before the runtime sees them.
            "dropFiles" => {
                let zone = args.get(0).and_then(Value::as_str).unwrap_or("");
                let hd = args.get(2).and_then(Value::as_bool).unwrap_or(false);
                let fitting = args.get(3).and_then(Value::as_str).unwrap_or("fit");
                let kind = match zone {
                    "sprite" => Some(UploadKind::Sprite),
                    "stage" => Some(UploadKind::Backdrop),
                    "sound" => Some(UploadKind::Sound),
                    "costume" => Some(UploadKind::Costume),
                    _ => None,
                };
                if let (Some(kind), Some(files)) =
                    (kind, args.get(1).and_then(Value::as_array))
                {
                    let fitting = hd.then_some(fitting);
                    let target = if kind == UploadKind::Backdrop {
                        self.vm
                            .eval_json("vm.runtime.getTargetForStage()?.id ?? null")
                            .ok()
                            .and_then(|value| value.as_str().map(str::to_owned))
                    } else {
                        self.resolve_target(None)
                    };
                    for file in files {
                        let Some(name) = file.get("name").and_then(Value::as_str) else {
                            continue;
                        };
                        let Some(bytes) = file
                            .get("bytes")
                            .and_then(Value::as_str)
                            .and_then(|b64| {
                                use base64::Engine;
                                base64::engine::general_purpose::STANDARD.decode(b64).ok()
                            })
                        else {
                            continue;
                        };
                        let (stem, format) = crate::native_assets::split_filename(name);
                        if let Err(message) = self.import_bytes(
                            kind,
                            &stem,
                            &format,
                            &bytes,
                            fitting,
                            target.as_deref(),
                        ) {
                            log::warn!("[rw-native-host] drop '{name}' failed: {message}");
                            self.pending_events.push(Event::Error {
                                message,
                                operation: Some("Drop".into()),
                            });
                        }
                    }
                }
            }
            "restorePoints.list" => self.emit_restore_points_updated(),
            "restorePoints.create" => self.create_restore_point(RestorePointKind::Manual),
            "restorePoints.delete" => {
                if let Some(id) = args.get(0).and_then(Value::as_u64) {
                    self.restore.delete(id);
                    self.emit_restore_points_updated();
                }
            }
            "restorePoints.deleteAll" => {
                self.restore.delete_all();
                self.emit_restore_points_updated();
            }
            "restorePoints.setInterval" => {
                if let Some(minutes) = args.get(0).and_then(Value::as_u64) {
                    let interval_ms = minutes.saturating_mul(60_000);
                    self.restore.set_interval_ms(interval_ms);
                    self.restore.set_auto_save_baseline(Self::now_unix_ms());
                    self.settings.set_restore_interval_ms(interval_ms);
                    self.settings.save(self.data_dir.as_deref());
                    self.emit_restore_points_updated();
                }
            }
            "restorePoints.getThumbnail" => {
                if let Some(id) = args.get(0).and_then(Value::as_u64) {
                    let png = self.restore.thumbnail(id);
                    self.pending_events
                        .push(Event::RestorePointThumbnail { id, png });
                }
            }
            "restorePoints.export" => {
                if let Some(id) = args.get(0).and_then(Value::as_u64) {
                    self.export_restore_point(id);
                }
            }
            "restorePoints.load" => {
                if let Some(id) = args.get(0).and_then(Value::as_u64) {
                    let title = self
                        .restore
                        .get(id)
                        .map(|entry| entry.title.clone())
                        .unwrap_or_else(|| "Project".to_owned());
                    match self.restore.archive(id) {
                        Some(bytes) => match self.load_sb3_bytes(&bytes) {
                            Ok(()) => {
                                self.project_title = title;
                                self.publish_file_metadata(false, None);
                            }
                            Err(message) => {
                                self.pending_events.push(Event::Error {
                                    message,
                                    operation: Some("restorePoints.load".into()),
                                });
                            }
                        },
                        None => {
                            self.pending_events.push(Event::RestorePointsError {
                                message: format!("Restore point {id} is unavailable"),
                            });
                        }
                    }
                }
            }
            "tw.setUsername" | "tw.changeUsername" => {
                if let Some(username) = args.get(0).and_then(Value::as_str) {
                    self.set_username(username, true);
                }
            }
            "tw.resetUsername" => {
                let username = native_cloud::random_username();
                self.set_username(&username, true);
            }
            "tw.toggleCloudVariables" => {
                let enabled = !self.cloud.enabled;
                self.set_cloud_enabled(enabled, true);
            }
            "tw.loadProjectURL" | "loadProjectURL" => {
                if let Some(input) = args.get(0).and_then(Value::as_str) {
                    self.begin_remote_load(input);
                }
            }
            "tw.loadProjectId" | "loadProjectId" => {
                if let Some(id) = args.get(0).and_then(Value::as_str) {
                    let token = args.get(1).and_then(Value::as_str);
                    let input = match token {
                        Some(token) => format!("#{id}?token={token}"),
                        None => format!("#{id}"),
                    };
                    self.begin_remote_load(&input);
                }
            }
            "extensionManager.loadExtensionURL" | "loadExtensionURL" => {
                let id = args.get(0).and_then(Value::as_str).unwrap_or_default();
                let id = id.strip_prefix("builtin:").unwrap_or(id);
                if BuiltinExtensionId::from_scratch_id(id).is_some() {
                    self.vm.send_raw("loadBuiltinExtension", json!([id]));
                } else {
                    self.pending_events.push(Event::ExtensionLoadError {
                        message: format!("Custom extensions are unavailable on desktop: {id}"),
                    });
                }
            }
            // Editor mode decides whether the block workspace is ever materialized. The player /
            // fullscreen / embed skip it entirely, matching TurboWarp's player: #700594743 plays
            // there in ~2 s, and building its 1,413-record DAG as a workspace is what froze the
            // editor.
            "tw.setInEditor" => {
                let next = args
                    .as_array()
                    .and_then(|list| list.first())
                    .or_else(|| args.as_bool().map(|_| &args))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                self.in_editor = next;
                // The V8 raw handler is `setInEditor`; `tw.` is only the UI-facing method name
                // (`web/host.js` `tw.setInEditor`). Forwarding `tw.setInEditor` here would hit an
                // unknown-handler error inside the isolate.
                self.vm.send_raw("setInEditor", json!([next]));
            }
            // Benign web-shell UI sync methods that have no side effects in pure native mode.
            "tw.syncRoute"
            | "setPaintEyedropper"
            | "tw.setWindowFullscreen"
            | "tw.fetchFeaturedProjects" => {
                log::debug!("[rw-native-host] ignoring web-only raw command: {method}");
            }
            // Library sound hover/play preview (`components/library/library.jsx` play button).
            "playSoundPreview" => {
                if let Some(md5ext) = args.get(0).and_then(Value::as_str) {
                    self.start_sound_preview(md5ext);
                }
            }
            "stopSoundPreview" => self.stop_sound_preview(),
            other => {
                log::debug!("[rw-native-host] unhandled native raw command: {other} ({args_json})");
            }
        }
    }

    fn send_command(&mut self, cmd: Command) {
        match cmd {
            Command::GreenFlag | Command::StopAll => {
                self.vm.send(cmd);
                // Run the next tick promptly, including the stop notification.
                self.last_step_at = None;
            }
            Command::SetTurboMode { enabled } => {
                self.turbo = enabled;
                self.vm.send(Command::SetTurboMode { enabled });
            }
            Command::SetFramerate { fps } => {
                let effective = if fps == 0 {
                    DEFAULT_FPS
                } else {
                    fps.clamp(MIN_FPS, MAX_FPS)
                };
                self.fps = effective;
                self.vm.send(Command::SetFramerate { fps: effective });
            }
            Command::SetStageSize { width, height } => {
                self.monitor_layout
                    .set_stage_size(width as f64, height as f64);
                self.vm.send(Command::SetStageSize { width, height });
            }
            Command::LoadProject { bytes } => {
                // Inflate and validate on a worker thread so egui keeps painting; the VM command
                // runs from `poll_sb3_load` once the archive has passed every ceiling.
                if let Err(message) = self.begin_sb3_load(bytes, Sb3LoadMetadata::default()) {
                    log::error!("[rw-native-host] LoadProject failed: {message}");
                    self.pending_events.push(Event::ProjectLoadEnd);
                    self.pending_events.push(Event::ProjectLoadError {
                        kind: ProjectLoadErrorKind::Invalid,
                        message,
                        more_url: None,
                    });
                }
            }
            Command::LoadProjectUrl { url } => self.begin_remote_load(&url),
            Command::LoadProjectId { id } => self.begin_remote_load(&format!("#{id}")),
            Command::SaveProject => {
                if self.interactive_dialogs {
                    self.save_target_override = None;
                    self.save_dialog_pending = true;
                } else {
                    self.save_with_dialog(None);
                }
            }
            Command::Raw { method, args_json } => {
                self.handle_raw_command(&method, &args_json);
            }
            other => {
                self.vm.send(other);
            }
        }
    }

    fn poll_events(&mut self) -> Vec<Event> {
        let mut out = std::mem::take(&mut self.pending_events);
        let mut cloud_state_changed = false;
        for event in self.vm.poll() {
            match event {
                Event::CloudSend {
                    method,
                    name,
                    value,
                    new_name,
                } => self.handle_cloud_send(method, name, value, new_name),
                Event::HasCloudVariablesChanged {
                    has_cloud_variables,
                } => {
                    self.has_cloud_variables = has_cloud_variables;
                    cloud_state_changed = true;
                    out.push(Event::HasCloudVariablesChanged {
                        has_cloud_variables,
                    });
                }
                Event::ProjectChanged => {
                    self.project_changed_since_restore = true;
                    out.push(Event::ProjectChanged);
                }
                Event::ProjectLoaded => {
                    // `virtual-machine.js:913` emits PROJECT_CHANGED while loading; re-loading a
                    // project is not a user edit, matching `projectLoaded()` in
                    // `web/editor-actions.js:246-251`.
                    self.project_changed_since_restore = false;
                    out.push(Event::ProjectLoaded);
                }
                Event::FramerateChanged { fps } if fps > 0.0 => {
                    self.fps = (fps.round() as u32).clamp(MIN_FPS, MAX_FPS);
                    out.push(Event::FramerateChanged { fps });
                }
                Event::StageSizeChanged { width, height } => {
                    self.monitor_layout
                        .set_stage_size(width as f64, height as f64);
                    out.push(Event::StageSizeChanged { width, height });
                }
                Event::MonitorsUpdate { monitors_json } => {
                    self.monitors.update(&monitors_json);
                    out.push(Event::MonitorsUpdate { monitors_json });
                }
                Event::TurboModeChanged { enabled } => {
                    self.turbo = enabled;
                    out.push(Event::TurboModeChanged { enabled });
                }
                other => out.push(other),
            }
        }
        self.media.poll(&self.vm, &mut out);
        if cloud_state_changed {
            self.sync_cloud();
            out.append(&mut self.pending_events);
        }
        out
    }

    fn set_stage_rect(&mut self, rect: Option<[f32; 4]>) {
        self.stage_rect = rect;
        if rect.is_none() {
            self.monitors.clear_hit_rects();
        }
        self.vm.set_stage_rect(rect);
    }

    fn set_stage_input_blocked(
        &mut self,
        modal_open: bool,
        popup_open: bool,
        popup_rects: &[[f32; 4]],
    ) {
        self.input_blocked = modal_open || (popup_open && popup_rects.is_empty());
        self.popup_rects.clear();
        self.popup_rects.extend_from_slice(popup_rects);
    }

    fn is_point_blocked_by_popup(&self, x: f32, y: f32) -> bool {
        if self.input_blocked {
            return true;
        }
        self.popup_rects
            .iter()
            .any(|&[px, py, pw, ph]| x >= px && x <= px + pw && y >= py && y <= py + ph)
    }

    // -----------------------------------------------------------------------
    // Libraries: CDN downloads with the disk cache (native_library)
    // -----------------------------------------------------------------------

    /// Collect finished library downloads and hand the bytes to the VM's storage.
    fn pump_library_assets(&mut self) {
        let update = self.library_assets.pump();
        for (md5ext, bytes) in update.loaded {
            if self.sound_preview_pending.as_deref() == Some(md5ext.as_str()) {
                self.sound_preview_pending = None;
                self.play_sound_preview_bytes(&md5ext, &bytes);
            }
            if let Err(err) = self.vm.cache_asset(&md5ext, &bytes) {
                log::warn!("[rw-native-host] could not cache library asset {md5ext}: {err}");
            }
        }
        let failed = update.failed;
        if self.library_pending.is_empty() {
            return;
        }
        let mut still_pending = Vec::with_capacity(self.library_pending.len());
        for pending in std::mem::take(&mut self.library_pending) {
            let missing: Vec<String> = pending
                .assets
                .iter()
                .filter(|asset| self.library_assets.get(asset).is_none())
                .cloned()
                .collect();
            if missing.is_empty() {
                self.vm.send(Command::Raw {
                    method: pending.method,
                    args_json: pending.args_json,
                });
                continue;
            }
            let failed_asset = missing
                .iter()
                .find(|asset| failed.iter().any(|failed| **failed == **asset));
            let mut pending = pending;
            if let Some(asset) = failed_asset {
                self.pending_events.push(Event::Error {
                    message: format!("Could not download library asset {asset}"),
                    operation: Some(pending.method),
                });
            } else {
                // Give up after ~15 s of frames so a stalled download cannot wedge the UI.
                pending.frames_waited = pending.frames_waited.saturating_add(1);
                if pending.frames_waited > 900 {
                    self.pending_events.push(Event::Error {
                        message: "Timed out downloading library assets".into(),
                        operation: Some(pending.method),
                    });
                } else {
                    still_pending.push(pending);
                }
            }
        }
        self.library_pending = still_pending;
    }

    /// Ask the library prefetcher for an asset needed by a selection.
    pub fn prefetch_library_asset(&mut self, md5ext: &str) {
        self.library_assets.request(md5ext);
    }

    // -----------------------------------------------------------------------
    // Library sound preview (web/editor-audio.js playSoundPreview)
    // -----------------------------------------------------------------------

    /// Decode a library sound and play it through the native mixer.
    ///
    /// Mirrors `web/editor-audio.js` `playSoundPreview`: the preview is independent of sprite
    /// volumes and is stopped by the next hover or by closing the library.
    fn start_sound_preview(&mut self, md5ext: &str) {
        self.stop_sound_preview();
        let Some(bytes) = self.library_assets.get(md5ext).map(<[u8]>::to_vec) else {
            // Not downloaded yet: fetch it and play once the bytes land (`pump_library_assets`).
            self.library_assets.request(md5ext);
            self.sound_preview_pending = Some(md5ext.to_owned());
            return;
        };
        self.play_sound_preview_bytes(md5ext, &bytes);
    }

    fn play_sound_preview_bytes(&mut self, md5ext: &str, bytes: &[u8]) {
        let format = md5ext.rsplit_once('.').map(|(_, ext)| ext);
        let sample_rate = self.vm.audio_engine().sample_rate();
        let sound = rw_native_audio::decode::decode_audio_or_empty(bytes, format, sample_rate);
        if sound.frame_count() == 0 {
            return;
        }
        const PREVIEW_ID: &str = "\0library-preview";
        let audio = self.vm.audio_engine_mut();
        audio.register_decoded_sound(PREVIEW_ID, sound);
        let voice = audio.play_sound(PREVIEW_ID, PREVIEW_ID).ok();
        audio.unload_sound(PREVIEW_ID);
        self.sound_preview = voice;
    }

    fn stop_sound_preview(&mut self) {
        self.sound_preview_pending = None;
        if let Some(voice) = self.sound_preview.take() {
            self.vm.audio_engine_mut().stop_voice(voice);
            self.pending_events.push(Event::SoundPreviewEnded);
        }
    }

    // -----------------------------------------------------------------------
    // Uploads: picker dialogs, OS drops (web/asset-actions.js)
    // -----------------------------------------------------------------------

    fn pump_upload_queue(&mut self) {
        let Some(request) = self.upload_pending.take() else {
            return;
        };
        self.run_upload_picker(request);
    }

    /// Queue an upload picker for the next tick (`picker` in `web/asset-actions.js`).
    fn queue_upload(&mut self, request: UploadRequest) {
        self.upload_pending = Some(request);
    }

    fn run_upload_picker(&mut self, request: UploadRequest) {
        if !self.interactive_dialogs {
            return;
        }
        // Accept filters from `web/asset-actions.js` picker calls.
        let filters: &[&str] = match request.kind {
            UploadKind::Sprite => &[
                "svg", "png", "bmp", "jpg", "jpeg", "jfif", "webp", "gif", "sprite", "sprite2",
                "sprite3",
            ],
            UploadKind::Costume | UploadKind::Backdrop => &[
                "svg", "png", "bmp", "jpg", "jpeg", "jfif", "webp", "gif",
            ],
            UploadKind::Sound => &["wav", "mp3", "ogg", "flac", "aac", "m4a"],
        };
        let picked = rfd::FileDialog::new()
            .add_filter("Supported files", filters)
            .add_filter("All Files", &["*"])
            .pick_files();
        let Some(paths) = picked else {
            return;
        };
        for path in paths {
            if let Err(message) = self.upload_file(&request, &path) {
                log::error!("[rw-native-host] upload '{}' failed: {message}", path.display());
                self.pending_events.push(Event::Error {
                    message,
                    operation: Some("upload".into()),
                });
            }
        }
    }

    /// Convert and add one file exactly like `loadImage` / `importSoundFile` /
    /// `importSpriteFile` do on the Web.
    fn upload_file(&mut self, request: &UploadRequest, path: &Path) -> Result<(), String> {
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| format!("Invalid file name: {}", path.display()))?;
        let bytes = std::fs::read(path)
            .map_err(|error| format!("Failed to read '{}': {error}", path.display()))?;
        let (stem, format) = crate::native_assets::split_filename(name);
        let target = self.resolve_target(request.target.as_deref());
        self.import_bytes(request.kind, &stem, &format, &bytes, request.hd_fitting.as_deref(), target.as_deref())
    }

    fn resolve_target(&mut self, requested: Option<&str>) -> Option<String> {
        if let Some(id) = requested {
            return Some(id.to_owned());
        }
        self.vm
            .eval_json("vm.editingTarget?.id ?? null")
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
    }

    /// Shared import path for pickers and OS drops.
    ///
    /// Mirrors `web/asset-actions.js`:
    /// - `sprite`: `.sprite3` archives go to `vm.addSprite`, images become a new sprite,
    /// - `stage`: images become backdrops,
    /// - `costume`/`backdrop`: images become costumes on `target` (or the stage),
    /// - `sound`: sounds are added to `target`.
    pub fn import_bytes(
        &mut self,
        kind: UploadKind,
        stem: &str,
        format: &str,
        bytes: &[u8],
        hd_fitting: Option<&str>,
        target: Option<&str>,
    ) -> Result<(), String> {
        use crate::native_assets as assets;
        match kind {
            UploadKind::Sound => {
                let sound = assets::prepare_sound(stem, bytes, format)?;
                self.add_sound_asset(&sound, target)?;
            }
            UploadKind::Sprite => {
                if assets::looks_like_zip(bytes) || (!is_image(format) && assets::has_sprite_magic(bytes))
                {
                    // `vm.addSprite` applies no malicious-project ceilings (bug #50): validate the
                    // archive (sprite.json, duplicate entries, SVG complexity) before sending it.
                    assets::guard_sprite_archive(bytes, self.in_editor)?;
                    let args = json!({ "bytes": base64_strict(bytes) });
                    self.vm.send(Command::Raw {
                        method: "nativeAddSpriteFile".into(),
                        args_json: args.to_string(),
                    });
                } else {
                    let costumes = assets::prepare_image_costumes(stem, bytes, format, hd_fitting)?;
                    let sprite = json!({
                        "name": stem,
                        "isStage": false,
                        "visible": true,
                        "size": 100,
                        "direction": 90,
                        "draggable": false,
                        "rotationStyle": "all around",
                        "currentCostume": 0,
                        "blocks": {},
                        "variables": {},
                        "lists": {},
                        "broadcasts": {},
                        "comments": {},
                        "sounds": [],
                    });
                    let costumes: Vec<_> = costumes
                        .iter()
                        .map(|costume| {
                            json!({
                                "name": costume.name,
                                "dataFormat": costume.data_format,
                                "bitmapResolution": costume.bitmap_resolution.unwrap_or(1),
                                "rotationCenterX": costume.rotation_center.map(|center| center[0]),
                                "rotationCenterY": costume.rotation_center.map(|center| center[1]),
                                "bytes": base64_strict(&costume.bytes),
                            })
                        })
                        .collect();
                    self.vm.send(Command::Raw {
                        method: "nativeAddSprite".into(),
                        args_json: json!({ "sprite": sprite, "costumes": costumes }).to_string(),
                    });
                }
            }
            UploadKind::Costume | UploadKind::Backdrop => {
                let costumes = assets::prepare_image_costumes(stem, bytes, format, hd_fitting)?;
                // `web/asset-actions.js` `dropFiles('costume')` switches to backdrop when the
                // editing target is the stage; `uploadBackdrop` always targets the stage.
                let is_stage = kind == UploadKind::Backdrop
                    || target
                        .map(|target| {
                            self.vm
                                .eval_json(&format!(
                                    "vm.runtime.getTargetById({})?.isStage ?? false",
                                    serde_json::to_string(target).unwrap_or_default()
                                ))
                                .ok()
                                .and_then(|value| value.as_bool())
                                .unwrap_or(false)
                        })
                        .unwrap_or(false);
                for costume in &costumes {
                    let args = json!({
                        "name": costume.name,
                        "dataFormat": costume.data_format,
                        "bytes": base64_strict(&costume.bytes),
                        "rotationCenterX": costume.rotation_center.map(|center| center[0]),
                        "rotationCenterY": costume.rotation_center.map(|center| center[1]),
                        "bitmapResolution": costume.bitmap_resolution.unwrap_or(1),
                        "target": target,
                        "isStage": is_stage,
                    });
                    self.vm.send(Command::Raw {
                        method: "nativeAddCostume".into(),
                        args_json: args.to_string(),
                    });
                }
            }
        }
        Ok(())
    }

    fn add_sound_asset(
        &mut self,
        sound: &crate::native_assets::PreparedSound,
        target: Option<&str>,
    ) -> Result<(), String> {
        let args = json!({
            "name": sound.name,
            "dataFormat": sound.data_format,
            "bytes": base64_strict(&sound.bytes),
            "target": target,
        });
        self.vm.send(Command::Raw {
            method: "nativeAddSound".into(),
            args_json: args.to_string(),
        });
        // scratch-vm loads the sound asynchronously through the audio engine.
        let _ = self.vm.pump();
        Ok(())
    }

    // -----------------------------------------------------------------------
    // List monitor import / export (containers/monitor.jsx)
    // -----------------------------------------------------------------------

    /// Open the CSV/TXT picker for a list monitor (`handleImport`).
    fn begin_list_import(&mut self, monitor_id: &str) {
        if !self.interactive_dialogs {
            return;
        }
        let Some(path) = rfd::FileDialog::new()
            .add_filter("List text", &["csv", "tsv", "txt"])
            .add_filter("All Files", &["*"])
            .pick_file()
        else {
            return;
        };
        let text = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) => {
                self.pending_events.push(Event::Error {
                    message: format!("Cannot read file: {error}"),
                    operation: Some("Import list".into()),
                });
                return;
            }
        };
        let columns = crate::native_assets::list_column_count(&text);
        let request = ListImportRequest {
            monitor_id: monitor_id.to_owned(),
            text,
            columns,
            prompt_id: None,
        };
        if columns > 1 {
            // `containers/monitor.jsx` asks which column to use. The window shell owns the
            // egui prompt modal, so hold the import until it answers (`ColumnPromptRequest`).
            self.list_import_pending = Some(request);
        } else {
            self.apply_list_import(&request, None);
        }
    }

    fn apply_list_import(&mut self, request: &ListImportRequest, column: Option<usize>) {
        let values = crate::native_assets::import_list_values(&request.text, column);
        let owner = self
            .vm
            .eval_json(&format!(
                "vm.runtime.getMonitorState().get({})?.targetId ?? null",
                serde_json::to_string(&request.monitor_id).unwrap_or_default()
            ))
            .ok()
            .filter(|value| !value.is_null());
        self.vm.send(Command::Raw {
            method: "setListMonitorValue".into(),
            args_json: json!([owner, request.monitor_id, values]).to_string(),
        });
        let _ = self.vm.pump();
    }

    fn export_list(&mut self, list_name: &str, values: &Value) {
        if !self.interactive_dialogs {
            return;
        }
        let items: Vec<String> = crate::native_assets::monitor_list_values(&json!({
            "value": values
        }));
        let text = crate::native_assets::export_list_text(&items);
        let Some(path) = rfd::FileDialog::new()
            .add_filter("Text", &["txt"])
            .set_file_name(format!("{list_name}.txt"))
            .save_file()
        else {
            return;
        };
        if let Err(error) = std::fs::write(&path, text) {
            self.pending_events.push(Event::Error {
                message: format!("Failed to write '{}': {error}", path.display()),
                operation: Some("Export list".into()),
            });
        }
    }

    /// Answer a pending list import column prompt (called by the window shell after its prompt).
    pub fn apply_pending_list_import(&mut self, column: Option<usize>) {
        let Some(request) = self.list_import_pending.take() else {
            return;
        };
        self.apply_list_import(&request, column);
    }

    /// Whether a pending list import still needs the column prompt shown.
    pub fn list_import_needs_prompt(&self) -> Option<usize> {
        self.list_import_pending
            .as_ref()
            .filter(|request| request.columns > 1 && request.prompt_id.is_none())
            .map(|request| request.columns)
    }

    /// The egui prompt id created for the pending column question.
    pub fn list_import_prompt(&self) -> Option<(u64, usize)> {
        self.list_import_pending
            .as_ref()
            .and_then(|request| Some((request.prompt_id?, request.columns)))
    }

    pub fn set_list_import_prompt(&mut self, prompt_id: u64) {
        if let Some(request) = self.list_import_pending.as_mut() {
            request.prompt_id = Some(prompt_id);
        }
    }

    pub fn clear_list_import_prompt(&mut self) {
        self.list_import_pending = None;
    }
}

impl DesktopNativeRuntime {
    /// Create a standalone headless `DesktopNativeRuntime` (no GUI, no file dialogs).
    /// Suitable for unit tests and CLI `--smoke-sb3` verification in headless CI environments.
    #[allow(dead_code)]
    pub fn new_headless() -> Result<Self, NativeError> {
        let state = DesktopRuntimeState::new(false, false, None)?;
        Ok(Self {
            inner: Rc::new(RefCell::new(state)),
        })
    }

    /// Create a paired `(DesktopNativeRuntime, DesktopRuntimeHandle)` for interactive desktop UI.
    pub fn new_shared(
        interactive_dialogs: bool,
    ) -> Result<(Self, DesktopRuntimeHandle), NativeError> {
        let data_dir = if interactive_dialogs {
            native_settings::app_data_dir()
        } else {
            None
        };
        let inner = Rc::new(RefCell::new(DesktopRuntimeState::new(
            interactive_dialogs,
            interactive_dialogs,
            data_dir,
        )?));
        Ok((
            Self {
                inner: Rc::clone(&inner),
            },
            DesktopRuntimeHandle { inner },
        ))
    }

    /// Create a paired runtime for a player / fullscreen / embed session.
    ///
    /// The initial editor state is pushed to the VM by the first UI frame (`rw-app/src/lib.rs`
    /// `in_editor`), so player mode never materializes a block workspace (#700594743).
    pub fn set_in_editor(&mut self, in_editor: bool) {
        self.inner.borrow_mut().in_editor = in_editor;
        self.inner
            .borrow_mut()
            .vm
            .send_raw("setInEditor", serde_json::json!([in_editor]));
    }

    #[allow(dead_code)]
    pub fn load_sb3_bytes(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.inner.borrow_mut().load_sb3_bytes(bytes)
    }

    #[allow(dead_code)]
    pub fn load_sb3_file(&mut self, path: &Path) -> Result<(), String> {
        self.inner.borrow_mut().load_sb3_file(path)
    }

    #[allow(dead_code)]
    pub fn begin_remote_load(&mut self, input: &str) {
        self.inner.borrow_mut().begin_remote_load(input);
    }

    #[allow(dead_code)]
    pub fn save_sb3_bytes(&mut self) -> Result<Vec<u8>, String> {
        self.inner.borrow_mut().save_sb3_bytes()
    }

    #[allow(dead_code)]
    pub fn step_frame(&mut self) -> Result<usize, NativeError> {
        self.inner.borrow_mut().step_frame()
    }

    /// Advance `frames` ticks and return every event observed (polled after each tick).
    #[allow(dead_code)]
    pub fn step_frames(&mut self, frames: u32) -> Result<Vec<rw_core::Event>, String> {
        self.inner.borrow_mut().step_frames(frames)
    }

    /// Poll the background remote-project loader until it settles.
    #[allow(dead_code)]
    pub fn wait_for_remote_load(
        &mut self,
        timeout: std::time::Duration,
    ) -> Result<Vec<rw_core::Event>, String> {
        self.inner.borrow_mut().wait_for_remote_load(timeout)
    }

    /// Access the embedded runtime for harness inspection (variables, thread counts, eval).
    #[allow(dead_code)]
    pub fn vm_mut<R>(&mut self, f: impl FnOnce(&mut NativeRuntime) -> R) -> R {
        let mut state = self.inner.borrow_mut();
        f(&mut state.vm)
    }

    /// Evaluate a JS expression with `(vm, runtime)` in scope and return its JSON value.
    #[allow(dead_code)]
    pub fn eval_json(&mut self, expr: &str) -> Result<serde_json::Value, NativeError> {
        self.with_state_mut(|state| state.vm.eval_json(expr))
    }

    /// Read a Stage variable (or list) by name.
    #[allow(dead_code)]
    pub fn stage_variable(&mut self, name: &str) -> Result<serde_json::Value, NativeError> {
        self.with_state_mut(|state| state.vm.get_variable(None, name))
    }

    /// Number of live `scratch-vm` threads.
    #[allow(dead_code)]
    pub fn active_threads(&mut self) -> Result<usize, NativeError> {
        self.with_state_mut(|state| state.vm.active_thread_count())
    }

    /// Whether TurboWarp's JS compiler is active.
    #[allow(dead_code)]
    pub fn compiler_enabled(&mut self) -> Result<bool, NativeError> {
        self.with_state_mut(|state| state.vm.compiler_enabled())
    }

    /// `(drawable count, skin count)` in the Rust stage renderer.
    #[allow(dead_code)]
    pub fn renderer_counts(&mut self) -> (usize, usize) {
        self.with_state_mut(|state| {
            (
                state.vm.stage_renderer().drawable_count(),
                state.vm.stage_renderer().skin_count(),
            )
        })
    }

    #[allow(dead_code)]
    pub fn render_stage_rgba(&mut self) -> (u32, u32, Vec<u8>) {
        self.inner.borrow_mut().render_stage_rgba()
    }

    #[allow(dead_code)]
    pub fn post_key(&mut self, key: &str, is_down: bool) {
        self.inner.borrow_mut().post_key(key, is_down);
    }

    #[allow(dead_code)]
    pub fn post_pointer(
        &mut self,
        x: f64,
        y: f64,
        is_down: Option<bool>,
        canvas_w: f64,
        canvas_h: f64,
    ) {
        self.inner
            .borrow_mut()
            .post_pointer(x, y, is_down, canvas_w, canvas_h);
    }

    #[allow(dead_code)]
    pub fn evaluate_security_capability(
        &mut self,
        capability: &SecurityCapability,
    ) -> SecurityDecision {
        self.inner
            .borrow_mut()
            .evaluate_security_capability(capability)
    }

    #[allow(dead_code)]
    pub fn with_state<R>(&self, f: impl FnOnce(&DesktopRuntimeState) -> R) -> R {
        f(&self.inner.borrow())
    }

    #[allow(dead_code)]
    pub fn with_state_mut<R>(&mut self, f: impl FnOnce(&mut DesktopRuntimeState) -> R) -> R {
        f(&mut self.inner.borrow_mut())
    }
}

impl Runtime for DesktopNativeRuntime {
    fn send(&mut self, cmd: Command) {
        self.inner.borrow_mut().send_command(cmd);
    }

    fn poll(&mut self) -> Vec<Event> {
        self.inner.borrow_mut().poll_events()
    }

    fn set_stage_rect(&mut self, rect: Option<[f32; 4]>) {
        self.inner.borrow_mut().set_stage_rect(rect);
    }

    fn set_stage_input_blocked(
        &mut self,
        modal_open: bool,
        popup_open: bool,
        popup_rects: &[[f32; 4]],
    ) {
        self.inner
            .borrow_mut()
            .set_stage_input_blocked(modal_open, popup_open, popup_rects);
    }
}

impl DesktopRuntimeHandle {
    pub fn play_editor_preview(&self, samples: &[f32], rate: u32) -> Option<Box<dyn FnOnce()>> {
        let voice = self.inner.borrow_mut().vm.play_editor_preview(samples, rate)?;
        let inner = Rc::downgrade(&self.inner);
        Some(Box::new(move || {
            if let Some(inner) = inner.upgrade() {
                inner.borrow_mut().vm.stop_editor_preview(voice);
            }
        }))
    }

    pub fn load_sb3_file(&self, path: &Path) -> Result<(), String> {
        self.inner.borrow_mut().load_sb3_file(path)
    }

    /// List monitor column prompt plumbing for the window shell (`containers/monitor.jsx`
    /// `handleImport` asks which column to use).
    pub fn list_import_needs_prompt(&self) -> Option<usize> {
        self.inner.borrow().list_import_needs_prompt()
    }

    pub fn list_import_prompt(&self) -> Option<(u64, usize)> {
        self.inner.borrow().list_import_prompt()
    }

    pub fn set_list_import_prompt(&self, prompt_id: u64) {
        self.inner.borrow_mut().set_list_import_prompt(prompt_id);
    }

    pub fn apply_pending_list_import(&self, column: Option<usize>) {
        self.inner.borrow_mut().apply_pending_list_import(column);
    }

    pub fn clear_list_import_prompt(&self) {
        self.inner.borrow_mut().clear_list_import_prompt();
    }

    pub fn begin_remote_load(&self, input: &str) {
        self.inner.borrow_mut().begin_remote_load(input);
    }

    pub fn report_project_load_error(&self, message: String) {
        self.inner
            .borrow_mut()
            .pending_events
            .push(Event::ProjectLoadError {
                kind: ProjectLoadErrorKind::Invalid,
                message,
                more_url: None,
            });
    }

    pub fn load_default_project(&self) -> Result<(), String> {
        self.inner.borrow_mut().load_default_project()
    }

    pub fn tick_frame(&self, now: Instant) -> Duration {
        self.inner.borrow_mut().tick_frame(now)
    }

    pub fn show_monitors(&self, ui: &mut egui::Ui, stage_rect: egui::Rect) -> Vec<egui::Shape> {
        let mut state = self.inner.borrow_mut();
        let blocked = state.input_blocked
            || ui.input(|input| {
                input
                    .pointer
                    .hover_pos()
                    .is_some_and(|pos| state.is_point_blocked_by_popup(pos.x, pos.y))
            });
        let editor = state.monitor_editor_controls;
        let DesktopRuntimeState {
            monitors,
            monitor_layout,
            ..
        } = &mut *state;
        let (shapes, commands) = monitors.show(ui, stage_rect, monitor_layout, blocked, editor);
        for command in commands {
            match command.method {
                // containers/monitor.jsx handleImport/handleExport run host-side: they need the
                // native picker and the list values rather than a scratch-vm method.
                "listImport" => {
                    if let Some(id) = command.args.get(0).and_then(Value::as_str) {
                        state.begin_list_import(id);
                    }
                }
                "listExport" => {
                    let name = command
                        .args
                        .get(1)
                        .and_then(Value::as_str)
                        .unwrap_or("list");
                    if let Some(values) = command.args.get(2) {
                        state.export_list(name, values);
                    }
                }
                method => state.vm.send_raw(method, command.args),
            }
        }
        shapes
    }

    pub fn stage_rect(&self) -> Option<[f32; 4]> {
        self.inner.borrow().stage_rect
    }

    /// Handle OS file drops onto the window (`web/asset-actions.js` `dropFiles`).
    ///
    /// `zone` is one of `"sprite"`, `"stage"`, `"costume"` or `"sound"`; `hd` mirrors the
    /// `better-img-uploads` drag-drop setting.
    pub fn drop_files(
        &self,
        zone: &str,
        files: &[(String, Vec<u8>)],
        hd: bool,
        hd_fitting: &str,
    ) -> crate::native_host::DropSummary {
        let mut state = self.inner.borrow_mut();
        let mut summary = DropSummary::default();
        let kind = match zone {
            "sprite" => UploadKind::Sprite,
            "stage" => UploadKind::Backdrop,
            "sound" => UploadKind::Sound,
            _ => UploadKind::Costume,
        };
        let hd_fitting = hd.then_some(hd_fitting);
        let target = match kind {
            UploadKind::Backdrop => state
                .vm
                .eval_json("vm.runtime.getTargetForStage()?.id ?? null")
                .ok()
                .and_then(|value| value.as_str().map(str::to_owned)),
            _ => state.resolve_target(None),
        };
        for (name, bytes) in files {
            let (stem, format) = crate::native_assets::split_filename(name);
            match state.import_bytes(kind, &stem, &format, bytes, hd_fitting, target.as_deref()) {
                Ok(()) => match kind {
                    UploadKind::Sound => summary.sounds += 1,
                    UploadKind::Sprite => summary.sprites += 1,
                    _ => summary.costumes += 1,
                },
                Err(message) => {
                    log::warn!("[rw-native-host] drop '{name}' failed: {message}");
                    state.pending_events.push(Event::Error {
                        message,
                        operation: Some("Drop".into()),
                    });
                    summary.failed += 1;
                }
            }
        }
        summary
    }

    /// Pick the topmost sprite under stage CSS coordinates (used by double-click to edit a sprite).
    pub fn pick_target_at(&self, x: f64, y: f64) -> Option<String> {
        self.inner.borrow_mut().vm.pick_target(x, y).ok().flatten()
    }

    pub fn forward_egui_input(&self, ctx: &egui::Context) {
        let mut st = self.inner.borrow_mut();
        let wants_keyboard = ctx.egui_wants_keyboard_input();

        let (events, pointer_pos, primary_down, primary_pressed, primary_released) =
            ctx.input(|input| {
                (
                    input.events.clone(),
                    input
                        .pointer
                        .hover_pos()
                        .or_else(|| input.pointer.interact_pos()),
                    input.pointer.primary_down(),
                    input.pointer.primary_pressed(),
                    input.pointer.primary_released(),
                )
            });

        for ev in &events {
            match ev {
                egui::Event::WindowFocused(false) => {
                    for key in std::mem::take(&mut st.pressed_keys) {
                        st.post_key(key, false);
                    }
                }
                egui::Event::Key {
                    key,
                    pressed,
                    repeat: false,
                    ..
                } => {
                    if let Some(key) = egui_key_to_scratch_key(*key) {
                        if *pressed {
                            if !wants_keyboard && !st.input_blocked && st.pressed_keys.insert(key) {
                                st.post_key(key, true);
                            }
                        } else if st.pressed_keys.remove(key) {
                            st.post_key(key, false);
                        }
                    }
                }
                _ => {}
            }
        }

        if let Some([sx, sy, sw, sh]) = st.stage_rect
            && sw > 0.0
            && sh > 0.0
        {
            let dt = ctx.input(|input| input.stable_dt) as f64;
            if let Some(pos) = pointer_pos {
                let over_monitor = st.monitors.contains(pos);
                if primary_pressed {
                    st.pointer_down_on_monitor = over_monitor;
                } else if !primary_down {
                    st.pointer_down_on_monitor = false;
                }
                let inside = pos.x >= sx
                    && pos.x <= sx + sw
                    && pos.y >= sy
                    && pos.y <= sy + sh
                    && !over_monitor
                    && !st.pointer_down_on_monitor
                    && !egui::Popup::is_any_open(ctx)
                    && !st.is_point_blocked_by_popup(pos.x, pos.y);
                if inside || st.pointer_down_on_stage {
                    let local_x = (pos.x - sx).clamp(0.0, sw) as f64;
                    let local_y = (pos.y - sy).clamp(0.0, sh) as f64;
                    // `containers/stage.jsx`: the press starts a drag timer and moving past
                    // the 3px threshold starts the drag immediately.
                    let drag_active = st.update_stage_drag(
                        local_x as f32,
                        local_y as f32,
                        [sw, sh],
                        dt,
                        primary_down,
                        primary_pressed,
                        inside,
                        ctx,
                    );
                    let is_down = if primary_pressed && inside {
                        st.pointer_down_on_stage = true;
                        if !drag_active {
                            st.stage_drag.begin_press([local_x as f32, local_y as f32]);
                        }
                        Some(true)
                    } else if primary_released || !primary_down {
                        if st.pointer_down_on_stage {
                            st.pointer_down_on_stage = false;
                            let was_dragged = st.finish_stage_drag(primary_released, inside);
                            st.post_pointer_with(
                                local_x,
                                local_y,
                                Some(false),
                                sw as f64,
                                sh as f64,
                                was_dragged,
                            );
                            return;
                        }
                        None
                    } else {
                        None
                    };
                    st.post_pointer(local_x, local_y, is_down, sw as f64, sh as f64);
                }
            } else if st.pointer_down_on_stage && !primary_down {
                st.pointer_down_on_stage = false;
                st.finish_stage_drag(false, false);
                st.post_pointer(0.0, 0.0, Some(false), sw as f64, sh as f64);
            }
        } else if st.pointer_down_on_stage {
            st.pointer_down_on_stage = false;
            st.finish_stage_drag(false, false);
            st.post_pointer(0.0, 0.0, Some(false), 1.0, 1.0);
        }
    }

    pub fn with_state_mut<R>(&self, f: impl FnOnce(&mut DesktopRuntimeState) -> R) -> R {
        f(&mut self.inner.borrow_mut())
    }
}

/// GPU-backed (preferred) or RGBA8 texture presenter rendering the live Scratch stage inside egui.
pub struct DesktopStagePresenter {
    gpu: Option<GpuStageTarget>,
    rgba_texture: Option<egui::TextureHandle>,
    last_rgba_size: [u32; 2],
}

struct GpuStageTarget {
    renderer: GpuStageRenderer,
    render_state: egui_wgpu::RenderState,
    texture: Option<wgpu::Texture>,
    view: Option<wgpu::TextureView>,
    egui_tex_id: Option<egui::TextureId>,
    size: [u32; 2],
}

impl DesktopStagePresenter {
    pub fn new(wgpu_render_state: Option<&egui_wgpu::RenderState>) -> Self {
        let gpu = wgpu_render_state.map(|rs| GpuStageTarget {
            renderer: GpuStageRenderer::new(&rs.device, wgpu::TextureFormat::Rgba8Unorm),
            render_state: rs.clone(),
            texture: None,
            view: None,
            egui_tex_id: None,
            size: [0, 0],
        });
        Self {
            gpu,
            rgba_texture: None,
            last_rgba_size: [0, 0],
        }
    }

    /// Render the live stage from `handle` (only when dirty or resized) and return the
    /// `egui::TextureId` ready to paint into `stage_rect`.
    pub fn prepare_stage_texture(
        &mut self,
        ctx: &egui::Context,
        handle: &DesktopRuntimeHandle,
        stage_rect: egui::Rect,
    ) -> Option<egui::TextureId> {
        let ppp = ctx.pixels_per_point().max(1.0);
        let phys_w = (stage_rect.width() * ppp).round().clamp(1.0, 4096.0) as u32;
        let phys_h = (stage_rect.height() * ppp).round().clamp(1.0, 4096.0) as u32;

        if let Some(gpu) = &mut self.gpu {
            return handle.with_state_mut(|st| {
                let _ = st.vm.flush_stage_commands();
                let resized = gpu.size != [phys_w, phys_h] || gpu.egui_tex_id.is_none();
                if resized {
                    let tex = gpu
                        .render_state
                        .device
                        .create_texture(&wgpu::TextureDescriptor {
                            label: Some("rw-app/native-stage-target"),
                            size: wgpu::Extent3d {
                                width: phys_w,
                                height: phys_h,
                                depth_or_array_layers: 1,
                            },
                            mip_level_count: 1,
                            sample_count: 1,
                            dimension: wgpu::TextureDimension::D2,
                            format: wgpu::TextureFormat::Rgba8Unorm,
                            usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                                | wgpu::TextureUsages::TEXTURE_BINDING,
                            view_formats: &[],
                        });
                    let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
                    let mut egui_r = gpu.render_state.renderer.write();
                    let tex_id = match gpu.egui_tex_id {
                        Some(existing) => {
                            egui_r.update_egui_texture_from_wgpu_texture(
                                &gpu.render_state.device,
                                &view,
                                wgpu::FilterMode::Linear,
                                existing,
                            );
                            existing
                        }
                        None => egui_r.register_native_texture(
                            &gpu.render_state.device,
                            &view,
                            wgpu::FilterMode::Linear,
                        ),
                    };
                    gpu.texture = Some(tex);
                    gpu.view = Some(view);
                    gpu.egui_tex_id = Some(tex_id);
                    gpu.size = [phys_w, phys_h];
                }

                let stage = st.vm.stage_renderer_mut();
                if (resized || stage.dirty)
                    && let Some(view) = &gpu.view
                {
                    let mut encoder = gpu.render_state.device.create_command_encoder(
                        &wgpu::CommandEncoderDescriptor {
                            label: Some("rw-app/native-stage-encoder"),
                        },
                    );
                    gpu.renderer.render_to_view(
                        stage,
                        &gpu.render_state.device,
                        &gpu.render_state.queue,
                        &mut encoder,
                        view,
                        phys_w,
                        phys_h,
                    );
                    gpu.render_state.queue.submit([encoder.finish()]);
                }
                gpu.egui_tex_id
            });
        }

        // Software RGBA8 fallback when no wgpu render state is available.
        handle.with_state_mut(|st| {
            let _ = st.vm.flush_stage_commands();
            let [native_w, native_h] = st.vm.stage_renderer().native_size();
            let needs_upload = st.vm.stage_renderer().dirty
                || self.rgba_texture.is_none()
                || self.last_rgba_size != [native_w, native_h];
            if needs_upload {
                let (w, h, rgba) = st.render_stage_rgba();
                if w > 0 && h > 0 && rgba.len() == (w as usize * h as usize * 4) {
                    let image =
                        egui::ColorImage::from_rgba_unmultiplied([w as usize, h as usize], &rgba);
                    match &mut self.rgba_texture {
                        Some(handle) => handle.set(image, egui::TextureOptions::LINEAR),
                        None => {
                            self.rgba_texture = Some(ctx.load_texture(
                                "rw_native_stage_rgba",
                                image,
                                egui::TextureOptions::LINEAR,
                            ));
                        }
                    }
                    self.last_rgba_size = [w, h];
                }
            }
            self.rgba_texture.as_ref().map(egui::TextureHandle::id)
        })
    }
}

/// Run the desktop host without creating a window or opening native dialogs.
pub fn run_smoke_sb3(path: Option<&Path>, realtime_audio: bool) -> Result<SmokeReport, String> {
    let mut rt = DesktopNativeRuntime {
        inner: Rc::new(RefCell::new(
            DesktopRuntimeState::new(false, realtime_audio, None).map_err(|err| err.to_string())?,
        )),
    };
    match path {
        Some(path) => rt.load_sb3_file(path)?,
        None => rt.load_sb3_bytes(&crate::native_smoke_fixture::build()?)?,
    }
    let load_events = rt.poll();
    let Some(targets) = load_events.iter().rev().find_map(|ev| match ev {
        Event::TargetsUpdate { targets, .. } => Some(targets),
        _ => None,
    }) else {
        return Err("No target snapshot after project load".into());
    };
    let target_count = targets.len();
    let mut costume_asset_loaded = false;
    let mut costume_bytes = 0;
    let mut sound_frames = 0;
    if let Some(sprite) = targets.iter().find(|target| !target.is_stage) {
        if !sprite.costumes.is_empty() {
            rt.send(Command::GetCostumeAsset {
                target: sprite.id.clone(),
                index: 0,
            });
            rt.send(Command::GetCostumeThumbnail {
                target: sprite.id.clone(),
                index: 0,
                size: None,
            });
        }
        if !sprite.sounds.is_empty() {
            rt.send(Command::Raw {
                method: "getSoundBuffer".to_owned(),
                args_json: json!([0, sprite.id]).to_string(),
            });
        }
        for event in rt.poll() {
            match event {
                Event::CostumeAsset { data_url, .. } => {
                    costume_asset_loaded = !data_url.is_empty();
                }
                Event::CostumeThumbnail { image, .. } => {
                    costume_bytes = image.as_ref().map_or(0, |image| image.rgba.len());
                }
                Event::SoundData { samples, .. } => sound_frames = samples.len(),
                Event::Error { message, .. } => return Err(message),
                _ => {}
            }
        }
    }

    rt.send(Command::GreenFlag);
    let steps_executed = 10;
    for _ in 0..steps_executed {
        rt.step_frame().map_err(|err| err.to_string())?;
    }
    let run_events = rt.poll();
    let monitor_count = run_events
        .iter()
        .rev()
        .find_map(|event| match event {
            Event::MonitorsUpdate { monitors_json } => {
                serde_json::from_str::<Vec<Value>>(monitors_json).ok()
            }
            _ => None,
        })
        .map_or(0, |monitors| {
            monitors
                .iter()
                .filter(|monitor| monitor["visible"] == true)
                .count()
        });

    let (w, h, rgba) = rt.render_stage_rgba();
    if rgba.is_empty() || rgba.len() != w as usize * h as usize * 4 {
        return Err(format!(
            "Invalid RGBA stage output ({} bytes for {w}x{h})",
            rgba.len()
        ));
    }
    let pixels = rgba.as_chunks::<4>().0;
    let non_white_pixels = pixels.iter().filter(|pixel| pixel[..3] != [255; 3]).count();
    // The default bubble's text color from scratch-render/src/TextBubbleSkin.js.
    let bubble_text_pixels = pixels.iter().filter(|pixel| pixel[..3] == [0x57, 0x5e, 0x75]).count();
    let bitmap_visible = pixels.iter().any(|pixel| pixel[..3] == [180, 30, 215]);
    let (audio_mode, nonzero_mix_samples) = rt.with_state_mut(|st| {
        let audio = st.vm.audio_engine_mut();
        if realtime_audio {
            (
                if audio.is_hardware_active() {
                    "cpal"
                } else {
                    "silent-realtime"
                },
                0,
            )
        } else {
            let mut mix = [0.0; 1024];
            audio.render_frames(&mut mix);
            (
                "offline",
                mix.iter().filter(|&&sample| sample != 0.0).count(),
            )
        }
    });
    if realtime_audio && path.is_none() {
        // The fixture plays a quarter-second tone. A live CPAL callback (or
        // the silent wall-clock fallback) must retire the voice on its own.
        std::thread::sleep(Duration::from_millis(500));
        rt.step_frame().map_err(|err| err.to_string())?;
        let voices = rt
            .with_state_mut(|st| st.vm.eval_json("runtime.audioEngine.voices.size"))
            .map_err(|err| err.to_string())?;
        if voices != 0 {
            return Err("Native audio voice did not complete".into());
        }
    }

    rt.send(Command::StopAll);
    rt.step_frame().map_err(|err| err.to_string())?;
    let stop_events = rt.poll();
    let stopped = stop_events
        .iter()
        .any(|event| matches!(event, Event::RunningChanged { running: false }))
        && rt
            .with_state_mut(|st| st.vm.active_thread_count())
            .map_err(|err| err.to_string())?
            == 0;
    if path.is_none()
        && !(run_events
            .iter()
            .any(|event| matches!(event, Event::RunningChanged { running: true }))
            && stopped
            && bitmap_visible
            && bubble_text_pixels > 0
            && monitor_count == 1
            && costume_asset_loaded
            && costume_bytes > 0
            && sound_frames == crate::native_smoke_fixture::SOUND_FRAMES as usize
            && (realtime_audio || nonzero_mix_samples > 0))
    {
        return Err(format!(
            "Built-in smoke project did not exercise every path (stopped={stopped}, bitmap_visible={bitmap_visible}, bubble_text_pixels={bubble_text_pixels}, monitors={monitor_count}, costume_asset_loaded={costume_asset_loaded}, costume_bytes={costume_bytes}, sound_frames={sound_frames}, nonzero_mix_samples={nonzero_mix_samples})"
        ));
    }

    let saved = rt.save_sb3_bytes()?;
    Ok(SmokeReport {
        stage_width: w,
        stage_height: h,
        rgba_bytes: rgba.len(),
        non_white_pixels,
        bubble_text_pixels,
        steps_executed,
        saved_sb3_bytes: saved.len(),
        target_count,
        monitor_count,
        costume_bytes,
        sound_frames,
        nonzero_mix_samples,
        audio_mode,
        stopped,
    })
}

/// Base64 for the Rust -> V8 asset transport (`host.js` `base64Bytes`).
fn base64_strict(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// `md5ext` ids referenced by a sprite JSON object from the library (`vm.addSprite` input).
fn sprite_asset_ids(sprite: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    if let Some(costumes) = sprite.get("costumes").and_then(Value::as_array) {
        ids.extend(
            costumes
                .iter()
                .filter_map(|costume| costume.get("md5ext").and_then(Value::as_str))
                .map(str::to_owned),
        );
    }
    if let Some(sounds) = sprite.get("sounds").and_then(Value::as_array) {
        ids.extend(
            sounds
                .iter()
                .filter_map(|sound| {
                    sound
                        .get("md5ext")
                        .or_else(|| sound.get("md5"))
                        .and_then(Value::as_str)
                })
                .map(str::to_owned),
        );
    }
    ids
}

/// The image formats `web/asset-actions.js` treats as costumes.
fn is_image(format: &str) -> bool {
    matches!(
        format,
        "svg" | "png" | "bmp" | "jpg" | "jpeg" | "jfif" | "webp" | "gif"
    )
}

fn vm_send_username(vm: &mut NativeRuntime, username: &str) {
    vm.send_raw("postIOData", json!(["userData", {"username": username}]));
}

fn sanitize_filename(title: &str) -> String {
    let cleaned: String = title
        .trim()
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    if cleaned.is_empty() {
        "Project".to_owned()
    } else {
        cleaned
    }
}

fn egui_key_to_scratch_key(key: egui::Key) -> Option<&'static str> {
    use egui::Key;
    Some(match key {
        Key::Space => " ",
        Key::ArrowUp => "ArrowUp",
        Key::ArrowDown => "ArrowDown",
        Key::ArrowLeft => "ArrowLeft",
        Key::ArrowRight => "ArrowRight",
        Key::Enter => "Enter",
        Key::Backspace => "Backspace",
        Key::Escape => "Escape",
        Key::A => "a",
        Key::B => "b",
        Key::C => "c",
        Key::D => "d",
        Key::E => "e",
        Key::F => "f",
        Key::G => "g",
        Key::H => "h",
        Key::I => "i",
        Key::J => "j",
        Key::K => "k",
        Key::L => "l",
        Key::M => "m",
        Key::N => "n",
        Key::O => "o",
        Key::P => "p",
        Key::Q => "q",
        Key::R => "r",
        Key::S => "s",
        Key::T => "t",
        Key::U => "u",
        Key::V => "v",
        Key::W => "w",
        Key::X => "x",
        Key::Y => "y",
        Key::Z => "z",
        Key::Num0 => "0",
        Key::Num1 => "1",
        Key::Num2 => "2",
        Key::Num3 => "3",
        Key::Num4 => "4",
        Key::Num5 => "5",
        Key::Num6 => "6",
        Key::Num7 => "7",
        Key::Num8 => "8",
        Key::Num9 => "9",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    use rw_host_core::MonitorRect;
    use rw_native_runtime::sb3::{
        build_keyboard_test_sb3, build_movement_and_math_sb3, build_pen_motion_sb3,
        build_svg_sprite_sb3,
    };

    /// A one-target Scratch 3 `project.json` with a valid costume, so a fixture that passes the
    /// guard still satisfies scratch-parser's SB3 schema (`costumes` needs at least one item).
    fn stage_project_json(blocks: Value, lists: Value) -> Value {
        json!({
            "targets": [{
                "isStage": true, "name": "Stage", "currentCostume": 0,
                "costumes": [{
                    "name": "backdrop", "md5ext": "cd21514d0531fdffb22204e0ec5ed84a.svg",
                    "assetId": "cd21514d0531fdffb22204e0ec5ed84a", "dataFormat": "svg",
                    "rotationCenterX": 0, "rotationCenterY": 0,
                }],
                "sounds": [], "blocks": blocks, "variables": {}, "lists": lists,
            }],
            "monitors": [], "meta": {"semver": "3.0.0"},
        })
    }

    /// The `#700594743` topology: a `next` chain whose tail many roots share.
    fn shared_suffix_project_json(chain: usize, branches: usize) -> Value {
        let mut blocks = serde_json::Map::new();
        for i in 0..chain {
            blocks.insert(
                format!("d{i}"),
                json!({
                    "opcode": "motion_movesteps",
                    "next": if i + 1 < chain { json!(format!("d{}", i + 1)) } else { Value::Null },
                    "parent": null, "inputs": {}, "fields": {}, "shadow": false, "topLevel": false,
                }),
            );
        }
        for i in 0..branches {
            blocks.insert(
                format!("r{i}"),
                json!({
                    "opcode": "event_whenflagclicked", "next": "d0",
                    "parent": null, "inputs": {}, "fields": {}, "shadow": false, "topLevel": true,
                }),
            );
        }
        json!({
            "targets": [{
                "isStage": true, "name": "Stage", "currentCostume": 0,
                "costumes": [{"name": "backdrop", "md5ext": "cd21514d0531fdffb22204e0ec5ed84a.svg",
                    "assetId": "cd21514d0531fdffb22204e0ec5ed84a", "dataFormat": "svg",
                    "rotationCenterX": 0, "rotationCenterY": 0}],
                "sounds": [], "blocks": blocks, "variables": {}, "lists": {},
            }],
            "monitors": [], "meta": {"semver": "3.0.0"},
        })
    }

    fn sb3_with_project_json(project_json: Value) -> Vec<u8> {
        Sb3Project::new(
            project_json,
            HashMap::from([(
                "cd21514d0531fdffb22204e0ec5ed84a.svg".to_owned(),
                rw_native_runtime::sb3::BLANK_SVG.as_bytes().to_vec(),
            )]),
        )
        .to_zip_bytes()
        .expect("build fixture .sb3")
    }

    #[test]
    fn editor_load_rejects_the_shared_suffix_block_bomb_without_hanging() {
        let sb3 = sb3_with_project_json(shared_suffix_project_json(24, 20));
        let started = Instant::now();
        let err = DesktopNativeRuntime::new_headless()
            .expect("runtime")
            .load_sb3_bytes(&sb3)
            .expect_err("editor mode must reject the shared-suffix DAG");
        assert_eq!(err, "A block belongs to more than one script.");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "rejection must be immediate, took {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn player_mode_loads_the_shared_suffix_block_bomb_like_turbowarps_player() {
        let sb3 = sb3_with_project_json(shared_suffix_project_json(24, 20));
        let mut rt = DesktopNativeRuntime::new_headless().expect("runtime");
        rt.with_state_mut(|state| {
            state.in_editor = false;
            state.load_sb3_bytes(&sb3)
        })
        .expect("player mode must keep loading #700594743");
        assert!(
            rt.poll()
                .iter()
                .any(|event| matches!(event, Event::ProjectLoaded)),
            "player mode must finish loading"
        );
    }

    #[test]
    fn editor_load_rejects_a_cyclic_next_chain() {
        let project_json = stage_project_json(
            json!({
                "a": {"opcode": "event_whenflagclicked", "next": "b", "inputs": {}, "fields": {}, "topLevel": true},
                "b": {"opcode": "motion_movesteps", "next": "a", "inputs": {}, "fields": {}, "topLevel": false},
            }),
            json!({}),
        );
        let sb3 = sb3_with_project_json(project_json);
        let err = DesktopNativeRuntime::new_headless()
            .expect("runtime")
            .load_sb3_bytes(&sb3)
            .expect_err("a cycle must be rejected");
        assert_eq!(err, "Project contains a loop in its scripts.");
    }

    #[test]
    fn editor_load_accepts_a_1411_block_linear_next_chain() {
        // The #700594743 playback floor: a long sequential chain must never trip the depth cap.
        let mut blocks = serde_json::Map::new();
        for i in 0..1_411 {
            blocks.insert(
                format!("c{i}"),
                json!({
                    "opcode": "motion_movesteps",
                    "next": if i + 1 < 1_411 { json!(format!("c{}", i + 1)) } else { Value::Null },
                    "parent": null, "inputs": {}, "fields": {}, "shadow": false, "topLevel": i == 0,
                }),
            );
        }
        let sb3 = sb3_with_project_json(stage_project_json(
            Value::Object(blocks),
            json!({}),
        ));
        DesktopNativeRuntime::new_headless()
            .expect("runtime")
            .load_sb3_bytes(&sb3)
            .expect("a 1,411-block linear chain must load in editor mode");
    }

    #[test]
    fn editor_load_rejects_a_deeply_nested_input_tree() {
        let mut blocks = serde_json::Map::new();
        let depth = 600usize;
        blocks.insert(
            "root".into(),
            json!({"next": null, "topLevel": true, "inputs": {"SUBSTACK": [2, "s0"]}, "fields": {}}),
        );
        for i in 0..depth {
            let child = if i + 1 < depth {
                json!(format!("s{}", i + 1))
            } else {
                Value::Null
            };
            blocks.insert(
                format!("s{i}"),
                json!({"next": null, "topLevel": false, "inputs": {"SUBSTACK": [2, child]}, "fields": {}}),
            );
        }
        let sb3 = sb3_with_project_json(stage_project_json(
            Value::Object(blocks),
            json!({}),
        ));
        let err = DesktopNativeRuntime::new_headless()
            .expect("runtime")
            .load_sb3_bytes(&sb3)
            .expect_err("600 nested inputs must be rejected");
        assert!(err.contains("nesting"), "got {err}");
    }

    #[test]
    fn editor_load_rejects_a_huge_list_and_a_huge_svg() {
        let limits = rw_host_core::ProjectLimits::default();
        let project_json = stage_project_json(
            json!({}),
            json!({"big": ["big", vec!["x"; limits.max_list_items + 1]]}),
        );
        let err = DesktopNativeRuntime::new_headless()
            .expect("runtime")
            .load_sb3_bytes(&sb3_with_project_json(project_json))
            .expect_err("a huge list must be rejected");
        assert!(err.contains("items"), "got {err}");

        let svg = "<svg xmlns=\"http://www.w3.org/2000/svg\"/>";
        let project_json = json!({
            "targets": [{
                "isStage": true, "name": "Stage", "currentCostume": 0,
                "costumes": [{"name": "huge", "md5ext": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.svg",
                    "assetId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "dataFormat": "svg"}],
                "sounds": [], "blocks": {}, "variables": {}, "lists": {},
            }],
            "monitors": [], "meta": {"semver": "3.0.0"},
        });
        let mut sb3 = Sb3Project::new(
            project_json,
            HashMap::from([(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.svg".to_owned(),
                svg.as_bytes().to_vec(),
            )]),
        )
        .to_zip_bytes()
        .expect("build fixture");
        // Declare the SVG as larger than the SVG ceiling: the header check must refuse it before
        // inflating anything at all.
        let eocd = sb3.len() - 22;
        let entry_count = u16::from_le_bytes([sb3[eocd + 10], sb3[eocd + 11]]) as usize;
        let mut pos = u32::from_le_bytes([
            sb3[eocd + 16], sb3[eocd + 17], sb3[eocd + 18], sb3[eocd + 19],
        ]) as usize;
        for _ in 0..entry_count {
            let name_len = u16::from_le_bytes([sb3[pos + 28], sb3[pos + 29]]) as usize;
            let extra_len = u16::from_le_bytes([sb3[pos + 30], sb3[pos + 31]]) as usize;
            let comment_len = u16::from_le_bytes([sb3[pos + 32], sb3[pos + 33]]) as usize;
            let name = String::from_utf8_lossy(&sb3[pos + 46..pos + 46 + name_len]).to_string();
            if name.ends_with(".svg") {
                sb3[pos + 24..pos + 28]
                    .copy_from_slice(&((limits.max_svg_bytes as u32) + 1).to_le_bytes());
            }
            pos += 46 + name_len + extra_len + comment_len;
        }
        let err = DesktopNativeRuntime::new_headless()
            .expect("runtime")
            .load_sb3_bytes(&sb3)
            .expect_err("a huge SVG must be rejected from its header");
        assert!(err.contains("SVG"), "got {err}");
    }

    #[test]
    fn background_sb3_load_keeps_the_ui_tickable_and_reports_errors_as_events() {
        let mut rt = DesktopNativeRuntime::new_headless().expect("runtime");
        // Valid project: the worker inflates/validates, the next tick loads it into V8.
        rt.with_state_mut(|state| {
            state
                .begin_sb3_load(build_svg_sprite_sb3(), Sb3LoadMetadata::default())
                .unwrap();
        });
        let mut loaded = false;
        for _ in 0..400 {
            rt.with_state_mut(DesktopRuntimeState::poll_sb3_load);
            if rt
                .poll()
                .iter()
                .any(|event| matches!(event, Event::ProjectLoaded))
            {
                loaded = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(loaded, "background load must finish and emit ProjectLoaded");

        // Malicious project: the worker rejects it, and the UI gets a load error plus LoadEnd.
        rt.with_state_mut(|state| {
            state
                .begin_sb3_load(
                    sb3_with_project_json(shared_suffix_project_json(24, 20)),
                    Sb3LoadMetadata::default(),
                )
                .expect("queue malicious archive");
        });
        let mut error: Option<String> = None;
        for _ in 0..400 {
            rt.with_state_mut(DesktopRuntimeState::poll_sb3_load);
            for event in rt.poll() {
                match event {
                    Event::ProjectLoadError { message, .. } => error = Some(message),
                    _ => {}
                }
            }
            if error.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(error.as_deref(), Some("A block belongs to more than one script."));
    }

    #[test]
    fn headless_loads_sb3_green_flag_steps_and_renders_rgba_stage() {
        let mut rt = DesktopNativeRuntime::new_headless().expect("create DesktopNativeRuntime");
        let sb3 = build_pen_motion_sb3();
        rt.load_sb3_bytes(&sb3).expect("load pen motion sb3");
        let load_events = rt.poll();
        assert!(
            load_events.iter().any(|e| matches!(e, Event::ProjectLoaded)),
            "expected Event::ProjectLoaded, got {load_events:?}"
        );

        rt.send(Command::GreenFlag);
        for _ in 0..10 {
            rt.step_frame().expect("step_frame");
        }
        let _ = rt.poll();

        let (w, h, rgba) = rt.render_stage_rgba();
        assert_eq!((w, h), (480, 360));
        assert_eq!(rgba.len(), 480 * 360 * 4);

        // Verify the green pen stroke (#00c800) drawn by PenBot at Scratch (25, 0) -> pixel (265, 180).
        let idx = (180 * 480 + 265) * 4;
        assert!(
            rgba[idx] < 30 && rgba[idx + 1] >= 180 && rgba[idx + 2] < 30 && rgba[idx + 3] == 255,
            "expected green pen stroke pixel at (265, 180), got {:?}",
            &rgba[idx..idx + 4]
        );
    }

    #[test]
    fn headless_sb3_roundtrip_and_cli_smoke_runner_succeed() {
        let sb3 = build_svg_sprite_sb3();
        let tmp_path = std::env::temp_dir().join(format!(
            "rustwarp_stage6_smoke_{}.sb3",
            std::process::id()
        ));
        std::fs::write(&tmp_path, &sb3).expect("write temp sb3");

        let report = run_smoke_sb3(Some(&tmp_path), false).expect("run_smoke_sb3");
        let _ = std::fs::remove_file(&tmp_path);

        assert_eq!((report.stage_width, report.stage_height), (480, 360));
        assert_eq!(report.rgba_bytes, 480 * 360 * 4);
        assert_eq!(report.steps_executed, 10);
        assert!(
            report.non_white_pixels >= 1600,
            "expected 40x40 red SVG sprite pixels, found {}",
            report.non_white_pixels
        );
        assert!(report.saved_sb3_bytes > 100);
        assert_eq!(report.target_count, 2);

        // Also verify saving and reloading a computational project through rw-host-core.
        let mut rt = DesktopNativeRuntime::new_headless().expect("create runtime");
        let math_sb3 = build_movement_and_math_sb3(5);
        rt.load_sb3_bytes(&math_sb3).expect("load math sb3");
        let saved = rt.save_sb3_bytes().expect("save_sb3_bytes");
        let parsed = Sb3Project::from_zip_bytes(&saved).expect("parse saved sb3");
        assert!(parsed.project_json.get("targets").is_some());
    }

    #[test]
    fn built_in_smoke_checks_assets_monitors_audio_and_stop() {
        let report = run_smoke_sb3(None, false).expect("run built-in smoke project");
        assert_eq!(
            report.sound_frames,
            crate::native_smoke_fixture::SOUND_FRAMES as usize
        );
        assert!(report.nonzero_mix_samples > 0);
        assert_eq!(report.monitor_count, 1);
        assert!(report.costume_bytes > 0);
        assert!(report.stopped);
    }

    #[test]
    fn costume_edits_update_the_stage_and_saved_assets() {
        let mut rt = DesktopNativeRuntime::new_headless().unwrap();
        rt.load_sb3_bytes(&crate::native_smoke_fixture::build().unwrap())
            .unwrap();
        let target =
            rt.with_state_mut(|state| state.vm.get_target(Some("PenBot")).unwrap().unwrap());
        let url = rt.with_state_mut(|state| {
            state.vm.eval_json(
                "globalThis.__rw_encode_png_data_url(new Uint8Array(16 * 16 * 4).fill(255).map((v,i) => i % 4 === 1 ? 0 : v), 16, 16)"
            ).unwrap()
        });
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="20" height="16"><rect width="20" height="16" fill="#00ff00"/></svg>"##;

        for (method, args, format, color) in [
            (
                "updateBitmap",
                json!([0, url, 6, 4, 2, target.id]),
                "png",
                [255, 0, 255, 255],
            ),
            (
                "updateSvg",
                json!([0, svg, 6, 4, target.id]),
                "svg",
                [0, 255, 0, 255],
            ),
        ] {
            rt.send(Command::Raw {
                method: method.into(),
                args_json: args.to_string(),
            });
            let (_, _, rgba) = rt.render_stage_rgba();
            assert!(rgba.chunks_exact(4).any(|pixel| pixel == color));

            let saved = Sb3Project::from_zip_bytes(&rt.save_sb3_bytes().unwrap()).unwrap();
            let costume = &saved.project_json["targets"][1]["costumes"][0];
            assert_ne!(costume["assetId"], target.costumes[0].asset_id);
            assert_eq!(costume["dataFormat"], format);
            assert_eq!(costume["rotationCenterX"], 6);
            assert_eq!(costume["rotationCenterY"], 4);
            let bytes = &saved.assets[costume["md5ext"].as_str().unwrap()];
            if format == "svg" {
                assert_eq!(bytes, svg.as_bytes());
                assert_eq!(costume["bitmapResolution"], 1);
            } else {
                assert!(bytes.starts_with(b"\x89PNG"));
                assert_eq!(costume["bitmapResolution"], 2);
            }
        }
        assert!(
            rt.poll()
                .iter()
                .all(|event| !matches!(event, Event::Error { .. }))
        );
    }

    #[test]
    fn sound_editor_previews_original_and_edited_pcm_and_saves_the_edit() {
        let (mut rt, handle) = DesktopNativeRuntime::new_shared(false).unwrap();
        rt.load_sb3_bytes(&crate::native_smoke_fixture::build().unwrap())
            .unwrap();
        let target =
            rt.with_state_mut(|state| state.vm.get_target(Some("PenBot")).unwrap().unwrap());
        let get_buffer = |rt: &mut DesktopNativeRuntime| {
            rt.send(Command::Raw {
                method: "getSoundBuffer".into(),
                args_json: json!([0, target.id]).to_string(),
            });
            rt.poll()
                .into_iter()
                .find_map(|event| match event {
                    Event::SoundData { samples, rate, .. } => {
                        Some(rw_sound::audio::AudioBuffer::new(samples, rate))
                    }
                    Event::Error { message, .. } => panic!("{message}"),
                    _ => None,
                })
                .unwrap()
        };
        let mut player = rw_sound::player::Player::default();
        let preview_handle = handle.clone();
        player.set_native_preview(move |samples, rate| {
            preview_handle.play_editor_preview(samples, rate)
        });
        let mut mix = [0.0; 256];
        let render = |mix: &mut [f32]| {
            handle.with_state_mut(|state| state.vm.audio_engine_mut().render_frames(mix));
        };
        player.play(&get_buffer(&mut rt), 0.0, 1.0);
        render(&mut mix);
        assert!(mix.iter().any(|sample| sample.abs() > 0.001));
        player.stop();
        render(&mut mix);
        assert!(mix.iter().all(|sample| *sample == 0.0));

        let samples = vec![0.0; 128]
            .into_iter()
            .chain(vec![0.5; 128])
            .collect::<Vec<_>>();
        rt.send(Command::Raw {
            method: "updateSoundBuffer".into(),
            args_json: json!([0, {"sampleRate": 44100, "channels": [samples]}, target.id])
                .to_string(),
        });
        let edited = get_buffer(&mut rt);
        assert_eq!(edited.samples, samples);
        assert_eq!(edited.sample_rate, 44_100);
        player.play(&edited, 0.5, 1.0);
        render(&mut mix);
        assert!(mix.first().is_some_and(|sample| *sample > 0.1));

        let saved_bytes = rt.save_sb3_bytes().unwrap();
        let saved = Sb3Project::from_zip_bytes(&saved_bytes).unwrap();
        let sound = &saved.project_json["targets"][1]["sounds"][0];
        assert_ne!(sound["assetId"], target.sounds[0].asset_id);
        assert_eq!(sound["rate"], 44_100);
        assert_eq!(sound["sampleCount"], samples.len());
        let bytes = &saved.assets[sound["md5ext"].as_str().unwrap()];
        assert!(bytes.starts_with(b"RIFF"));

        player.stop();
        rt.load_sb3_bytes(&saved_bytes).unwrap();
        rt.send(Command::Raw {
            method: "getSoundBuffer".into(),
            args_json: r#"[0,"PenBot"]"#.into(),
        });
        assert!(rt.poll().iter().any(|event| matches!(
            event,
            Event::SoundData { samples, rate: 44_100, .. }
                if samples.len() == 256 && (samples[128] - 0.5).abs() < 0.001
        )));
    }

    #[test]
    fn native_layout_composites_stage_texture_and_monitor_shapes() {
        let (mut rt, handle) = DesktopNativeRuntime::new_shared(false).unwrap();
        rt.load_sb3_bytes(&crate::native_smoke_fixture::build().unwrap())
            .unwrap();
        handle.tick_frame(Instant::now()); // The project is idle.
        let events = rt.poll();
        let monitor = events
            .iter()
            .rev()
            .find_map(|event| match event {
                Event::MonitorsUpdate { monitors_json } => {
                    serde_json::from_str::<Vec<Value>>(monitors_json)
                        .ok()?
                        .pop()
                }
                _ => None,
            })
            .expect("idle step updates monitors");
        assert_eq!(monitor["value"], 42);
        assert_eq!(monitor["x"], 5);

        let ctx = egui::Context::default();
        rw_theme::Theme::default().install(&ctx);
        let mut presenter = DesktopStagePresenter::new(None);
        let stage_rect =
            egui::Rect::from_min_size(egui::pos2(800.0, 90.0), egui::vec2(240.0, 180.0));
        let mut stage_texture = None;
        let mut output = ctx.run_ui(egui::RawInput::default(), |ui| {
            let texture = presenter
                .prepare_stage_texture(ui.ctx(), &handle, stage_rect)
                .unwrap();
            assert!(matches!(texture, egui::TextureId::Managed(_)));
            stage_texture = Some(texture);
            let shapes = handle.show_monitors(ui, stage_rect);
            assert!(!shapes.is_empty());
            let egui::Shape::Rect(monitor) = &shapes[0] else {
                panic!("monitor should start with a background rectangle");
            };
            assert_eq!(monitor.rect.min, egui::pos2(802.5, 92.5));
        });
        let uploaded_stage =
            stage_texture.is_some_and(|id| output.textures_delta.set.contains_key(&id));
        // There is no graphics backend to consume the uploads in this headless test.
        output.textures_delta.clear();
        assert!(uploaded_stage);
    }

    #[test]
    fn native_monitor_commands_update_values_geometry_and_modes_in_the_saved_project() {
        let mut fixture =
            Sb3Project::from_zip_bytes(&crate::native_smoke_fixture::build().unwrap()).unwrap();
        fixture.project_json["targets"][1]["lists"] = json!({"items": ["items", ["one", "two"]]});
        fixture.project_json["monitors"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": "items", "opcode": "data_listcontents", "mode": "list",
                "spriteName": "PenBot", "params": {"LIST": "items"}, "visible": true,
                "value": [], "x": 20, "y": 40, "width": 110, "height": 200
            }));
        let mut rt = DesktopNativeRuntime::new_headless().unwrap();
        rt.load_sb3_bytes(&fixture.to_zip_bytes().unwrap()).unwrap();
        rt.step_frame().unwrap();
        rt.poll();

        for (method, args) in [
            (
                "updateStageMonitor",
                json!(["score", {"mode": "slider", "sliderMin": -5, "sliderMax": 50, "isDiscrete": false}]),
            ),
            ("setStageMonitorValue", json!(["score", 12.75])),
            ("updateStageMonitor", json!(["score", {"x": 42, "y": 18}])),
            (
                "editStageMonitorList",
                json!(["items", "replace", 1, "second"]),
            ),
            (
                "editStageMonitorList",
                json!(["items", "insert", 2, "third"]),
            ),
            ("editStageMonitorList", json!(["items", "remove", 0, ""])),
            (
                "updateStageMonitor",
                json!(["items", {"width": 150, "height": 135}]),
            ),
        ] {
            rt.send(Command::Raw {
                method: method.into(),
                args_json: args.to_string(),
            });
        }
        rt.step_frame().unwrap();
        let events = rt.poll();
        assert!(
            events
                .iter()
                .all(|event| !matches!(event, Event::Error { .. })),
            "{events:?}"
        );
        assert!(
            events
                .iter()
                .any(|event| matches!(event, Event::ProjectChanged))
        );
        assert!(events.iter().any(|event| {
            let Event::MonitorsUpdate { monitors_json } = event else {
                return false;
            };
            let monitors = serde_json::from_str::<Vec<Value>>(monitors_json).unwrap();
            monitors
                .iter()
                .any(|monitor| monitor["id"] == "score" && monitor["value"] == 12.75)
                && monitors.iter().any(|monitor| {
                    monitor["id"] == "items" && monitor["value"] == json!(["second", "third"])
                })
        }));
        rt.send(Command::Raw {
            method: "updateStageMonitor".into(),
            args_json: json!(["items", {"visible": false}]).to_string(),
        });

        let saved = Sb3Project::from_zip_bytes(&rt.save_sb3_bytes().unwrap()).unwrap();
        let project = saved.project_json;
        let score = &project["monitors"][0];
        assert_eq!(score["mode"], "slider");
        assert_eq!(score["x"], 42);
        assert_eq!(score["y"], 18);
        assert_eq!(score["sliderMin"], -5);
        assert_eq!(score["sliderMax"], 50);
        assert_eq!(score["isDiscrete"], false);
        let items = &project["monitors"][1];
        assert_eq!(items["width"], 150);
        assert_eq!(items["height"], 135);
        assert_eq!(items["visible"], false);
        assert_eq!(project["targets"][0]["variables"]["score"][1], 12.75);
        assert_eq!(
            project["targets"][1]["lists"]["items"][1],
            json!(["second", "third"])
        );
    }

    #[test]
    fn dragging_the_monitor_slider_and_header_does_not_click_the_stage() {
        let (mut rt, handle) = DesktopNativeRuntime::new_shared(false).unwrap();
        rt.load_sb3_bytes(&crate::native_smoke_fixture::build().unwrap())
            .unwrap();
        rt.send(Command::Raw {
            method: "updateStageMonitor".into(),
            args_json: r#"["score",{"mode":"slider"}]"#.into(),
        });
        rt.step_frame().unwrap();
        rt.poll();

        let stage = egui::Rect::from_min_size(egui::pos2(80.0, 60.0), egui::vec2(480.0, 360.0));
        rt.set_stage_rect(Some([80.0, 60.0, 480.0, 360.0]));
        let ctx = egui::Context::default();
        rw_theme::Theme::default().install(&ctx);
        let frame = |events| {
            let mut output = ctx.run_ui(
                egui::RawInput {
                    events,
                    ..Default::default()
                },
                |ui| {
                    handle.forward_egui_input(ui.ctx());
                    let _ = handle.show_monitors(ui, stage);
                },
            );
            output.textures_delta.clear();
        };
        let bounds =
            || handle.with_state_mut(|state| state.monitor_layout.get_monitor("score").unwrap());
        let button = |pos, pressed| egui::Event::PointerButton {
            pos,
            pressed,
            button: egui::PointerButton::Primary,
            modifiers: egui::Modifiers::NONE,
        };

        frame(vec![]);
        let original = bounds();
        let slider_start = stage.min
            + egui::vec2(
                (original.x + original.width * 0.5) as f32,
                (original.y + original.height - 12.0) as f32,
            );
        let slider_end = slider_start + egui::vec2(original.width as f32 * 0.3, 0.0);
        frame(vec![egui::Event::PointerMoved(slider_start)]);
        frame(vec![button(slider_start, true)]);
        assert!(!rt.with_state(|state| state.pointer_down_on_stage));
        frame(vec![egui::Event::PointerMoved(slider_end)]);
        frame(vec![button(slider_end, false)]);
        let score = rt.with_state_mut(|state| state.vm.get_variable(None, "score").unwrap());
        assert!(score.as_f64().unwrap() > 60.0, "got slider value {score}");

        let header = stage.min + egui::vec2((original.x + 10.0) as f32, (original.y + 10.0) as f32);
        let destination = header + egui::vec2(70.0, 50.0);
        frame(vec![egui::Event::PointerMoved(header)]);
        frame(vec![button(header, true)]);
        assert!(!rt.with_state(|state| state.pointer_down_on_stage));
        frame(vec![egui::Event::PointerMoved(destination)]);
        frame(vec![button(destination, false)]);
        rt.step_frame().unwrap();
        rt.poll();
        frame(vec![]);
        let moved = bounds();
        assert_eq!((moved.x, moved.y), (original.x + 70.0, original.y + 50.0));
    }

    #[test]
    fn default_project_uses_localized_turbowarp_names_and_assets() {
        // lib/shared-messages.js:4-18 and @turbowarp/scratch-l10n
        // (scratch-gui package-lock.json:2255-2257), locales/editor-msgs.js:29969,30037-30039.
        let _locale = rw_i18n::test_util::locale_guard("en");
        for (code, sprite, backdrop, costume, variable) in [
            ("en", "Sprite1", "backdrop1", "costume1", "my variable"),
            ("ja", "スプライト1", "背景1", "コスチューム1", "変数"),
        ] {
            assert!(rw_i18n::init_locale_code(code));
            let bytes = default_project_sb3().unwrap();
            let project = Sb3Project::from_zip_bytes(&bytes).unwrap();
            let targets = &project.project_json["targets"];
            assert_eq!(targets[0]["name"], "Stage"); // lib/default-project/project-data.js:28.
            assert_eq!(targets[0]["costumes"][0]["name"], backdrop);
            assert_eq!(targets[1]["name"], sprite);
            assert_eq!(targets[1]["costumes"][0]["name"], costume);
            assert_eq!(
                targets[0]["variables"]["`jEk@4|i[#Fk?(8x)AV.-my variable"][0],
                variable
            );
            for target in targets.as_array().unwrap() {
                let costume = &target["costumes"][0];
                assert!(
                    project
                        .assets
                        .contains_key(costume["md5ext"].as_str().unwrap())
                );
            }
        }
    }

    #[test]
    fn smart_save_keeps_associated_path_and_new_project_clears_it() {
        let path =
            std::env::temp_dir().join(format!("rustwarp-smart-save-{}.sb3", std::process::id()));
        std::fs::write(&path, crate::native_smoke_fixture::build().unwrap()).unwrap();
        let (mut rt, handle) = DesktopNativeRuntime::new_shared(false).unwrap();
        rt.load_sb3_file(&path).unwrap();
        rt.send(Command::Raw {
            method: "tw.smartSave".into(),
            args_json: "[]".into(),
        });
        handle.tick_frame(Instant::now());
        assert!(
            rt.poll()
                .iter()
                .any(|event| matches!(event, Event::ProjectSaved { .. }))
        );
        let saved = Sb3Project::from_zip_bytes(&std::fs::read(&path).unwrap()).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert!(saved.assets.keys().any(|name| name.ends_with(".wav")));
        assert!(saved.assets.keys().any(|name| name.ends_with(".png")));

        handle.load_default_project().unwrap();
        assert!(rt.poll().iter().any(|event| matches!(
            event,
            Event::FileSystemAccessChanged {
                handle_name: None,
                ..
            }
        )));
        assert!(rt.with_state(|state| state.current_file_path.is_none()));
    }

    #[test]
    fn keyboard_and_pointer_events_forward_to_v8_vm() {
        let mut rt = DesktopNativeRuntime::new_headless().expect("create runtime");
        rt.load_sb3_bytes(&build_keyboard_test_sb3())
            .expect("load keyboard sb3");
        let _ = rt.poll();

        rt.post_key(" ", true);
        rt.step_frame().expect("step after key down");
        rt.post_key(" ", false);
        rt.step_frame().expect("step after key up");

        // Forward pointer down/move/up in stage coordinates (top-left origin 480x360).
        rt.post_pointer(240.0, 180.0, Some(true), 480.0, 360.0);
        rt.post_pointer(260.0, 160.0, None, 480.0, 360.0);
        rt.post_pointer(260.0, 160.0, Some(false), 480.0, 360.0);
        rt.step_frame().expect("step after pointer");

        let presses = rt.with_state_mut(|st| st.vm.get_variable(None, "presses").unwrap());
        assert_eq!(presses, json!(1));
        let cat = rt.with_state_mut(|st| st.vm.get_target(Some("Cat")).unwrap().unwrap());
        assert_eq!(cat.x, 10.0);
    }

    #[test]
    fn desktop_loads_builtin_extensions_and_rejects_custom_extensions() {
        let mut rt = DesktopNativeRuntime::new_headless().expect("create runtime");

        // All 6 built-in native software extensions are pre-registered as trusted.
        for ext in BuiltinExtensionId::ALL {
            assert_eq!(
                rt.evaluate_security_capability(&SecurityCapability::LoadExtension {
                    url: ext.as_scratch_id().to_owned(),
                }),
                SecurityDecision::Allow
            );
        }

        // Official TurboWarp gallery URL is automatically allowed.
        assert_eq!(
            rt.evaluate_security_capability(&SecurityCapability::LoadExtension {
                url: "https://extensions.turbowarp.org/fetch.js".into(),
            }),
            SecurityDecision::Allow
        );

        rt.send(Command::Raw {
            method: "extensionManager.loadExtensionURL".into(),
            args_json: json!(["pen"]).to_string(),
        });
        assert_eq!(
            rt.with_state_mut(|st| st
                .vm
                .eval_json("vm.extensionManager.isExtensionLoaded('pen')")
                .unwrap()),
            true
        );
        rt.send(Command::Raw {
            method: "extensionManager.loadExtensionURL".into(),
            args_json: json!(["https://example.com/custom-ext.js"]).to_string(),
        });
        assert!(rt.poll().iter().any(|event| matches!(event, Event::ExtensionLoadError { message } if message.contains("unavailable"))));
    }

    #[test]
    fn restore_points_monitor_layout_and_startup_raw_commands_succeed_cleanly() {
        let mut rt = DesktopNativeRuntime::new_headless().expect("create runtime");
        rt.load_sb3_bytes(&build_svg_sprite_sb3())
            .expect("load svg sprite sb3");
        let _ = rt.poll();

        // Startup UI commands sent by RustWarpApp must never emit error events.
        for (method, args) in [
            ("tw.setLocale", r#"["en",{}]"#),
            ("tw.setInEditor", "[true]"),
            ("tw.syncRoute", "[false,false]"),
            ("setEditorDragStyle", "[true]"),
            ("setPaintEyedropper", "[false]"),
        ] {
            rt.send(Command::Raw {
                method: method.into(),
                args_json: args.into(),
            });
        }
        let startup_events = rt.poll();
        assert!(
            !startup_events.iter().any(|e| matches!(e, Event::Error { .. })),
            "startup UI commands must not emit errors: {startup_events:?}"
        );

        // SetStageSize updates MonitorLayout bounds.
        rt.send(Command::SetStageSize {
            width: 640,
            height: 360,
        });
        let _ = rt.poll();
        rt.with_state_mut(|st| {
            assert_eq!(st.monitor_layout.stage_size(), (640.0, 360.0));
            let rect = st.monitor_layout.place_and_add_monitor("score", (100.0, 24.0));
            assert_eq!(rect, MonitorRect::new(5.0, 5.0, 100.0, 24.0));
        });

        // Create and list restore points via rw-host-core's RestorePointManager.
        rt.send(Command::Raw {
            method: "restorePoints.create".into(),
            args_json: "[]".into(),
        });
        let rp_events = rt.poll();
        assert!(
            rp_events.iter().any(
                |e| matches!(e, Event::RestorePointsUpdated { points, .. } if points.len() == 1)
            ),
            "expected RestorePointsUpdated with 1 point, got {rp_events:?}"
        );
    }

    fn temp_data_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "rustwarp_native_host_{label}_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn runtime_with_data_dir(label: &str) -> (DesktopNativeRuntime, PathBuf) {
        let dir = temp_data_dir(label);
        let state = DesktopRuntimeState::new(false, false, Some(dir.clone())).unwrap();
        (
            DesktopNativeRuntime {
                inner: Rc::new(RefCell::new(state)),
            },
            dir,
        )
    }

    #[test]
    fn restore_points_persist_across_runtime_restarts() {
        let (mut rt, dir) = runtime_with_data_dir("persist");
        rt.load_sb3_bytes(&build_svg_sprite_sb3()).unwrap();
        let _ = rt.poll();

        rt.send(Command::Raw {
            method: "restorePoints.create".into(),
            args_json: "[]".into(),
        });
        let events = rt.poll();
        let point_id = events
            .iter()
            .find_map(|event| match event {
                Event::RestorePointsUpdated { points, interval_minutes, .. } => {
                    assert_eq!(*interval_minutes, 5);
                    points.first().map(|point| point.id)
                }
                _ => None,
            })
            .expect("manual restore point created");
        assert!(
            events
                .iter()
                .any(|event| matches!(event, Event::RestorePointStatus { status } if status == "success"))
        );

        // Thumbnail was captured from the live stage and persisted next to the archive.
        rt.send(Command::Raw {
            method: "restorePoints.getThumbnail".into(),
            args_json: serde_json::json!([point_id]).to_string(),
        });
        let thumb_events = rt.poll();
        assert!(
            thumb_events.iter().any(|event| matches!(event, Event::RestorePointThumbnail { png: Some(png), .. } if !png.is_empty())),
            "expected PNG thumbnail, got {thumb_events:?}"
        );
        drop(rt);

        // Simulate a fresh launch: metadata, archive and thumbnail are read from app data.
        let state = DesktopRuntimeState::new(false, false, Some(dir.clone())).unwrap();
        let mut restarted = DesktopNativeRuntime {
            inner: Rc::new(RefCell::new(state)),
        };
        restarted.send(Command::Raw {
            method: "restorePoints.list".into(),
            args_json: "[]".into(),
        });
        let list_events = restarted.poll();
        assert!(
            list_events.iter().any(
                |event| matches!(event, Event::RestorePointsUpdated { points, .. } if points.len() == 1 && points[0].id == point_id)
            ),
            "restore point must survive a restart: {list_events:?}"
        );
        restarted.send(Command::Raw {
            method: "restorePoints.load".into(),
            args_json: serde_json::json!([point_id]).to_string(),
        });
        let load_events = restarted.poll();
        assert!(
            load_events.iter().any(|event| matches!(event, Event::ProjectLoaded)),
            "loading a persisted restore point must reload the project: {load_events:?}"
        );

        restarted.send(Command::Raw {
            method: "restorePoints.deleteAll".into(),
            args_json: "[]".into(),
        });
        let _ = restarted.poll();
        assert!(!native_settings::restore_store_dir(&dir).join("archives").exists()
            || std::fs::read_dir(native_settings::restore_store_dir(&dir).join("archives"))
                .unwrap()
                .count()
                == 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn automatic_restore_points_follow_the_interval_and_edit_flag() {
        let mut state = DesktopRuntimeState::new(false, false, None).unwrap();
        state.load_sb3_bytes(&build_svg_sprite_sb3()).unwrap();
        let _ = state.poll_events();

        state.restore.set_interval_ms(1);
        state
            .restore
            .set_auto_save_baseline(DesktopRuntimeState::now_unix_ms().saturating_sub(10));

        // No edits since the last restore: the interval advances without a snapshot.
        state.maybe_auto_restore();
        assert!(state.restore.is_empty());

        state.project_changed_since_restore = true;
        state
            .restore
            .set_auto_save_baseline(DesktopRuntimeState::now_unix_ms().saturating_sub(10));
        state.maybe_auto_restore();
        assert_eq!(state.restore.len(), 1);
        assert_eq!(
            state.restore.manager().list_newest_first()[0].kind,
            RestorePointKind::Automatic
        );

        // Creating an automatic point clears the changed flag, so a second interval without an
        // edit stays quiet.
        state
            .restore
            .set_auto_save_baseline(DesktopRuntimeState::now_unix_ms().saturating_sub(10));
        state.maybe_auto_restore();
        assert_eq!(state.restore.len(), 1);
    }

    #[test]
    fn remote_project_metadata_and_id_feed_the_cloud_badge_and_window_title() {
        let mut state = DesktopRuntimeState::new(false, false, None).unwrap();
        let project = RemoteProject {
            bytes: build_svg_sprite_sb3(),
            metadata: RemoteProjectMetadata {
                title: Some("Remote Game".into()),
                project_id: "123".into(),
                author_username: Some("Scratcher".into()),
                author_id: Some("42".into()),
                author_thumbnail: Some("https://trampoline.turbowarp.org/avatars/42".into()),
                instructions: "Instructions".into(),
                credits: "Credits".into(),
                project_token: Some("token".into()),
            },
        };
        state.apply_remote_project(project);
        assert_eq!(state.project_title, "Remote Game");
        assert_eq!(state.project_id.as_deref(), Some("123"));
        assert_eq!(
            state.cloud_host().as_deref(),
            Some(native_cloud::DEFAULT_CLOUD_HOST)
        );

        let events = state.poll_events();
        let metadata = events
            .iter()
            .rev()
            .find_map(|event| match event {
                Event::ProjectMetadata {
                    title,
                    project_id,
                    author_username,
                    instructions,
                    credits,
                    ..
                } => Some((
                    title.clone(),
                    project_id.clone(),
                    author_username.clone(),
                    instructions.clone(),
                    credits.clone(),
                )),
                _ => None,
            })
            .expect("project metadata event");
        assert_eq!(metadata.0, "Remote Game");
        assert_eq!(metadata.1.as_deref(), Some("123"));
        assert_eq!(metadata.2.as_deref(), Some("Scratcher"));
        assert_eq!(metadata.3, "Instructions");
        assert_eq!(metadata.4, "Credits");
        assert!(
            events.iter().any(|event| matches!(event, Event::CloudVariablesChanged { available: Some(true), cloud_host: Some(host), .. } if host == native_cloud::DEFAULT_CLOUD_HOST)),
            "cloud availability must update for a project with an id: {events:?}"
        );
    }

    #[test]
    fn username_rules_and_cloud_toggle_persist_in_settings() {
        let (mut rt, dir) = runtime_with_data_dir("settings");
        rt.with_state_mut(|state| {
            state.set_username("bad name", true);
        });
        let events = rt.poll();
        assert!(events.iter().any(|event| matches!(event, Event::Error { message, .. } if message == "Invalid username")));

        rt.with_state_mut(|state| {
            state.set_username("player1234", true);
            assert!(state.cloud.enabled);
            state.set_cloud_enabled(true, true);
        });
        let events = rt.poll();
        assert!(events.iter().any(|event| matches!(event, Event::UsernameChanged { username } if username == "player1234")));

        let settings = NativeSettings::load(Some(&dir));
        assert_eq!(settings.username(), Some("player1234"));
        assert_eq!(settings.cloud_enabled, Some(true));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// `reference/scratch-vm/src/engine/runtime.js:2872-2926`
    /// (`findProjectOptionsComment` / `parseProjectOptions`): a Stage comment whose
    /// last `_twconfig_` line carries settings is applied by `installTargets`.
    #[test]
    fn stored_twconfig_is_applied_when_a_project_loads() {
        let mut rt = DesktopNativeRuntime::new_headless().unwrap();
        rt.load_sb3_bytes(&rw_native_runtime::sb3::build_stored_settings_sb3(
            r#"{"framerate":45,"interpolation":true,"turbo":true,"hq":true,"width":640,"height":360,"runtimeOptions":{"maxClones":Infinity,"miscLimits":false,"fencing":false}}"#,
        ))
        .unwrap();
        let events = rt.poll();
        assert!(
            events
                .iter()
                .any(|event| matches!(event, Event::ProjectLoaded)),
            "project must load: {events:?}"
        );

        // The VM's own state is what the rest of the editor reads.
        rt.with_state_mut(|state| {
            let snapshot = state
                .vm
                .eval_json(
                    "({framerate: vm.runtime.frameLoop.framerate, \
                      interpolation: vm.runtime.interpolationEnabled, \
                      turbo: vm.runtime.turboMode, \
                      hq: vm.runtime.renderer.useHighQualityRender, \
                      width: vm.runtime.stageWidth, height: vm.runtime.stageHeight, \
                      options: vm.runtime.runtimeOptions})",
                )
                .unwrap();
            // `serde_json` may hold an integral JSON number as any number type, so compare
            // through `as_f64` rather than a `f64` literal.
            assert_eq!(snapshot["framerate"].as_f64(), Some(45.0), "{snapshot}");
            assert_eq!(snapshot["interpolation"], true, "{snapshot}");
            assert_eq!(snapshot["turbo"], true, "{snapshot}");
            assert_eq!(snapshot["hq"], true, "{snapshot}");
            assert_eq!(snapshot["width"].as_f64(), Some(640.0), "{snapshot}");
            assert_eq!(snapshot["height"].as_f64(), Some(360.0), "{snapshot}");
            assert_eq!(snapshot["options"]["miscLimits"], false, "{snapshot}");
            assert_eq!(snapshot["options"]["fencing"], false, "{snapshot}");
            // `JSON.stringify` cannot represent `Infinity`, so the eval above reports it as
            // `null`; the stored text is asserted to keep `Infinity` in the next test.
            assert!(snapshot["options"]["maxClones"].is_null(), "{snapshot}");
        });
        let framerate = events.iter().find_map(|event| match event {
            Event::FramerateChanged { fps } => Some(*fps),
            _ => None,
        });
        assert_eq!(framerate, Some(45.0));
        assert!(events.iter().any(|event| matches!(
            event,
            Event::StageSizeChanged {
                width: 640,
                height: 360
            }
        )));
        assert!(
            !events.iter().any(|e| matches!(e, Event::Error { .. })),
            "{events:?}"
        );
    }

    /// A project's stored framerate must also refresh the sequencer's work budget.
    /// The native shell owns the tick loop, so `tw-frame-loop.js:97-108`
    /// (`currentStepTime = 1000 / framerate`) has no other place to run.
    #[test]
    fn native_honours_the_stored_framerate_work_budget() {
        let mut rt = DesktopNativeRuntime::new_headless().unwrap();
        rt.send(Command::SetFramerate { fps: 60 });
        let _ = rt.poll();
        rt.load_sb3_bytes(&rw_native_runtime::sb3::build_stored_settings_sb3(
            r#"{"framerate":20}"#,
        ))
        .unwrap();
        let events = rt.poll();

        rt.with_state_mut(|state| {
            let step_time = state.vm.eval_json("vm.runtime.currentStepTime").unwrap();
            assert_eq!(step_time.as_f64(), Some(50.0), "1000 / 20 FPS");
            let framerate = state
                .vm
                .eval_json("vm.runtime.frameLoop.framerate")
                .unwrap();
            assert_eq!(framerate.as_f64(), Some(20.0));
        });
        assert!(
            !events.iter().any(|e| matches!(e, Event::Error { .. })),
            "{events:?}"
        );
    }

    /// `reference/scratch-vm/src/engine/runtime.js:2956-2975`: the desktop window's
    /// Advanced Settings button must reach scratch-vm's `storeProjectOptions`
    /// (`components/tw-settings-modal/settings-modal.jsx:383-412`).
    #[test]
    fn native_store_project_options_writes_the_stage_comment_and_saves_it() {
        let mut rt = DesktopNativeRuntime::new_headless().unwrap();
        rt.load_sb3_bytes(&build_svg_sprite_sb3()).unwrap();
        let _ = rt.poll();

        rt.send(Command::SetFramerate { fps: 60 });
        rt.send(Command::Raw {
            method: "storeProjectOptions".into(),
            args_json: "[]".into(),
        });

        // Writing the comment marks the project changed, exactly like a user edit.
        let events = rt.poll();
        assert!(
            !events.iter().any(|e| matches!(e, Event::Error { .. })),
            "{events:?}"
        );
        assert!(
            events
                .iter()
                .any(|event| matches!(event, Event::ProjectChanged)),
            "storeProjectOptions must emit PROJECT_CHANGED: {events:?}"
        );

        let comment_text = rt
            .with_state_mut(|state| {
                state
                    .vm
                    .eval_json(
                        "Object.values(vm.runtime.getTargetForStage().comments ?? {})[0]?.text ?? null",
                    )
                    .unwrap()
            })
            .as_str()
            .expect("Stage _twconfig_ comment")
            .to_owned();
        assert!(
            comment_text.contains(r#""framerate":60"#),
            "stored framerate: {comment_text}"
        );
        assert!(
            comment_text.ends_with(" // _twconfig_"),
            "marker (`runtime.js:59`, `2962`): {comment_text}"
        );
        assert!(
            comment_text.starts_with(concat!(
                "Configuration for https://turbowarp.org/\n",
                "You can move, resize, and minimize this comment, but don't edit it by hand. ",
                "This comment can be deleted to remove the stored settings.\n"
            )),
            "stored comment header (`runtime.js:2962`): {comment_text}"
        );

        // The comment is part of the saved `.sb3`, so TurboWarp reads it back.
        let saved = rt.save_sb3_bytes().unwrap();
        let parsed = Sb3Project::from_zip_bytes(&saved).unwrap();
        let saved_text = parsed.project_json["targets"][0]["comments"]
            .as_object()
            .and_then(|comments| {
                comments
                    .values()
                    .find_map(|comment| comment["text"].as_str().map(str::to_owned))
            })
            .expect("saved project carries the Stage comment");
        assert!(saved_text.contains(r#""framerate":60"#), "{saved_text}");
        assert!(saved_text.ends_with(" // _twconfig_"), "{saved_text}");
    }
}
