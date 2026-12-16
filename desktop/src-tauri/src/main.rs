// The generated Tauri entry point and the plugin registration only (AC-21).
// All logic is in TypeScript: desktop/src (tested) and desktop/ui (adapters).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .run(tauri::generate_context!())
        .expect("error while running the codeplant app");
}
