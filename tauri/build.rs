fn main() {
  tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
    tauri_build::AppManifest::new().commands(&[
      "mark_title_bar_overlay",
      "set_notifications_count",
      "set_window_title",
      "open_new_window_cmd",
      "close_popup_window",
      "save_current_url",
      "set_menu_translations",
      "show_message_notification",
    ]),
  ))
  .expect("Failed to build Tauri application")
}
