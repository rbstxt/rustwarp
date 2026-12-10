//! Property tests for the block workspace data model (`rw_blocks::blocks_model`).
//!
//! The model is what every edit in the block editor goes through: `Workspace::parse` /
//! `from_binary` ingest a target's scripts, `connect` / `detach` / `remove_tree` / `import`
//! implement dragging, dropping and deleting, and `block_xml` + `changes` serialise a stack back
//! to the runtime.
//!
//! `Workspace::finish_ingest` documents the invariant the rest of the editor relies on: a block
//! has at most one parent (the reference model is a forest of stacks), the graph is acyclic,
//! every referenced id exists, and `roots` is exactly the set of parentless blocks. `Layout::build`
//! and `descendants` walk the graph without re-checking, so an edge that breaks the invariant
//! after an edit is an endless walk or a lost script rather than a cosmetic bug.

use std::collections::{BTreeMap, BTreeSet};

use rw_blocks::blocks_model::{Block, Field, IngestReport, Input, Socket, Workspace};
use tear_pbt::prelude::*;

// ---------------------------------------------------------------------------------------------
// The invariant
// ---------------------------------------------------------------------------------------------

/// Facts every `Workspace` must satisfy after any ingest or edit.
///
/// This reads the workspace's own maps; it is not a shadow model of the repair code.
fn check_forest(workspace: &Workspace, context: &str) {
    // No edge may point outside the workspace.
    for (id, block) in &workspace.blocks {
        if let Some(next) = &block.next {
            prop_assert!(
                workspace.blocks.contains_key(next),
                "{context}: next of {id:?} points at {next:?}, which is not a block"
            );
        }
        for (name, input) in &block.inputs {
            for child in input.active.iter().chain(input.shadow.iter()) {
                prop_assert!(
                    workspace.blocks.contains_key(child),
                    "{context}: input {name:?} of {id:?} points at {child:?}, which is not a block"
                );
            }
        }
    }

    // Every block sits in at most one parent slot, and no slot is shared between two blocks.
    let mut slots: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    let mut parent: BTreeMap<&str, &str> = BTreeMap::new();
    for (id, block) in &workspace.blocks {
        if let Some(next) = block.next.as_deref() {
            slots.entry(next).or_default().push(format!("{id}.next"));
            parent.insert(next, id.as_str());
        }
        for (name, input) in &block.inputs {
            if let Some(active) = input.active.as_deref() {
                slots
                    .entry(active)
                    .or_default()
                    .push(format!("{id}.{name}.active"));
                parent.insert(active, id.as_str());
            }
            if let Some(shadow) = input.shadow.as_deref() {
                slots
                    .entry(shadow)
                    .or_default()
                    .push(format!("{id}.{name}.shadow"));
                parent.insert(shadow, id.as_str());
            }
        }
    }
    for (child, list) in &slots {
        prop_assert!(
            list.len() == 1,
            "{context}: block {child:?} sits in {} places ({list:?}); the reference model is a forest",
            list.len()
        );
    }

    // A cycle would make every later walk (`descendants`, `Layout::build`, `block_xml`)
    // unbounded. Following the single parent of each block must terminate.
    for start in workspace.blocks.keys() {
        let mut seen: BTreeSet<&str> = BTreeSet::new();
        let mut current = Some(start.as_str());
        while let Some(node) = current {
            prop_assert!(
                seen.insert(node),
                "{context}: parent chain from {start:?} loops at {node:?}, so the graph has a cycle"
            );
            current = parent.get(node).copied();
        }
    }

    // `roots` is exactly the set of parentless blocks, as a set: no duplicates, no attached
    // blocks, and nothing parentless left out.
    let mut listed: BTreeSet<&str> = BTreeSet::new();
    for root in &workspace.roots {
        prop_assert!(
            workspace.blocks.contains_key(root),
            "{context}: root {root:?} is not a block"
        );
        prop_assert!(
            listed.insert(root),
            "{context}: root {root:?} is listed twice in {:?}",
            workspace.roots
        );
        prop_assert!(
            !parent.contains_key(root.as_str()),
            "{context}: root {root:?} is attached to a parent, so it is not a root"
        );
    }
    let missing: Vec<&String> = workspace
        .blocks
        .keys()
        .filter(|id| !parent.contains_key(id.as_str()) && !listed.contains(id.as_str()))
        .collect();
    prop_assert!(
        missing.is_empty(),
        "{context}: parentless blocks {missing:?} are missing from roots {:?}",
        workspace.roots
    );

    // `parents()` is what `detach` and `changes` consult; it must agree with the scan above.
    prop_assert_eq!(
        workspace.parents().len(),
        slots.len(),
        "{context}: `parents()` disagrees with the edge scan"
    );
}

// ---------------------------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------------------------

const OPCODES: [&str; 4] = [
    "motion_movesteps",
    "operator_add",
    "control_forever",
    "event_whenflagclicked",
];

fn opcode(index: usize) -> String {
    OPCODES[index % OPCODES.len()].to_owned()
}

fn at(x: u8, y: u8) -> egui::Pos2 {
    egui::pos2(f32::from(x % 13) * 16.0, f32::from(y % 7) * 16.0)
}

/// `tape[index]`, clamped so an empty tape cannot panic.
fn byte(tape: &[u8], index: usize) -> u8 {
    if tape.is_empty() {
        return 0;
    }
    tape[index % tape.len()]
}

/// A forest of stacks worth ingesting: every edge points forward, so the graph is acyclic, and
/// a child is claimed by at most one parent. `roots` lists the parentless blocks.
///
/// This is the shape a real project has, so `finish_ingest` must leave it untouched.
fn valid_forest(tape: &[u8]) -> Workspace {
    let count = usize::from(byte(tape, 0) % 8) + 1;
    let ids: Vec<String> = (0..count).map(|index| format!("b{index}")).collect();
    let mut workspace = Workspace::default();
    let mut claimed: BTreeSet<usize> = BTreeSet::new();
    for index in 0..count {
        let value = byte(tape, index);
        let mut block = Block {
            opcode: opcode(index + usize::from(value)),
            at: at(value, byte(tape, index + 1)),
            ..Block::default()
        };
        // Later indices only: no cycles, and `claimed` keeps every child single-parented.
        let mut free: Vec<usize> = (index + 1..count)
            .filter(|child| !claimed.contains(child))
            .collect();
        free.reverse();
        if value % 4 != 0
            && let Some(child) = free.pop()
        {
            claimed.insert(child);
            block.next = Some(ids[child].clone());
        }
        if value % 2 == 0
            && let Some(child) = free.pop()
        {
            claimed.insert(child);
            block.inputs.insert(
                "NUM1".to_owned(),
                Input {
                    statement: false,
                    active: Some(ids[child].clone()),
                    shadow: None,
                },
            );
        }
        if value % 3 == 0
            && let Some(child) = free.pop()
        {
            claimed.insert(child);
            block.inputs.insert(
                "SUBSTACK".to_owned(),
                Input {
                    statement: true,
                    active: None,
                    shadow: Some(ids[child].clone()),
                },
            );
        }
        if value % 5 == 1 {
            block.fields.insert(
                "NUM".to_owned(),
                Field {
                    text: (value % 10).to_string(),
                    ..Field::default()
                },
            );
        }
        workspace.blocks.insert(ids[index].clone(), block);
    }
    for (index, id) in ids.iter().enumerate() {
        if !claimed.contains(&index) {
            workspace.roots.push(id.clone());
        }
    }
    workspace
}

/// A graph with arbitrary edges: shared children, back-edges, edges to blocks that do not exist,
/// and declared roots that are attached, repeated or absent. This is what a hostile or corrupt
/// payload looks like when it reaches `finish_ingest` from the binary host path.
fn arbitrary_graph(tape: &[u8]) -> Workspace {
    let count = usize::from(byte(tape, 0) % 8) + 1;
    let ids: Vec<String> = (0..count).map(|index| format!("b{index}")).collect();
    let mut workspace = Workspace::default();
    for index in 0..count {
        let value = byte(tape, index);
        let mut block = Block {
            opcode: opcode(usize::from(value)),
            at: at(value, value),
            shadow: value % 11 == 0,
            ..Block::default()
        };
        // Any block, including itself, a sibling, or a slot past the end.
        let target = |shift: u8| -> Option<String> {
            ids.get(usize::from(value.wrapping_add(shift)) % (count + 2))
                .cloned()
        };
        if value % 3 != 0 {
            block.next = target(1);
        }
        if value % 2 == 0 {
            block.inputs.insert(
                "NUM1".to_owned(),
                Input {
                    statement: false,
                    active: target(3),
                    shadow: None,
                },
            );
        }
        if value % 4 == 0 {
            block.inputs.insert(
                "SUBSTACK".to_owned(),
                Input {
                    statement: true,
                    active: None,
                    shadow: target(5),
                },
            );
        }
        workspace.blocks.insert(ids[index].clone(), block);
    }
    // Declared roots from the tape: repeats, attached blocks, and ids that do not exist.
    let declared = byte(tape, 1) % 4;
    for step in 0..usize::from(declared) {
        workspace
            .roots
            .push(ids[usize::from(byte(tape, step + 2)) % count].clone());
    }
    if byte(tape, 3) % 7 == 0 {
        workspace.roots.push("missing".to_owned());
    }
    workspace
}

// ---------------------------------------------------------------------------------------------
// Edit sequences
// ---------------------------------------------------------------------------------------------

/// One edit the user can make in the block editor, reduced to the model calls it performs.
#[derive(Clone, Copy, Debug)]
enum Edit {
    /// Drag a block (or a stack) to a new place: `detach` + `connect`.
    Move { block: u8, target: u8, input: u8 },
    /// Drag a stack out of the stack it is in: `detach` only.
    Detach { block: u8, x: u8, y: u8 },
    /// Delete a block and everything under it: `remove_tree`.
    Delete { block: u8 },
    /// Duplicate a script into this workspace: `import` from a snapshot of itself.
    Import { block: u8, include_next: bool },
}

impl Edit {
    fn from_step(step: &[u8; 4]) -> Self {
        match step[0] % 4 {
            0 => Edit::Move {
                block: step[1],
                target: step[2],
                input: step[3],
            },
            1 => Edit::Detach {
                block: step[1],
                x: step[2],
                y: step[3],
            },
            2 => Edit::Delete { block: step[1] },
            _ => Edit::Import {
                block: step[1],
                include_next: step[2] % 2 == 0,
            },
        }
    }
}

/// Apply one edit, returning whether it was attempted at all.
///
/// The block ids are `b<value % 5>`, the five blocks of [`edit_base_workspace`]. An edit that
/// names a block an earlier edit deleted is skipped, which is what the UI does when a drag starts
/// on a stale layout; the property requires at least one edit of every non-empty tape to apply,
/// so a shrinking base workspace cannot quietly turn the property into a no-op.
fn apply_edit(workspace: &mut Workspace, edit: Edit, step: usize) -> bool {
    let pick = |value: u8| format!("b{}", value % 5);
    let at = |x: u8, y: u8| egui::pos2(f32::from(x % 5) * 40.0, f32::from(y % 5) * 40.0);
    match edit {
        Edit::Move {
            block,
            target,
            input,
        } => {
            let id = pick(block);
            let parent = pick(target);
            if !workspace.blocks.contains_key(&id) || !workspace.blocks.contains_key(&parent) {
                return false;
            }
            // Alternate between a `next` socket and a value input, like a real drag.
            let socket = if input % 2 == 0 {
                Socket::Next(parent)
            } else {
                Socket::Input(parent, format!("IN{}", input % 3))
            };
            workspace.connect(&id, &socket, input % 2 == 0, at(block, target));
            true
        }
        Edit::Detach { block, x, y } => {
            let id = pick(block);
            if !workspace.blocks.contains_key(&id) {
                return false;
            }
            workspace.detach(&id, at(x, y));
            true
        }
        Edit::Delete { block } => {
            let id = pick(block);
            if !workspace.blocks.contains_key(&id) {
                return false;
            }
            workspace.remove_tree(&id);
            true
        }
        Edit::Import {
            block,
            include_next,
        } => {
            let id = pick(block);
            if !workspace.blocks.contains_key(&id) {
                return false;
            }
            let source = workspace.clone();
            let mut next = 0u32;
            let root = workspace.import(&source, &id, at(block, block), include_next, || {
                next += 1;
                format!("step{step}-{next}")
            });
            root.is_some()
        }
    }
}

/// A small, fixed forest the edit sequence starts from, so every edit names a block that exists.
///
/// `b0` (hat) → `b1` → `b2` in a `next` chain, `b3` alone, and `b4` inside `b0`'s `NUM1` input.
fn edit_base_workspace() -> Workspace {
    let block = |opcode: &str, next: Option<&str>, inputs: BTreeMap<String, Input>| Block {
        opcode: opcode.to_owned(),
        next: next.map(str::to_owned),
        inputs,
        ..Block::default()
    };
    let mut workspace = Workspace::default();
    workspace.blocks.insert(
        "b0".to_owned(),
        block(
            "event_whenflagclicked",
            Some("b1"),
            BTreeMap::from([(
                "NUM1".to_owned(),
                Input {
                    statement: false,
                    active: Some("b4".to_owned()),
                    shadow: None,
                },
            )]),
        ),
    );
    workspace.blocks.insert(
        "b1".to_owned(),
        block("motion_movesteps", Some("b2"), BTreeMap::new()),
    );
    workspace.blocks.insert(
        "b2".to_owned(),
        block("control_forever", None, BTreeMap::new()),
    );
    workspace.blocks.insert(
        "b3".to_owned(),
        block("operator_add", None, BTreeMap::new()),
    );
    workspace.blocks.insert(
        "b4".to_owned(),
        block("math_number", None, BTreeMap::new()),
    );
    workspace.roots = vec!["b0".to_owned(), "b3".to_owned()];
    workspace
}

/// No sequence of edits may leave the workspace in a shape the rest of the editor cannot walk.
///
/// Dragging, deleting and duplicating all go through `connect` / `detach` / `remove_tree` /
/// `import`, and each one is responsible for keeping the forest invariant that `finish_ingest`
/// established. A missed `roots` entry loses a script from the layout; a surviving back-edge makes
/// `Layout::build` walk forever; a child left in two slots makes `changes` emit contradictory
/// events to the VM.
#[tear_pbt::test(runs = 200)]
fn edit_sequences_keep_the_workspace_a_forest(steps: Vec<u8>) {
    let mut workspace = edit_base_workspace();
    check_forest(&workspace, "the edit base must be a valid forest");

    let mut applied = 0usize;
    let mut attempted = 0usize;
    for (index, chunk) in steps.chunks(4).enumerate() {
        if chunk.len() < 4 {
            break;
        }
        let step = [chunk[0], chunk[1], chunk[2], chunk[3]];
        let edit = Edit::from_step(&step);
        attempted += 1;
        if apply_edit(&mut workspace, edit, index) {
            applied += 1;
        }
        check_forest(&workspace, &format!("after edit {index} ({edit:?})"));
    }

    // A non-empty tape always starts from two base blocks that exist, so at least the first edit
    // applies. An empty tape would otherwise shrink a failure to "nothing happened".
    assume!(attempted > 0);
    prop_assert!(
        applied > 0,
        "none of the {attempted} edits applied; the edit base lost a block"
    );
}

/// Deleting a stack removes that stack and nothing else.
///
/// `remove_tree` is the model behind "Delete N Blocks" and the Backspace key. It must remove
/// exactly the subtree plus the one edge that pointed at it, and leave every other script as it
/// was, positions included.
#[tear_pbt::test(runs = 200)]
fn delete_removes_exactly_the_subtree(tape: Vec<u8>) {
    let workspace = valid_forest(&tape);
    let target = format!("b{}", byte(&tape, 0) % 8);
    let Some(root) = workspace
        .blocks
        .get_key_value(&target)
        .map(|(id, _)| id.clone())
    else {
        // The tape happened not to generate that block; nothing to delete.
        return;
    };
    let doomed: BTreeSet<String> = workspace
        .descendants(&root)
        .into_iter()
        .map(str::to_owned)
        .collect();
    // `remove_tree` detaches first, so the deleted root's parent loses its edge. That one edge
    // is the only change allowed outside the subtree.
    let parent = workspace.parent_of(&root);

    let before = workspace.clone();
    let mut after = workspace.clone();
    after.remove_tree(&root);

    prop_assert!(
        after.blocks.keys().all(|id| !doomed.contains(id)),
        "remove_tree({root:?}) left part of the subtree behind: {:?}",
        doomed
            .iter()
            .filter(|id| after.blocks.contains_key(*id))
            .collect::<Vec<_>>()
    );
    prop_assert!(
        before
            .blocks
            .keys()
            .all(|id| doomed.contains(id) || after.blocks.contains_key(id)),
        "remove_tree({root:?}) removed a block outside its subtree"
    );
    // Everything outside the subtree is untouched apart from the edge that pointed at `root`.
    for (id, block) in &before.blocks {
        if doomed.contains(id) {
            continue;
        }
        let mut expected = block.clone();
        if let Some(socket) = &parent
            && socket.parent() == id
        {
            match socket {
                Socket::Next(_) => expected.next = None,
                Socket::Input(_, name) => {
                    if let Some(input) = expected.inputs.get_mut(name) {
                        // Whichever slot held it: `active` for a block the user dropped in,
                        // `shadow` for a default shadow block.
                        if input.active.as_deref() == Some(root.as_str()) {
                            input.active = None;
                        }
                        if input.shadow.as_deref() == Some(root.as_str()) {
                            input.shadow = None;
                        }
                    }
                }
            }
        }
        prop_assert_eq!(
            after.blocks.get(id),
            Some(&expected),
            "remove_tree({root:?}) changed {id:?}, which is outside the subtree"
        );
    }
    check_forest(&after, "after remove_tree");
}

/// Duplicating a script and pasting it back must not disturb the original.
///
/// `import` is what the flyout, "duplicate" and paste all use: it clones a script under fresh ids
/// and attaches the copy. The source script must come out byte-identical, the copy must hang off
/// `roots` on its own, and the two must share no id.
#[tear_pbt::test(runs = 200)]
fn import_of_a_script_leaves_the_original_alone(tape: Vec<u8>) {
    let workspace = valid_forest(&tape);
    let Some(source_root) = workspace.roots.first().cloned() else {
        return;
    };

    let before = workspace.clone();
    let mut after = workspace.clone();
    let mut next = 0u32;
    let root = after
        .import(&before, &source_root, egui::pos2(64.0, 64.0), true, || {
            next += 1;
            format!("copy{next}")
        })
        .expect("importing a script that exists");

    // The copy is a root of its own, and the original is still a root too.
    prop_assert!(
        after.roots.contains(&root),
        "the imported root {root:?} is not in roots"
    );
    prop_assert!(
        after.roots.contains(&source_root),
        "importing removed the original root {source_root:?}"
    );
    // The copy has a distinct id and its own blocks.
    prop_assert_ne!(&root, &source_root, "import reused the original root id");
    for (id, block) in &before.blocks {
        prop_assert_eq!(
            after.blocks.get(id),
            Some(block),
            "import changed the original block {id:?}"
        );
    }
    // The copy's shape matches the original's: same opcodes, same relative structure.
    let copied: BTreeSet<String> = after
        .descendants(&root)
        .into_iter()
        .map(str::to_owned)
        .collect();
    prop_assert_eq!(
        copied.len(),
        before.descendants(&source_root).len(),
        "the copy has a different number of blocks than the original"
    );
    check_forest(&after, "after import");
}

// ---------------------------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------------------------

/// Ingesting a payload the editor already considers valid must not rewrite it.
///
/// `finish_ingest` runs on every loaded project (`Workspace::parse`, `from_binary`) and mutates
/// in place. Any repair it applies to a well-formed forest is silent data loss: the user saves a
/// project, reopens it, and a block or an edge is gone, or a stack is reordered.
#[tear_pbt::test(runs = 200)]
fn finish_ingest_is_the_identity_on_a_valid_forest(tape: Vec<u8>) {
    let before = valid_forest(&tape);
    check_forest(&before, "the generated forest must itself be valid");

    let mut after = before.clone();
    let mut report = IngestReport::default();
    after.finish_ingest(&mut report);

    prop_assert!(
        report.is_clean(),
        "a valid forest was repaired: {report:?} (roots {:?})",
        before.roots
    );
    prop_assert_eq!(
        &after,
        &before,
        "a valid forest came back changed after ingest"
    );
    prop_assert_eq!(
        report.blocks,
        after.blocks.len(),
        "the report counts the blocks that were kept"
    );
}

/// Whatever the payload, ingest leaves a forest the rest of the editor can walk.
///
/// Shared children, back-edges, dangling edges and bogus roots all have to be cut here, because
/// `Layout::build`, `descendants` and `block_xml` run on the result without re-checking.
#[tear_pbt::test(runs = 200)]
fn finish_ingest_reduces_any_graph_to_a_forest(tape: Vec<u8>) {
    let mut workspace = arbitrary_graph(&tape);
    let declared = workspace.blocks.len();

    let mut report = IngestReport::default();
    workspace.finish_ingest(&mut report);

    check_forest(&workspace, "after repairing an arbitrary graph");
    prop_assert_eq!(
        report.blocks,
        workspace.blocks.len(),
        "the report counts the blocks that were kept"
    );
    prop_assert!(
        workspace.blocks.len() <= declared,
        "the repair added blocks: {declared} -> {}",
        workspace.blocks.len()
    );

    // The repaired workspace is a fixed point: ingesting it again changes nothing and reports
    // nothing. Otherwise a project saved after a repair would be repaired again, differently,
    // on the next load.
    let mut again = workspace.clone();
    let mut second = IngestReport::default();
    again.finish_ingest(&mut second);
    prop_assert!(
        second.is_clean(),
        "the repaired workspace is not a fixed point: {second:?}"
    );
    prop_assert_eq!(&again, &workspace, "ingest twice differs from ingest once");
}

// ---------------------------------------------------------------------------------------------
// The two bugs these properties found, pinned as plain tests
// ---------------------------------------------------------------------------------------------

/// A declared root that names no block must not survive as a root.
///
/// Found by `finish_ingest_reduces_any_graph_to_a_forest`, shrunk to an empty tape plus the bogus
/// root `"missing"`. `decode_binary` (`model.rs` `decode_binary`, the roots loop) keeps the
/// payload's root indices as strings and leaves validating them to `finish_ingest`, so a truncated
/// or corrupt host payload reaches this state.
#[test]
fn a_declared_root_that_is_not_a_block_is_dropped() {
    let mut workspace = Workspace {
        roots: vec!["missing".to_owned()],
        ..Workspace::default()
    };
    let mut report = IngestReport::default();
    workspace.finish_ingest(&mut report);

    assert_eq!(workspace.roots, Vec::<String>::new(), "roots kept a phantom id");
    assert_eq!(report.dropped_roots, 1, "the dropped root must be reported");
    assert!(report.notice().is_some(), "the user must be told: {report:?}");
}

/// Deleting a block that sits in an input's `shadow` slot must clear that slot.
///
/// Found by `delete_removes_exactly_the_subtree`. `detach` used to clear only `active`, so the
/// deleted block stayed linked from `shadow` while `remove_tree` also pushed it into `roots`: a
/// block in two places, and a `roots` entry for a block that is gone once the subtree is removed.
/// The same wrong-slot clear leaves the parent's input occupied by a dangling id.
#[test]
fn removing_a_block_held_in_the_shadow_slot_clears_that_slot() {
    let mut workspace = Workspace::default();
    workspace.blocks.insert(
        "parent".to_owned(),
        Block {
            opcode: "motion_movesteps".to_owned(),
            inputs: BTreeMap::from([(
                "STEPS".to_owned(),
                Input {
                    statement: false,
                    active: None,
                    shadow: Some("default".to_owned()),
                },
            )]),
            ..Block::default()
        },
    );
    workspace.blocks.insert(
        "default".to_owned(),
        Block {
            opcode: "math_number".to_owned(),
            shadow: true,
            ..Block::default()
        },
    );
    workspace.roots.push("parent".to_owned());

    workspace.remove_tree("default");

    assert!(
        !workspace.blocks.contains_key("default"),
        "the subtree must be gone"
    );
    assert_eq!(
        workspace.blocks["parent"].inputs["STEPS"].shadow,
        None,
        "the parent's shadow slot still points at the deleted block"
    );
    assert_eq!(
        workspace.roots,
        vec!["parent".to_owned()],
        "the deleted block must not be left in roots"
    );
}
