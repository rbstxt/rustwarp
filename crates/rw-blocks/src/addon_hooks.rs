use super::*;
use rw_addons::{
    Addons, SettingsStore,
    blocks::{BlockAddons, BlockChoice, ChoicePart, FindItem, FindKind, Location, Procedure},
};

impl Editor {
    pub(crate) fn refresh_addon_options(&mut self, ui: &egui::Ui, categories: Rect, flyout: Rect) {
        let settings = Addons::settings_for(ui.ctx());
        let changed = match (&self.addon_settings, &settings) {
            (Some(old), Some(new)) => !Arc::ptr_eq(old, new),
            (None, None) => false,
            _ => true,
        };
        if changed {
            self.layout_dirty = true;
            self.flyout_dirty = true;
        }
        self.addon_settings = settings;
        self.options.clone_from(&self.base_options);
        let Some(settings) = self.addon_settings.as_deref() else {
            self.zoom_speed_multiplier = 1.0;
            self.zoom_controls_alpha = 1.0;
            self.flyout_progress = 1.0;
            self.hide_flyout_active = false;
            return;
        };
        let rtl = rw_i18n::is_rtl();
        let dt = ui.input(|i| i.stable_dt).clamp(0.0, 0.1);

        if let Some(zoom) = settings.custom_zoom() {
            // scratch-gui/src/addons/addons/custom-zoom/userscript.js:21-24
            self.options.min_zoom = zoom.min;
            self.options.max_zoom = zoom.max;
            self.options.start_zoom = zoom.start;
            self.options.zoom_step = 1.0 + (DEFAULT_ZOOM_STEP - 1.0) * zoom.speed_multiplier;
            self.zoom_speed_multiplier = zoom.speed_multiplier;
            if !self.zoom_initialized {
                self.zoom = zoom.start;
                self.zoom_initialized = true;
            }
            let corner = if rtl {
                ui.max_rect().left_bottom()
            } else {
                ui.max_rect().right_bottom()
            };
            let target_alpha = if !zoom.autohide
                || ui
                    .ctx()
                    .pointer_hover_pos()
                    .is_some_and(|pointer| pointer.distance(corner) < 180.0)
            {
                1.0
            } else {
                0.0
            };
            if zoom.speed_secs <= 0.001 {
                self.zoom_controls_alpha = target_alpha;
            } else if (self.zoom_controls_alpha - target_alpha).abs() > 0.005 {
                let step = dt / zoom.speed_secs;
                if self.zoom_controls_alpha < target_alpha {
                    self.zoom_controls_alpha = (self.zoom_controls_alpha + step).min(target_alpha);
                } else {
                    self.zoom_controls_alpha = (self.zoom_controls_alpha - step).max(target_alpha);
                }
                ui.ctx().request_repaint();
            } else {
                self.zoom_controls_alpha = target_alpha;
            }
            self.options.show_zoom_controls &= self.zoom_controls_alpha > 0.01;
        } else {
            self.zoom_speed_multiplier = 1.0;
            self.zoom_controls_alpha = 1.0;
            self.zoom_initialized = false;
        }
        self.zoom = self.zoom.clamp(self.min_zoom(), self.max_zoom());

        if !settings.enabled("hide-flyout") {
            self.hide_flyout_active = false;
            self.flyout_lock = None;
            self.flyout_progress = 1.0;
            self.flyout_close_on_release = false;
            return;
        }
        self.hide_flyout_active = true;
        let mode = settings.string_setting("hide-flyout", "toggle");
        let mut locked = *self
            .flyout_lock
            .get_or_insert_with(|| settings.bool_setting("hide-flyout", "lockLoad"));
        let pointer = ui.ctx().pointer_hover_pos();
        let over_categories = pointer.is_some_and(|point| categories.contains(point));
        let over_flyout = pointer.is_some_and(|point| flyout.contains(point));
        let was_visible = self.flyout_visible;
        let in_categories = over_categories
            && pointer.is_some_and(|point| point.y < categories.bottom() - input::EXTENSION_HEIGHT);
        let desired_open = if self.drag.is_some() {
            if !locked && !over_flyout {
                self.flyout_close_on_release = true;
            }
            was_visible
        } else {
            let closing_from_drag = std::mem::take(&mut self.flyout_close_on_release);
            if mode == "category" {
                if in_categories && ui.input(|input| input.pointer.primary_pressed()) {
                    let clicked_cat = self.category_index_at(categories, pointer.unwrap());
                    let different_cat = clicked_cat.is_some_and(|idx| {
                        self.flyout
                            .categories
                            .get(idx)
                            .is_some_and(|cat| (cat.y * START_SCALE - self.flyout_scroll).abs() > 1.0)
                    });
                    locked = !locked || different_cat;
                }
                locked
            } else if closing_from_drag && !locked && !over_categories && !over_flyout {
                false
            } else {
                locked
                    || over_categories
                    || (over_flyout && (mode == "hover" || was_visible))
            }
        };
        self.flyout_lock = Some(locked);
        let speed_secs = match settings.string_setting("hide-flyout", "speed") {
            "none" => 0.0,
            "short" => 0.2,
            "long" => 0.5,
            _ => 0.35,
        };
        let target_progress = if desired_open { 1.0 } else { 0.0 };
        if speed_secs <= 0.001 {
            self.flyout_progress = target_progress;
        } else if (self.flyout_progress - target_progress).abs() > 0.005 {
            let step = dt / speed_secs;
            if self.flyout_progress < target_progress {
                self.flyout_progress = (self.flyout_progress + step).min(target_progress);
            } else {
                self.flyout_progress = (self.flyout_progress - step).max(target_progress);
            }
            ui.ctx().request_repaint();
        } else {
            self.flyout_progress = target_progress;
        }
        self.flyout_visible = desired_open;
        self.options.show_flyout &= self.flyout_progress > 0.01;
    }

    pub(crate) fn block_gesture(
        &mut self,
        ui: &egui::Ui,
        response: &egui::Response,
        workspace: Rect,
    ) -> bool {
        let trigger = response.clicked_by(PointerButton::Middle)
            || response.clicked_by(PointerButton::Primary)
                && ui.input(|input| input.modifiers.shift);
        if !trigger {
            return false;
        }
        let Some(settings) = self.addon_settings.as_deref() else {
            return false;
        };
        let Some(pointer) = response
            .interact_pointer_pos()
            .filter(|point| workspace.contains(*point))
        else {
            return false;
        };
        let world = self.view(workspace).world(pointer);
        let viewport = self.viewport(workspace, self.view(workspace));
        if let Some(block_id) = self.layout.hit_in(world, viewport).map(|b| b.id.clone()) {
            if settings.enabled("jump-to-def") && self.jump_to_definition_of(&block_id) {
                self.press = None;
                return true;
            }
        } else if settings.enabled("middle-click-popup") {
            self.insert_at = Some(pointer);
            self.press = None;
            return true;
        }
        false
    }

    pub(crate) fn jump_to_definition_of(&mut self, start_block_id: &str) -> bool {
        let Some(settings) = self.addon_settings.as_deref() else {
            return false;
        };
        if !settings.enabled("jump-to-def") {
            return false;
        }
        let mut cursor = Some(start_block_id);
        let parents = self.workspace.parents();
        let mut visited = BTreeSet::new();
        while let Some(id) = cursor
            && visited.insert(id)
        {
            let Some(source) = self.workspace.blocks.get(id) else {
                break;
            };
            if source.opcode == "procedures_call" {
                let code = source
                    .mutation
                    .as_ref()
                    .and_then(|mutation| mutation.attr("proccode"));
                let definitions: Vec<_> = self
                    .workspace
                    .blocks
                    .iter()
                    .filter(|(_, block)| block.opcode == "procedures_definition")
                    .filter_map(|(id, block)| {
                        let child = block.inputs.get("custom_block")?.visible()?;
                        let code = self
                            .workspace
                            .blocks
                            .get(child)?
                            .mutation
                            .as_ref()?
                            .attr("proccode")?;
                        Some(Procedure { code, block_id: id })
                    })
                    .collect();
                if let Some(def_id) = settings
                    .jump_to_definition(true, code, &definitions)
                    .map(str::to_owned)
                {
                    self.focus_block(&def_id);
                    return true;
                }
                break;
            }
            cursor = parents.get(id).map(|socket| socket.parent().as_str());
        }
        false
    }

    pub fn show_insert(
        &mut self,
        ctx: &Context,
        settings: &SettingsStore,
        tools: &mut BlockAddons,
        rt: &mut dyn Runtime,
    ) {
        if !settings.enabled("middle-click-popup") {
            tools.show_insert(ctx, settings, self.workspace_rect, &[]);
            return;
        }
        if let Some(at) = self.insert_at.take() {
            tools.open_insert(settings, at);
        }
        if !tools.needs_insert_choices(ctx) {
            return;
        }
        let mut seen = BTreeSet::new();
        let choices: Vec<_> = self
            .flyout
            .workspace
            .roots
            .iter()
            .filter_map(|id| {
                let block = self.flyout.workspace.blocks.get(id)?;
                let key = flyout_key(block);
                if !seen.insert(key.clone()) {
                    return None;
                }
                let definition = definitions::definition(&self.definitions, &block.opcode);
                let (parts, label, aliases) =
                    build_block_choice(&self.flyout.workspace, &self.flyout.layout, id, definition, &key);
                Some(BlockChoice {
                    label,
                    opcode: key,
                    category: definition
                        .map(|def| def.category.clone())
                        .unwrap_or_default(),
                    parts,
                    aliases,
                })
            })
            .collect();
        let Some(insert) = tools.show_insert(ctx, settings, self.workspace_rect, &choices) else {
            return;
        };
        let Some(root) = self
            .flyout
            .workspace
            .roots
            .iter()
            .find(|id| {
                self.flyout
                    .workspace
                    .blocks
                    .get(*id)
                    .is_some_and(|block| flyout_key(block) == insert.opcode)
            })
            .cloned()
        else {
            return;
        };
        let before = self.workspace.clone();
        let source = self.flyout.workspace.clone();
        let mut workspace = std::mem::take(&mut self.workspace);
        let position =
            settings.snap_script(self.view(self.workspace_rect).world(insert.screen_position));
        let imported = workspace.import(&source, &root, position, true, || self.new_id());
        if let Some(root_id) = imported.as_deref() {
            apply_insert_args(&mut workspace, root_id, &insert.args);
        }
        self.selected_block = imported;
        self.workspace = workspace;
        self.finish(before, rt);
    }

    pub fn find_items(&self, state: &AppState) -> Vec<FindItem> {
        let mut items = Vec::new();
        let active_target = state.editing();
        match state.tab {
            rw_core::EditorTab::Code => {
                if let Some(target) = active_target {
                    let target_id = target.id.as_str();
                    // 1. Event hats & clone hats (grouped by label)
                    let mut hat_groups: BTreeMap<String, Vec<Location>> = BTreeMap::new();
                    for script in &self.layout.scripts {
                        let Some(root_block) = self.workspace.blocks.get(&script.root) else {
                            continue;
                        };
                        if root_block.shadow {
                            continue;
                        }
                        if is_event_hat(&root_block.opcode) {
                            let label = self
                                .layout
                                .block(&script.root)
                                .map(|b| block_label(b, &root_block.opcode))
                                .unwrap_or_else(|| root_block.opcode.replace('_', " "));
                            hat_groups.entry(label).or_default().push(Location::Block {
                                target: target_id.to_owned(),
                                block: script.root.clone(),
                            });
                        }
                    }
                    for (label, locs) in hat_groups {
                        let first = locs[0].clone();
                        items.push(FindItem {
                            label,
                            detail: "event".into(),
                            kind: FindKind::Event,
                            location: first,
                            instances: locs,
                        });
                    }

                    // 2. Custom block definitions + all calls (definition first, then calls)
                    for script in &self.layout.scripts {
                        let Some(root_block) = self.workspace.blocks.get(&script.root) else {
                            continue;
                        };
                        if root_block.opcode != "procedures_definition" {
                            continue;
                        }
                        let Some(proto_id) = root_block
                            .inputs
                            .get("custom_block")
                            .and_then(model::Input::visible)
                        else {
                            continue;
                        };
                        let Some(proccode) = self
                            .workspace
                            .blocks
                            .get(proto_id)
                            .and_then(|b| b.mutation.as_ref())
                            .and_then(|m| m.attr("proccode"))
                        else {
                            continue;
                        };
                        let mut locs = vec![Location::Block {
                            target: target_id.to_owned(),
                            block: script.root.clone(),
                        }];
                        for s in &self.layout.scripts {
                            for placed in &s.blocks {
                                if let Some(b) = self.workspace.blocks.get(&placed.id)
                                    && b.opcode == "procedures_call"
                                    && b.mutation
                                        .as_ref()
                                        .and_then(|m| m.attr("proccode"))
                                        == Some(proccode)
                                {
                                    locs.push(Location::Block {
                                        target: target_id.to_owned(),
                                        block: placed.id.clone(),
                                    });
                                }
                            }
                        }
                        items.push(FindItem {
                            label: format!("define {proccode}"),
                            detail: "define".into(),
                            kind: FindKind::Define,
                            location: locs[0].clone(),
                            instances: locs,
                        });
                    }

                    // 3. Variables, Lists, and Broadcasts with all references in current target
                    let mut var_uses: BTreeMap<String, Vec<Location>> = BTreeMap::new();
                    let mut broadcast_uses: BTreeMap<String, Vec<Location>> = BTreeMap::new();
                    for script in &self.layout.scripts {
                        for placed in &script.blocks {
                            let Some(block) = self.workspace.blocks.get(&placed.id) else {
                                continue;
                            };
                            for (fname, field) in &block.fields {
                                if fname == "BROADCAST_OPTION" && !field.text.is_empty() {
                                    let target_block = if block.shadow {
                                        self.workspace
                                            .parent_of(&placed.id)
                                            .map(|s| s.parent().clone())
                                            .unwrap_or_else(|| placed.id.clone())
                                    } else {
                                        placed.id.clone()
                                    };
                                    broadcast_uses
                                        .entry(field.text.clone())
                                        .or_default()
                                        .push(Location::Block {
                                            target: target_id.to_owned(),
                                            block: target_block,
                                        });
                                } else if let Some(var_id) = &field.id
                                    && self.workspace.variables.contains_key(var_id)
                                {
                                    var_uses.entry(var_id.clone()).or_default().push(
                                        Location::Block {
                                            target: target_id.to_owned(),
                                            block: placed.id.clone(),
                                        },
                                    );
                                }
                            }
                        }
                    }
                    let mut seen_vars: BTreeSet<String> = BTreeSet::new();
                    for (var_id, var) in &self.workspace.variables {
                        if var.kind == "broadcast_msg" {
                            continue;
                        }
                        seen_vars.insert(var_id.clone());
                        let locs = var_uses.get(var_id).cloned().unwrap_or_default();
                        let is_list = var.kind == "list";
                        let detail = match (is_list, var.local) {
                            (true, true) => "list",
                            (true, false) => "LIST",
                            (false, true) => "var",
                            (false, false) => "VAR",
                        };
                        let location = locs.first().cloned().unwrap_or_else(|| Location::Block {
                            target: target_id.to_owned(),
                            block: String::new(),
                        });
                        items.push(FindItem {
                            label: var.name.clone(),
                            detail: detail.into(),
                            kind: if is_list {
                                FindKind::List
                            } else {
                                FindKind::Variable
                            },
                            location,
                            instances: locs,
                        });
                    }
                    // Include Stage global variables/lists even if not serialized into the sprite workspace XML.
                    if let Some(stage) = state.targets.iter().find(|t| t.is_stage) {
                        for var in &stage.variables {
                            if var.kind == "broadcast_msg" || !seen_vars.insert(var.id.clone()) {
                                continue;
                            }
                            let locs = var_uses.get(&var.id).cloned().unwrap_or_default();
                            let is_list = var.kind == "list";
                            let location =
                                locs.first().cloned().unwrap_or_else(|| Location::Block {
                                    target: target_id.to_owned(),
                                    block: String::new(),
                                });
                            items.push(FindItem {
                                label: var.name.clone(),
                                detail: if is_list { "LIST" } else { "VAR" }.into(),
                                kind: if is_list {
                                    FindKind::List
                                } else {
                                    FindKind::Variable
                                },
                                location,
                                instances: locs,
                            });
                        }
                    }
                    for (msg_name, locs) in broadcast_uses {
                        items.push(FindItem {
                            label: msg_name,
                            detail: "event".into(),
                            kind: FindKind::Broadcast,
                            location: locs[0].clone(),
                            instances: locs,
                        });
                    }
                }
            }
            rw_core::EditorTab::Costumes => {
                if let Some(target) = active_target {
                    for (index, item) in target.costumes.iter().enumerate() {
                        let loc = Location::Costume {
                            target: target.id.clone(),
                            index,
                        };
                        items.push(FindItem {
                            label: item.name.clone(),
                            detail: format!("#{}", index + 1),
                            kind: FindKind::Costume,
                            location: loc.clone(),
                            instances: vec![loc],
                        });
                    }
                }
            }
            rw_core::EditorTab::Sounds => {
                if let Some(target) = active_target {
                    for (index, item) in target.sounds.iter().enumerate() {
                        let loc = Location::Sound {
                            target: target.id.clone(),
                            index,
                        };
                        items.push(FindItem {
                            label: item.name.clone(),
                            detail: format!("#{}", index + 1),
                            kind: FindKind::Sound,
                            location: loc.clone(),
                            instances: vec![loc],
                        });
                    }
                }
            }
            rw_core::EditorTab::Variables => {}
        }
        items
    }

    pub fn focus_block(&mut self, id: &str) -> bool {
        let Some(block) = self.layout.block(id) else {
            return false;
        };
        let center = block.bounds.center();
        self.pan = self.workspace_rect.size() * 0.45
            - self.hide_flyout_origin_offset
            - center.to_vec2() * self.zoom;
        self.selected_block = Some(id.to_owned());
        self.flash_pending = Some(id.to_owned());
        true
    }

    pub fn current_target(&self) -> Option<&str> {
        self.target.as_deref()
    }
}

fn is_event_hat(opcode: &str) -> bool {
    matches!(
        opcode,
        "event_whenflagclicked"
            | "event_whenkeypressed"
            | "event_whenthisspriteclicked"
            | "event_whenstageclicked"
            | "event_whenbackdropswitchesto"
            | "event_whengreaterthan"
            | "event_whenbroadcastreceived"
            | "control_start_as_clone"
    )
}

fn image_token(source: &str) -> Option<&'static str> {
    if source.ends_with("rotate-right.svg") {
        Some(rw_i18n::addon_msg_or("_general/blocks/clockwise", "clockwise"))
    } else if source.ends_with("rotate-left.svg") {
        Some(rw_i18n::addon_msg_or("_general/blocks/anticlockwise", "anti-clockwise"))
    } else if source.ends_with("green-flag.svg") {
        Some(rw_i18n::addon_msg_or("_general/blocks/green-flag", "flag"))
    } else {
        None
    }
}

fn flyout_key(block: &model::Block) -> String {
    block
        .mutation
        .as_ref()
        .and_then(|mutation| mutation.attr("proccode"))
        .map(str::to_owned)
        .unwrap_or_else(|| block.opcode.clone())
}

fn block_label(block: &layout::PlacedBlock, fallback: &str) -> String {
    let label = block
        .measure
        .decorations
        .iter()
        .filter_map(|decoration| match decoration {
            layout::Visual::Text { text, .. } => Some(text.as_str()),
            layout::Visual::Image { source, .. } => image_token(source),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join(" ");
    if label.is_empty() {
        fallback.replace('_', " ")
    } else {
        label
    }
}

fn build_block_choice(
    workspace: &model::Workspace,
    layout: &layout::Layout,
    block_id: &str,
    definition: Option<&definitions::Definition>,
    fallback: &str,
) -> (Vec<ChoicePart>, String, Vec<String>) {
    let mut parts = Vec::new();
    let mut aliases = Vec::new();
    if let Some(block) = workspace.blocks.get(block_id) {
        if block.opcode == "motion_turnright" {
            aliases.extend(["right".into(), "cw".into(), "clockwise".into()]);
        } else if block.opcode == "motion_turnleft" {
            aliases.extend(["left".into(), "ccw".into(), "counterclockwise".into()]);
        } else if block.opcode == "event_whenflagclicked" {
            aliases.extend(["flag".into(), "green flag".into(), "gf".into()]);
        }
        if let Some(def) = definition {
            for (raw_message, args, _) in &def.rows {
                let message = definitions::message(raw_message);
                let mut rest = message.as_ref();
                while let Some(pct) = rest.find('%') {
                    let before = rest[..pct].trim();
                    if !before.is_empty() {
                        parts.push(ChoicePart::Literal(before.to_owned()));
                    }
                    let after = &rest[pct + 1..];
                    let digits_len = after
                        .bytes()
                        .take_while(|b| b.is_ascii_digit())
                        .count();
                    if digits_len == 0 {
                        rest = after;
                        continue;
                    }
                    let idx: usize = after[..digits_len].parse().unwrap_or(0);
                    rest = &after[digits_len..];
                    if let Some(arg) = idx.checked_sub(1).and_then(|i| args.get(i)) {
                        match arg.kind.as_str() {
                            "field_image" => {
                                if let Some(tok) = image_token(&arg.src) {
                                    parts.push(ChoicePart::Literal(tok.to_owned()));
                                }
                            }
                            "input_statement" => {}
                            "input_value" => {
                                let default = block
                                    .inputs
                                    .get(&arg.name)
                                    .and_then(model::Input::visible)
                                    .and_then(|cid| workspace.blocks.get(cid))
                                    .and_then(|child| child.fields.values().next())
                                    .map(|f| f.text.clone())
                                    .unwrap_or_default();
                                parts.push(ChoicePart::Input {
                                    name: arg.name.clone(),
                                    default,
                                    options: Vec::new(),
                                });
                            }
                            _ => {
                                let default = block
                                    .fields
                                    .get(&arg.name)
                                    .map(|f| f.text.clone())
                                    .unwrap_or_else(|| arg.default_value());
                                let options = arg
                                    .choices()
                                    .into_iter()
                                    .map(|(lbl, _)| lbl)
                                    .collect();
                                parts.push(ChoicePart::Input {
                                    name: arg.name.clone(),
                                    default,
                                    options,
                                });
                            }
                        }
                    }
                }
                let tail = rest.trim();
                if !tail.is_empty() {
                    parts.push(ChoicePart::Literal(tail.to_owned()));
                }
            }
        }
    }
    let label = if !parts.is_empty() {
        parts
            .iter()
            .map(|p| match p {
                ChoicePart::Literal(text) => text.clone(),
                ChoicePart::Input { default, .. } => {
                    if default.is_empty() {
                        "()".to_owned()
                    } else {
                        format!("({default})")
                    }
                }
            })
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        layout
            .block(block_id)
            .map(|b| block_label(b, fallback))
            .unwrap_or_else(|| fallback.to_owned())
    };
    (parts, label, aliases)
}

fn apply_insert_args(workspace: &mut model::Workspace, root_id: &str, args: &[(String, String)]) {
    if args.is_empty() {
        return;
    }
    for (name, value) in args {
        let mut target_shadow: Option<Id> = None;
        if let Some(root) = workspace.blocks.get_mut(root_id) {
            if let Some(field) = root.fields.get_mut(name) {
                field.text.clone_from(value);
                continue;
            }
            if let Some(input) = root.inputs.get(name) {
                target_shadow = input.visible().cloned();
            }
        }
        if let Some(shadow_id) = target_shadow
            && let Some(shadow) = workspace.blocks.get_mut(&shadow_id)
        {
            let key = ["NUM", "TEXT", "VALUE"]
                .into_iter()
                .find(|k| shadow.fields.contains_key(*k))
                .map(str::to_owned)
                .or_else(|| shadow.fields.keys().next().cloned());
            if let Some(key) = key
                && let Some(field) = shadow.fields.get_mut(&key)
            {
                field.text.clone_from(value);
            }
        }
    }
}

impl Editor {
    pub(crate) fn cleanup_plus(&mut self, make_space: Option<&str>, rt: &mut dyn Runtime) {
        use rw_addons::blocks::{ScriptBounds, clean_up};
        let bounds: Vec<_> = self
            .layout
            .scripts
            .iter()
            .filter_map(|script| {
                let root = self.workspace.blocks.get(&script.root)?;
                let comments = self.workspace.comments.values().filter(|comment| {
                    comment
                        .block
                        .as_deref()
                        .is_some_and(|id| script.blocks.iter().any(|block| block.id == id))
                });
                let width_with_comments = comments
                    .map(|comment| comment.at.x + comment.size.x - root.at.x)
                    .fold(script.bounds.width(), f32::max);
                Some(ScriptBounds {
                    id: &script.root,
                    position: root.at,
                    size: script.bounds.size(),
                    width_with_comments,
                    orphan_reporter: root.shape(&self.definitions).reporter(),
                })
            })
            .collect();
        let root = make_space.and_then(|id| {
            self.layout
                .scripts
                .iter()
                .find(|script| script.blocks.iter().any(|block| block.id == id))
                .map(|script| script.root.as_str())
        });
        let plan = clean_up(&bounds, root, true);
        let before = self.workspace.clone();
        for (root, position) in plan.moves {
            let Some(original) = self.workspace.blocks.get(root).map(|block| block.at) else {
                continue;
            };
            let script: BTreeSet<_> = self
                .workspace
                .descendants(root)
                .into_iter()
                .map(str::to_owned)
                .collect();
            for comment in self.workspace.comments.values_mut() {
                if comment
                    .block
                    .as_deref()
                    .is_some_and(|id| script.contains(id))
                {
                    comment.at += position - original;
                }
            }
            if let Some(block) = self.workspace.blocks.get_mut(root) {
                block.at = position;
            }
        }
        self.finish(before, rt);
        if make_space.is_none()
            && self
                .addon_settings
                .as_deref()
                .is_some_and(|s| s.enabled("editor-devtools"))
        {
            let referenced: BTreeSet<&str> = self
                .workspace
                .blocks
                .values()
                .flat_map(|b| b.fields.values())
                .filter_map(|f| f.id.as_deref())
                .collect();
            let local_ids: Vec<&str> = self
                .workspace
                .variables
                .iter()
                .filter(|(_, v)| v.local && v.kind != "broadcast_msg")
                .map(|(id, _)| id.as_str())
                .collect();
            let unused: Vec<Id> = rw_addons::blocks::unused_locals(local_ids, &referenced)
                .into_iter()
                .map(str::to_owned)
                .collect();
            if !unused.is_empty() {
                let names = unused
                    .iter()
                    .filter_map(|id| self.workspace.variables.get(id).map(|v| v.name.clone()))
                    .collect();
                self.dialog = Some(widgets::Dialog::DeleteUnusedLocals {
                    ids: unused,
                    names,
                });
            }
        }
    }

    pub(crate) fn switch_block(
        &mut self,
        id: &str,
        rule: &rw_addons::switches::BlockSwitch,
        rt: &mut dyn Runtime,
    ) {
        if rule.is_noop {
            return;
        }
        let before = self.workspace.clone();
        let parent = before.parents().get(id).cloned();
        let at = self
            .layout
            .block(id)
            .map_or(self.context_at, |block| block.at);
        let mut source = before.clone();
        let Some(mut block) = source.blocks.remove(id) else {
            return;
        };
        for name in &rule.split_inputs {
            if let Some(input) = block.inputs.remove(name) {
                if let Some(shadow) = input.shadow {
                    source.remove_tree(&shadow);
                }
                if let Some(active) = input.active.filter(|id| source.blocks.contains_key(id)) {
                    let at = self
                        .layout
                        .block(&active)
                        .map_or(at + vec2(48.0, 48.0), |block| block.at);
                    source.detach(&active, at);
                }
            }
        }
        for (name, opcode) in &rule.remap_shadow_type {
            if let Some(shadow) = block
                .inputs
                .get(name)
                .and_then(|input| input.shadow.as_ref())
                .and_then(|id| source.blocks.get_mut(id))
            {
                let text = shadow
                    .fields
                    .values()
                    .next()
                    .map(|field| field.text.clone())
                    .unwrap_or_default();
                shadow.fields.clear();
                let field = match opcode.as_str() {
                    "text" => "TEXT",
                    "colour_picker" => "COLOUR",
                    _ => "NUM",
                };
                shadow.fields.insert(
                    field.to_owned(),
                    model::Field {
                        text,
                        ..Default::default()
                    },
                );
                shadow.opcode.clone_from(opcode);
            }
        }
        for (old, new) in &rule.remap_input_name {
            if let Some(input) = block.inputs.remove(old) {
                block.inputs.insert(new.clone(), input);
            }
            if let Some(field) = block.fields.remove(old) {
                block.fields.insert(new.clone(), field);
            }
        }
        for (name, values) in &rule.map_field_values {
            let name = rule.remap_input_name.get(name).unwrap_or(name);
            if let Some(field) = block.fields.get_mut(name)
                && let Some(value) = values.get(&field.text)
            {
                field.text.clone_from(value);
            }
        }
        if let Some(opcode) = &rule.opcode {
            block.opcode.clone_from(opcode);
        }
        if let Some(value) = &rule.field_value
            && let Some(field) = block.fields.get_mut("VALUE")
        {
            field.text.clone_from(value);
        }
        if !rule.mutate.is_empty() {
            let mutation = block
                .mutation
                .get_or_insert_with(|| model::Xml::new("mutation"));
            for (key, value) in &rule.mutate {
                mutation
                    .attrs
                    .insert(key.clone(), definitions::value_text(value));
            }
        }
        for (name, input) in &rule.create_inputs {
            if block.inputs.contains_key(name) {
                continue;
            }
            let id = self.new_id();
            let random_rgb = (self.sequence as u32).wrapping_mul(0x4b1d_a867);
            let text = definitions::value_text(&input.resolve(random_rgb));
            source.blocks.insert(
                id.clone(),
                model::Block {
                    opcode: input.shadow_type.clone(),
                    shadow: true,
                    fields: BTreeMap::from([(
                        input.field().to_owned(),
                        model::Field {
                            text,
                            ..Default::default()
                        },
                    )]),
                    ..Default::default()
                },
            );
            block.inputs.insert(
                name.clone(),
                model::Input {
                    shadow: Some(id),
                    ..Default::default()
                },
            );
        }
        source.blocks.insert(id.to_owned(), block);
        let mut workspace = source.clone();
        workspace.remove_tree(id);
        let Some(replacement) = workspace.import(&source, id, at, true, || self.new_id()) else {
            return;
        };
        if let Some(parent) = parent {
            let statement = match &parent {
                model::Socket::Next(_) => true,
                model::Socket::Input(parent, name) => before
                    .blocks
                    .get(parent)
                    .and_then(|block| block.inputs.get(name))
                    .is_some_and(|input| input.statement),
            };
            workspace.connect(&replacement, &parent, statement, at);
        }
        self.selected_block = Some(replacement);
        self.workspace = workspace;
        self.finish(before, rt);
    }
}

impl Editor {
    pub(crate) fn draw_flyout_lock(&mut self, ui: &egui::Ui, flyout: Rect, theme: &Theme) {
        let Some(settings) = self.addon_settings.as_deref() else {
            return;
        };
        if !settings.enabled("hide-flyout")
            || settings.string_setting("hide-flyout", "toggle") == "category"
        {
            return;
        }
        let Some(locked) = self.flyout_lock.as_mut() else {
            return;
        };
        let rect = if rw_i18n::is_rtl() {
            Rect::from_min_size(flyout.left_top() + vec2(15.0, 3.0), vec2(32.0, 32.0))
        } else {
            Rect::from_min_size(flyout.right_top() + vec2(-47.0, 3.0), vec2(32.0, 32.0))
        };
        let button = ui
            .interact(rect, ui.scope_id().with("flyout-lock"), Sense::click())
            .on_hover_cursor(egui::CursorIcon::PointingHand)
            .on_hover_text(if *locked {
                rw_i18n::addon_msg_or("hide-flyout/unlock", "Unlock Palette")
            } else {
                rw_i18n::addon_msg_or("hide-flyout/lock", "Lock Palette")
            });
        let (fill, stroke) = if *locked {
            (theme.looks_secondary, theme.looks_secondary_dark)
        } else {
            (theme.ui_white, theme.ui_black_transparent)
        };
        ui.painter().rect(
            rect,
            4.0,
            fill,
            egui::Stroke::new(1.0, stroke),
            egui::StrokeKind::Inside,
        );
        rw_addons::blocks::flyout_lock_icon(*locked)
            .paint_at(ui, Rect::from_center_size(rect.center(), vec2(20.0, 20.0)));
        if button.clicked() {
            *locked = !*locked;
            ui.ctx().request_repaint();
        }
    }

    pub(crate) fn draw_comment_preview(&mut self, ui: &egui::Ui, canvas: Rect, view: View) {
        let Some(settings) = self.addon_settings.as_deref().filter(|settings| {
            settings.enabled("editor-comment-previews")
                && settings.bool_setting("editor-comment-previews", "hover-view")
        }) else {
            self.comment_hover = None;
            return;
        };
        let pointer = ui
            .ctx()
            .pointer_hover_pos()
            .filter(|point| canvas.contains(*point) && self.drag.is_none());
        // Computed before the closure so it does not capture `self` immutably for the whole body.
        let viewport = self.viewport(canvas, view);
        let found = pointer.and_then(|point| {
            let world = view.world(point);
            if let Some((id, comment)) = self.workspace.comments.iter().find(|(_, comment)| {
                comment.minimized && input::comment_header(comment).contains(world)
            }) {
                let delay = match settings.string_setting("editor-comment-previews", "delay") {
                    "none" => 0.0,
                    "long" => 0.5,
                    _ => 0.3,
                };
                return Some((
                    id,
                    comment,
                    view.rect(input::comment_header(comment)),
                    delay,
                ));
            }
            let placed = self.layout.hit_in(world, viewport)?;
            let block = self.workspace.blocks.get(&placed.id)?;
            let direct = self
                .workspace
                .comments
                .iter()
                .find(|(_, comment)| comment.block.as_ref() == Some(&placed.id));
            if let Some((id, comment)) = direct
                && let Some(delay) = settings.comment_delay(false)
            {
                return Some((id, comment, view.rect(placed.bounds), delay));
            }
            let delay = settings.comment_delay(true)?;
            if block.opcode != "procedures_call" {
                return None;
            }
            let code = block.mutation.as_ref()?.attr("proccode")?;
            let (definition, _) = self.workspace.blocks.iter().find(|(_, def)| {
                def.opcode == "procedures_definition"
                    && def
                        .inputs
                        .get("custom_block")
                        .and_then(model::Input::visible)
                        .and_then(|id| self.workspace.blocks.get(id))
                        .and_then(|block| block.mutation.as_ref())
                        .and_then(|mutation| mutation.attr("proccode"))
                        == Some(code)
            })?;
            let (id, comment) = self
                .workspace
                .comments
                .iter()
                .find(|(_, comment)| comment.block.as_ref() == Some(definition))?;
            Some((id, comment, view.rect(placed.bounds), delay))
        });
        let Some((id, comment, mut anchor, delay)) =
            found.filter(|(_, comment, _, _)| !comment.text.is_empty())
        else {
            self.comment_hover = None;
            return;
        };
        let time = ui.input(|input| input.time);
        let entry = self.comment_hover.get_or_insert_with(|| (id.clone(), time));
        if entry.0 != *id {
            *entry = (id.clone(), time);
        }
        let remaining = f64::from(delay) - (time - entry.1);
        if remaining > 0.0 {
            ui.ctx()
                .request_repaint_after(std::time::Duration::from_secs_f64(remaining));
            return;
        }
        if settings.bool_setting("editor-comment-previews", "follow-mouse")
            && let Some(point) = pointer
        {
            anchor = Rect::from_pos(point + vec2(0.0, 12.0));
        }
        rw_addons::blocks::paint_comment_preview(
            ui,
            anchor,
            &comment.text,
            settings.bool_setting("editor-comment-previews", "reduce-transparency"),
            settings,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rw_core::{AppState, Target, TargetVariable};

    #[test]
    fn find_items_lists_events_stage_variables_and_skips_spurious_entries() {
        let ctx = egui::Context::default();
        let theme = rw_theme::Theme::default();
        theme.install(&ctx);

        let mut editor = Editor::default();
        editor.workspace.blocks.insert(
            "flag1".into(),
            model::Block {
                opcode: "event_whenflagclicked".into(),
                next: Some("move1".into()),
                ..Default::default()
            },
        );
        editor.workspace.blocks.insert(
            "move1".into(),
            model::Block {
                opcode: "motion_movesteps".into(),
                ..Default::default()
            },
        );
        editor.workspace.roots.push("flag1".into());
        editor.workspace.variables.insert(
            "v_local".into(),
            model::Variable {
                name: "hp".into(),
                kind: String::new(),
                local: true,
                cloud: false,
            },
        );
        ctx.run_ui(egui::RawInput::default(), |_ui| {
            editor.layout = layout::Layout::build(
                &ctx,
                &editor.workspace,
                &editor.definitions,
                Palette::new(&theme, false, false),
                None,
                |_, _| Vec::new(),
            );
        })
        .drop_without_applying_deltas();
        let stage = Target {
            id: "stage".into(),
            name: "Stage".into(),
            is_stage: true,
            variables: vec![TargetVariable {
                id: "v_global".into(),
                name: "score".into(),
                kind: String::new(),
                is_cloud: false,
            }],
            ..Default::default()
        };
        let sprite = Target {
            id: "sprite1".into(),
            name: "Sprite1".into(),
            is_stage: false,
            variables: vec![TargetVariable {
                id: "v_local".into(),
                name: "hp".into(),
                kind: String::new(),
                is_cloud: false,
            }],
            ..Default::default()
        };
        let state = AppState {
            targets: vec![stage, sprite],
            editing_target: Some("sprite1".into()),
            tab: rw_core::EditorTab::Code,
            ..Default::default()
        };

        let items = editor.find_items(&state);

        assert!(
            items.iter().any(|item| item.kind == FindKind::Event),
            "expected event hat in find items, got {:?}",
            items.iter().map(|i| &i.label).collect::<Vec<_>>()
        );
        assert!(
            items
                .iter()
                .any(|item| item.kind == FindKind::Variable && item.label.contains("score")),
            "expected Stage global variable in find items"
        );
        assert!(
            items
                .iter()
                .any(|item| item.kind == FindKind::Variable && item.label.contains("hp")),
            "expected sprite local variable in find items"
        );
        assert!(
            items
                .iter()
                .all(|item| !matches!(item.kind, FindKind::Block | FindKind::Sprite)),
            "spurious Block/Sprite entries must not be listed"
        );
    }
}
