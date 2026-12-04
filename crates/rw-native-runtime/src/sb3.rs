//! Minimal pure-Rust `.sb3` (ZIP) archive builder and project fixtures for tests & benchmarks.

use std::io::Write;
use std::path::Path;

use flate2::Compression;
use flate2::write::DeflateEncoder;

/// Minimal valid 1×1 transparent SVG costume used by generated `.sb3` fixtures.
/// MD5 of this exact string is `cd21514d0531fdffb22204e0ec5ed84a` (matches Scratch's blank backdrop).
pub const BLANK_SVG: &str = r#"<svg version="1.1" width="2" height="2" viewBox="-1 -1 2 2" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
  <!-- Exported by Scratch - http://scratch.mit.edu/ -->
</svg>"#;
pub const BLANK_SVG_MD5: &str = "cd21514d0531fdffb22204e0ec5ed84a";

/// 40×40 solid red square SVG costume for stage rendering & collision tests.
pub const RED_SQUARE_SVG: &str = r##"<svg version="1.1" width="40" height="40" viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="40" height="40" fill="#ff0000"/></svg>"##;
pub const RED_SQUARE_SVG_MD5: &str = "11111111111111111111111111111111";

/// 40×40 solid blue square SVG costume for stage rendering & collision tests.
pub const BLUE_SQUARE_SVG: &str = r##"<svg version="1.1" width="40" height="40" viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="40" height="40" fill="#0000ff"/></svg>"##;
pub const BLUE_SQUARE_SVG_MD5: &str = "22222222222222222222222222222222";

/// Build a valid ZIP (`.sb3`) archive in memory from `(filename, bytes)` entries.
pub fn build_sb3_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();

    for &(name, data) in entries {
        let name_bytes = name.as_bytes();
        let crc = crc32(data);
        let compressed = deflate_raw(data);
        let (method, payload): (u16, &[u8]) = if compressed.len() < data.len() {
            (8, &compressed)
        } else {
            (0, data)
        };

        let local_header_offset = out.len() as u32;
        // Local file header
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0u16.to_le_bytes()); // general purpose bit flag
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // mod time
        out.extend_from_slice(&0u16.to_le_bytes()); // mod date
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes()); // extra len
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(payload);

        // Central directory header
        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes()); // version made by
        central.extend_from_slice(&20u16.to_le_bytes()); // version needed
        central.extend_from_slice(&0u16.to_le_bytes()); // flags
        central.extend_from_slice(&method.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes()); // mod time
        central.extend_from_slice(&0u16.to_le_bytes()); // mod date
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes()); // extra len
        central.extend_from_slice(&0u16.to_le_bytes()); // comment len
        central.extend_from_slice(&0u16.to_le_bytes()); // disk start
        central.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
        central.extend_from_slice(&0u32.to_le_bytes()); // external attrs
        central.extend_from_slice(&local_header_offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }

    let central_offset = out.len() as u32;
    let central_size = central.len() as u32;
    out.extend_from_slice(&central);

    // End of central directory record
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // disk number
    out.extend_from_slice(&0u16.to_le_bytes()); // start disk
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&central_size.to_le_bytes());
    out.extend_from_slice(&central_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // comment len
    out
}

/// Read an `.sb3` file from disk.
pub fn load_sb3_file(path: impl AsRef<Path>) -> std::io::Result<Vec<u8>> {
    std::fs::read(path)
}

/// Construct a real `.sb3` project with a sprite `Runner` that:
/// - On green flag:
///   - sets stage variable `counter` to `0` and `sum` to `0`
///   - moves to `(0, 0)`
///   - repeats `steps` times:
///     - changes `x` by `2`, `y` by `1`
///     - changes `counter` by `1`
///     - sets `sum` to `sum + counter`
pub fn build_movement_and_math_sb3(steps: u32) -> Vec<u8> {
    let project_json = serde_json::json!({
        "targets": [
            {
                "isStage": true,
                "name": "Stage",
                "variables": {
                    "var_counter": ["counter", 0],
                    "var_sum": ["sum", 0]
                },
                "lists": {},
                "broadcasts": {},
                "blocks": {},
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": BLANK_SVG_MD5,
                        "name": "backdrop1",
                        "md5ext": format!("{BLANK_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 240,
                        "rotationCenterY": 180
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 0,
                "tempo": 60,
                "videoTransparency": 50,
                "videoState": "on",
                "textToSpeechLanguage": null
            },
            {
                "isStage": false,
                "name": "Runner",
                "variables": {},
                "lists": {},
                "broadcasts": {},
                "blocks": {
                    "hat": {
                        "opcode": "event_whenflagclicked",
                        "next": "reset_pos",
                        "parent": null,
                        "inputs": {},
                        "fields": {},
                        "shadow": false,
                        "topLevel": true,
                        "x": 0,
                        "y": 0
                    },
                    "reset_pos": {
                        "opcode": "motion_gotoxy",
                        "next": "reset_counter",
                        "parent": "hat",
                        "inputs": {
                            "X": [1, [4, "0"]],
                            "Y": [1, [4, "0"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "reset_counter": {
                        "opcode": "data_setvariableto",
                        "next": "reset_sum",
                        "parent": "reset_pos",
                        "inputs": {
                            "VALUE": [1, [10, "0"]]
                        },
                        "fields": {
                            "VARIABLE": ["counter", "var_counter"]
                        },
                        "shadow": false,
                        "topLevel": false
                    },
                    "reset_sum": {
                        "opcode": "data_setvariableto",
                        "next": "loop",
                        "parent": "reset_counter",
                        "inputs": {
                            "VALUE": [1, [10, "0"]]
                        },
                        "fields": {
                            "VARIABLE": ["sum", "var_sum"]
                        },
                        "shadow": false,
                        "topLevel": false
                    },
                    "loop": {
                        "opcode": "control_repeat",
                        "next": null,
                        "parent": "reset_sum",
                        "inputs": {
                            "TIMES": [1, [6, steps.to_string()]],
                            "SUBSTACK": [2, "move_x"]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "move_x": {
                        "opcode": "motion_changexby",
                        "next": "move_y",
                        "parent": "loop",
                        "inputs": {
                            "DX": [1, [4, "2"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "move_y": {
                        "opcode": "motion_changeyby",
                        "next": "inc_counter",
                        "parent": "move_x",
                        "inputs": {
                            "DY": [1, [4, "1"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "inc_counter": {
                        "opcode": "data_changevariableby",
                        "next": "add_sum",
                        "parent": "move_y",
                        "inputs": {
                            "VALUE": [1, [4, "1"]]
                        },
                        "fields": {
                            "VARIABLE": ["counter", "var_counter"]
                        },
                        "shadow": false,
                        "topLevel": false
                    },
                    "add_sum": {
                        "opcode": "data_setvariableto",
                        "next": null,
                        "parent": "inc_counter",
                        "inputs": {
                            "VALUE": [3, "sum_expr", [10, "0"]]
                        },
                        "fields": {
                            "VARIABLE": ["sum", "var_sum"]
                        },
                        "shadow": false,
                        "topLevel": false
                    },
                    "sum_expr": {
                        "opcode": "operator_add",
                        "next": null,
                        "parent": "add_sum",
                        "inputs": {
                            "NUM1": [3, [12, "sum", "var_sum"], [4, "0"]],
                            "NUM2": [3, [12, "counter", "var_counter"], [4, "0"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    }
                },
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": BLANK_SVG_MD5,
                        "name": "costume1",
                        "md5ext": format!("{BLANK_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 1,
                        "rotationCenterY": 1
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 1,
                "visible": true,
                "x": 0,
                "y": 0,
                "size": 100,
                "direction": 90,
                "draggable": false,
                "rotationStyle": "all around"
            }
        ],
        "monitors": [],
        "extensions": [],
        "meta": {
            "semver": "3.0.0",
            "vm": "2.1.46",
            "agent": "RustWarp Native Stage 1"
        }
    });

    let json_bytes = serde_json::to_vec(&project_json).expect("serialize project.json");
    let svg_name = format!("{BLANK_SVG_MD5}.svg");
    build_sb3_zip(&[
        ("project.json", &json_bytes),
        (&svg_name, BLANK_SVG.as_bytes()),
    ])
}

/// The marker `scratch-vm` appends to a stored-settings Stage comment
/// (`reference/scratch-vm/src/engine/runtime.js:59`).
pub const CONFIG_MAGIC: &str = " // _twconfig_";

/// The two human-readable lines of a stored-settings comment
/// (`reference/scratch-vm/src/engine/runtime.js:2962`).
pub fn stored_settings_comment_text(json: &str) -> String {
    format!(
        "Configuration for https://turbowarp.org/\n\
         You can move, resize, and minimize this comment, but don't edit it by hand. \
         This comment can be deleted to remove the stored settings.\n\
         {json}{CONFIG_MAGIC}"
    )
}

/// Construct an `.sb3` whose Stage carries one stored-settings comment
/// (`json` is the `_twconfig_` payload the VM's `ExtendedJSON` produced).
///
/// The comment geometry is the one `storeProjectOptions` creates
/// (`runtime.js:2969`: `createComment(uid(), null, text, 50, 50, 350, 170, false)`).
pub fn build_stored_settings_sb3(json: &str) -> Vec<u8> {
    let project_json = serde_json::json!({
        "targets": [
            {
                "isStage": true,
                "name": "Stage",
                "variables": {},
                "lists": {},
                "broadcasts": {},
                "blocks": {},
                "comments": {
                    "stored-settings": {
                        "id": "stored-settings",
                        "blockId": null,
                        "text": stored_settings_comment_text(json),
                        "x": 50,
                        "y": 50,
                        "width": 350,
                        "height": 170,
                        "minimized": false
                    }
                },
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": BLANK_SVG_MD5,
                        "name": "backdrop1",
                        "md5ext": format!("{BLANK_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 240,
                        "rotationCenterY": 180
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 0,
                "tempo": 60,
                "videoTransparency": 50,
                "videoState": "on",
                "textToSpeechLanguage": null
            }
        ],
        "monitors": [],
        "extensions": [],
        "meta": {
            "semver": "3.0.0",
            "vm": "2.1.46",
            "agent": "RustWarp stored settings"
        }
    });

    let json_bytes = serde_json::to_vec(&project_json).expect("serialize project.json");
    let svg_name = format!("{BLANK_SVG_MD5}.svg");
    build_sb3_zip(&[
        ("project.json", &json_bytes),
        (&svg_name, BLANK_SVG.as_bytes()),
    ])
}

/// Construct a real `.sb3` compute benchmark that runs a `warp` custom block
/// executing `iterations` loop steps (e.g., 1,000,000 iterations) computing
/// `acc = acc + (i * 3 - 1)` inside TurboWarp's JS compiler + V8 JIT!
pub fn build_compute_benchmark_sb3(iterations: u32) -> Vec<u8> {
    let project_json = serde_json::json!({
        "targets": [
            {
                "isStage": true,
                "name": "Stage",
                "variables": {
                    "var_i": ["i", 0],
                    "var_acc": ["acc", 0],
                    "var_done": ["done", 0]
                },
                "lists": {},
                "broadcasts": {},
                "blocks": {
                    "hat": {
                        "opcode": "event_whenflagclicked",
                        "next": "call_bench",
                        "parent": null,
                        "inputs": {},
                        "fields": {},
                        "shadow": false,
                        "topLevel": true,
                        "x": 0,
                        "y": 0
                    },
                    "call_bench": {
                        "opcode": "procedures_call",
                        "next": "mark_done",
                        "parent": "hat",
                        "inputs": {},
                        "fields": {},
                        "shadow": false,
                        "topLevel": false,
                        "mutation": {
                            "tagName": "mutation",
                            "children": [],
                            "proccode": "run_bench",
                            "argumentids": "[]",
                            "warp": "true"
                        }
                    },
                    "mark_done": {
                        "opcode": "data_setvariableto",
                        "next": null,
                        "parent": "call_bench",
                        "inputs": {
                            "VALUE": [1, [10, "1"]]
                        },
                        "fields": {
                            "VARIABLE": ["done", "var_done"]
                        },
                        "shadow": false,
                        "topLevel": false
                    },
                    "proc_def": {
                        "opcode": "procedures_definition",
                        "next": "reset_i",
                        "parent": null,
                        "inputs": {
                            "custom_block": [1, "proc_proto"]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": true,
                        "x": 0,
                        "y": 200
                    },
                    "proc_proto": {
                        "opcode": "procedures_prototype",
                        "next": null,
                        "parent": "proc_def",
                        "inputs": {},
                        "fields": {},
                        "shadow": true,
                        "topLevel": false,
                        "mutation": {
                            "tagName": "mutation",
                            "children": [],
                            "proccode": "run_bench",
                            "argumentids": "[]",
                            "argumentnames": "[]",
                            "argumentdefaults": "[]",
                            "warp": "true"
                        }
                    },
                    "reset_i": {
                        "opcode": "data_setvariableto",
                        "next": "reset_acc",
                        "parent": "proc_def",
                        "inputs": {
                            "VALUE": [1, [4, "0"]]
                        },
                        "fields": {
                            "VARIABLE": ["i", "var_i"]
                        },
                        "shadow": false,
                        "topLevel": false
                    },
                    "reset_acc": {
                        "opcode": "data_setvariableto",
                        "next": "repeat_loop",
                        "parent": "reset_i",
                        "inputs": {
                            "VALUE": [1, [4, "0"]]
                        },
                        "fields": {
                            "VARIABLE": ["acc", "var_acc"]
                        },
                        "shadow": false,
                        "topLevel": false
                    },
                    "repeat_loop": {
                        "opcode": "control_repeat",
                        "next": null,
                        "parent": "reset_acc",
                        "inputs": {
                            "TIMES": [1, [6, iterations.to_string()]],
                            "SUBSTACK": [2, "inc_i"]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "inc_i": {
                        "opcode": "data_changevariableby",
                        "next": "update_acc",
                        "parent": "repeat_loop",
                        "inputs": {
                            "VALUE": [1, [4, "1"]]
                        },
                        "fields": {
                            "VARIABLE": ["i", "var_i"]
                        },
                        "shadow": false,
                        "topLevel": false
                    },
                    "update_acc": {
                        "opcode": "data_setvariableto",
                        "next": null,
                        "parent": "inc_i",
                        "inputs": {
                            "VALUE": [3, "add_op", [4, "0"]]
                        },
                        "fields": {
                            "VARIABLE": ["acc", "var_acc"]
                        },
                        "shadow": false,
                        "topLevel": false
                    },
                    "add_op": {
                        "opcode": "operator_add",
                        "next": null,
                        "parent": "update_acc",
                        "inputs": {
                            "NUM1": [3, [12, "acc", "var_acc"], [4, "0"]],
                            "NUM2": [3, "sub_op", [4, "0"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "sub_op": {
                        "opcode": "operator_subtract",
                        "next": null,
                        "parent": "add_op",
                        "inputs": {
                            "NUM1": [3, "mul_op", [4, "0"]],
                            "NUM2": [1, [4, "1"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "mul_op": {
                        "opcode": "operator_multiply",
                        "next": null,
                        "parent": "sub_op",
                        "inputs": {
                            "NUM1": [3, [12, "i", "var_i"], [4, "0"]],
                            "NUM2": [1, [4, "3"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    }
                },
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": BLANK_SVG_MD5,
                        "name": "backdrop1",
                        "md5ext": format!("{BLANK_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 240,
                        "rotationCenterY": 180
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 0
            }
        ],
        "monitors": [],
        "extensions": [],
        "meta": {
            "semver": "3.0.0",
            "vm": "2.1.46",
            "agent": "RustWarp Native Stage 1 Benchmark"
        }
    });

    let json_bytes = serde_json::to_vec(&project_json).expect("serialize project.json");
    let svg_name = format!("{BLANK_SVG_MD5}.svg");
    build_sb3_zip(&[
        ("project.json", &json_bytes),
        (&svg_name, BLANK_SVG.as_bytes()),
    ])
}

/// Construct a small `.sb3` project with a keyboard listener (`when space key pressed`
/// increments stage variable `presses` by `1` and moves sprite by `10`).
pub fn build_keyboard_test_sb3() -> Vec<u8> {
    let project_json = serde_json::json!({
        "targets": [
            {
                "isStage": true,
                "name": "Stage",
                "variables": {
                    "var_presses": ["presses", 0]
                },
                "lists": {},
                "broadcasts": {},
                "blocks": {},
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": BLANK_SVG_MD5,
                        "name": "backdrop1",
                        "md5ext": format!("{BLANK_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 240,
                        "rotationCenterY": 180
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 0
            },
            {
                "isStage": false,
                "name": "Cat",
                "variables": {},
                "lists": {},
                "broadcasts": {},
                "blocks": {
                    "key_hat": {
                        "opcode": "event_whenkeypressed",
                        "next": "inc_presses",
                        "parent": null,
                        "inputs": {},
                        "fields": {
                            "KEY_OPTION": ["space", null]
                        },
                        "shadow": false,
                        "topLevel": true,
                        "x": 0,
                        "y": 0
                    },
                    "inc_presses": {
                        "opcode": "data_changevariableby",
                        "next": "move_cat",
                        "parent": "key_hat",
                        "inputs": {
                            "VALUE": [1, [4, "1"]]
                        },
                        "fields": {
                            "VARIABLE": ["presses", "var_presses"]
                        },
                        "shadow": false,
                        "topLevel": false
                    },
                    "move_cat": {
                        "opcode": "motion_changexby",
                        "next": null,
                        "parent": "inc_presses",
                        "inputs": {
                            "DX": [1, [4, "10"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    }
                },
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": BLANK_SVG_MD5,
                        "name": "costume1",
                        "md5ext": format!("{BLANK_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 1,
                        "rotationCenterY": 1
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 1,
                "visible": true,
                "x": 0,
                "y": 0,
                "size": 100,
                "direction": 90,
                "draggable": false,
                "rotationStyle": "all around"
            }
        ],
        "monitors": [],
        "extensions": [],
        "meta": {
            "semver": "3.0.0",
            "vm": "2.1.46",
            "agent": "RustWarp Native Stage 1"
        }
    });

    let json_bytes = serde_json::to_vec(&project_json).expect("serialize project.json");
    let svg_name = format!("{BLANK_SVG_MD5}.svg");
    build_sb3_zip(&[
        ("project.json", &json_bytes),
        (&svg_name, BLANK_SVG.as_bytes()),
    ])
}

/// Construct a real `.sb3` project with a visible 40×40 red SVG sprite (`Box`) at `(0, 0)`.
pub fn build_svg_sprite_sb3() -> Vec<u8> {
    let project_json = serde_json::json!({
        "targets": [
            {
                "isStage": true,
                "name": "Stage",
                "variables": {},
                "lists": {},
                "broadcasts": {},
                "blocks": {},
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": BLANK_SVG_MD5,
                        "name": "backdrop1",
                        "md5ext": format!("{BLANK_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 240,
                        "rotationCenterY": 180
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 0
            },
            {
                "isStage": false,
                "name": "Box",
                "variables": {},
                "lists": {},
                "broadcasts": {},
                "blocks": {},
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": RED_SQUARE_SVG_MD5,
                        "name": "red_square",
                        "md5ext": format!("{RED_SQUARE_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 20,
                        "rotationCenterY": 20
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 1,
                "visible": true,
                "x": 0,
                "y": 0,
                "size": 100,
                "direction": 90,
                "draggable": false,
                "rotationStyle": "all around"
            }
        ],
        "monitors": [],
        "extensions": [],
        "meta": {
            "semver": "3.0.0",
            "vm": "2.1.46",
            "agent": "RustWarp Stage 2B"
        }
    });

    let json_bytes = serde_json::to_vec(&project_json).expect("serialize project.json");
    let blank_name = format!("{BLANK_SVG_MD5}.svg");
    let red_name = format!("{RED_SQUARE_SVG_MD5}.svg");
    build_sb3_zip(&[
        ("project.json", &json_bytes),
        (&blank_name, BLANK_SVG.as_bytes()),
        (&red_name, RED_SQUARE_SVG.as_bytes()),
    ])
}

/// Construct a real `.sb3` project using the Scratch Pen extension:
/// On green flag, clears the pen, sets pen color to `#00c800` and size to `8`,
/// moves to `(0, 0)`, puts pen down, executes `motion_movesteps 50`, and lifts pen up.
pub fn build_pen_motion_sb3() -> Vec<u8> {
    let project_json = serde_json::json!({
        "targets": [
            {
                "isStage": true,
                "name": "Stage",
                "variables": {},
                "lists": {},
                "broadcasts": {},
                "blocks": {},
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": BLANK_SVG_MD5,
                        "name": "backdrop1",
                        "md5ext": format!("{BLANK_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 240,
                        "rotationCenterY": 180
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 0
            },
            {
                "isStage": false,
                "name": "PenBot",
                "variables": {},
                "lists": {},
                "broadcasts": {},
                "blocks": {
                    "hat": {
                        "opcode": "event_whenflagclicked",
                        "next": "pen_clear",
                        "parent": null,
                        "inputs": {},
                        "fields": {},
                        "shadow": false,
                        "topLevel": true,
                        "x": 0,
                        "y": 0
                    },
                    "pen_clear": {
                        "opcode": "pen_clear",
                        "next": "set_color",
                        "parent": "hat",
                        "inputs": {},
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "set_color": {
                        "opcode": "pen_setPenColorToColor",
                        "next": "set_size",
                        "parent": "pen_clear",
                        "inputs": {
                            "COLOR": [1, [9, "#00c800"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "set_size": {
                        "opcode": "pen_setPenSizeTo",
                        "next": "go_origin",
                        "parent": "set_color",
                        "inputs": {
                            "SIZE": [1, [4, "8"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "go_origin": {
                        "opcode": "motion_gotoxy",
                        "next": "pen_down",
                        "parent": "set_size",
                        "inputs": {
                            "X": [1, [4, "0"]],
                            "Y": [1, [4, "0"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "pen_down": {
                        "opcode": "pen_penDown",
                        "next": "move_50",
                        "parent": "go_origin",
                        "inputs": {},
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "move_50": {
                        "opcode": "motion_movesteps",
                        "next": "pen_up",
                        "parent": "pen_down",
                        "inputs": {
                            "STEPS": [1, [4, "50"]]
                        },
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    },
                    "pen_up": {
                        "opcode": "pen_penUp",
                        "next": null,
                        "parent": "move_50",
                        "inputs": {},
                        "fields": {},
                        "shadow": false,
                        "topLevel": false
                    }
                },
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": BLANK_SVG_MD5,
                        "name": "costume1",
                        "md5ext": format!("{BLANK_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 1,
                        "rotationCenterY": 1
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 1,
                "visible": true,
                "x": 0,
                "y": 0,
                "size": 100,
                "direction": 90,
                "draggable": false,
                "rotationStyle": "all around"
            }
        ],
        "monitors": [],
        "extensions": ["pen"],
        "meta": {
            "semver": "3.0.0",
            "vm": "2.1.46",
            "agent": "RustWarp Stage 2B Pen"
        }
    });

    let json_bytes = serde_json::to_vec(&project_json).expect("serialize project.json");
    let blank_name = format!("{BLANK_SVG_MD5}.svg");
    build_sb3_zip(&[
        ("project.json", &json_bytes),
        (&blank_name, BLANK_SVG.as_bytes()),
    ])
}

/// Construct a real `.sb3` project with two 40×40 SVG sprites (`RedBox` at `(0, 0)` and
/// `BlueBox` at `(25, 0)`) overlapping by 15px for fencing & touching tests.
pub fn build_two_sprite_touching_sb3() -> Vec<u8> {
    let project_json = serde_json::json!({
        "targets": [
            {
                "isStage": true,
                "name": "Stage",
                "variables": {},
                "lists": {},
                "broadcasts": {},
                "blocks": {},
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": BLANK_SVG_MD5,
                        "name": "backdrop1",
                        "md5ext": format!("{BLANK_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 240,
                        "rotationCenterY": 180
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 0
            },
            {
                "isStage": false,
                "name": "RedBox",
                "variables": {},
                "lists": {},
                "broadcasts": {},
                "blocks": {},
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": RED_SQUARE_SVG_MD5,
                        "name": "red_square",
                        "md5ext": format!("{RED_SQUARE_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 20,
                        "rotationCenterY": 20
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 1,
                "visible": true,
                "x": 0,
                "y": 0,
                "size": 100,
                "direction": 90,
                "draggable": false,
                "rotationStyle": "all around"
            },
            {
                "isStage": false,
                "name": "BlueBox",
                "variables": {},
                "lists": {},
                "broadcasts": {},
                "blocks": {},
                "comments": {},
                "currentCostume": 0,
                "costumes": [
                    {
                        "assetId": BLUE_SQUARE_SVG_MD5,
                        "name": "blue_square",
                        "md5ext": format!("{BLUE_SQUARE_SVG_MD5}.svg"),
                        "dataFormat": "svg",
                        "rotationCenterX": 20,
                        "rotationCenterY": 20
                    }
                ],
                "sounds": [],
                "volume": 100,
                "layerOrder": 2,
                "visible": true,
                "x": 25,
                "y": 0,
                "size": 100,
                "direction": 90,
                "draggable": false,
                "rotationStyle": "all around"
            }
        ],
        "monitors": [],
        "extensions": [],
        "meta": {
            "semver": "3.0.0",
            "vm": "2.1.46",
            "agent": "RustWarp Stage 2B Touching"
        }
    });

    let json_bytes = serde_json::to_vec(&project_json).expect("serialize project.json");
    let blank_name = format!("{BLANK_SVG_MD5}.svg");
    let red_name = format!("{RED_SQUARE_SVG_MD5}.svg");
    let blue_name = format!("{BLUE_SQUARE_SVG_MD5}.svg");
    build_sb3_zip(&[
        ("project.json", &json_bytes),
        (&blank_name, BLANK_SVG.as_bytes()),
        (&red_name, RED_SQUARE_SVG.as_bytes()),
        (&blue_name, BLUE_SQUARE_SVG.as_bytes()),
    ])
}

fn deflate_raw(data: &[u8]) -> Vec<u8> {
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(data).expect("deflate write");
    enc.finish().expect("deflate finish")
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}
