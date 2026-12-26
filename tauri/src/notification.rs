use tauri::Manager;

#[cfg(windows)]
const MESSAGE_NOTIFICATION_CLICK_EVENT: &str = "message-notification-click";

// Shows a message's notification with its text and, on Windows, the given avatar. On Windows a click on it brings up the window that asked for it
// and tells its page which message to open; the notification plugin reports no clicks on desktop.
#[tauri::command]
#[cfg_attr(not(windows), allow(unused_variables))]
pub async fn show_message_notification(
  window: tauri::WebviewWindow,
  title: String,
  body: String,
  chat_id: String,
  message_id: i64,
  is_silent: bool,
  avatar: Option<Vec<u8>>,
  avatar_peer_id: Option<String>,
) -> Result<(), String> {
  #[cfg(windows)]
  {
    use tauri::Emitter;
    use tauri_winrt_notification::{IconCrop, Toast};

    let app = window.app_handle().clone();
    let window_label = window.label().to_string();

    let mut toast = Toast::new(&get_app_id(&app)).title(&title).text1(&body);
    if is_silent {
      toast = toast.sound(None);
    }
    if let (Some(avatar), Some(peer_id)) = (avatar, avatar_peer_id) {
      match save_avatar(&app, &avatar, &peer_id) {
        Ok(avatar_path) => toast = toast.icon(&avatar_path, IconCrop::Circular, ""),
        Err(err) => log::error!("Failed to save a notification avatar: {err}"),
      }
    }

    toast
      .on_activated(move |_| {
        if let Some(window) = app.get_webview_window(&window_label) {
          window.unminimize().unwrap_or_default();
          window.show().unwrap_or_default();
          window.set_focus().unwrap_or_default();
          window
            .emit_to(
              window.label(),
              MESSAGE_NOTIFICATION_CLICK_EVENT,
              serde_json::json!({ "chatId": chat_id, "messageId": message_id }),
            )
            .unwrap_or_default();
        }
        Ok(())
      })
      .show()
      .map_err(|err| err.to_string())
  }

  #[cfg(not(windows))]
  {
    use tauri_plugin_notification::NotificationExt;

    window
      .app_handle()
      .notification()
      .builder()
      .title(title)
      .body(body)
      .show()
      .map_err(|err| err.to_string())
  }
}

// Windows reads a notification's picture from a file, and may do so after the notification is shown,
// so each peer keeps a file of its own
#[cfg(windows)]
fn save_avatar(app: &tauri::AppHandle, avatar: &[u8], peer_id: &str) -> Result<std::path::PathBuf, String> {
  const AVATAR_DIR_NAME: &str = "notification-avatars";

  let file_name: String = peer_id.chars().filter(|c| c.is_ascii_digit() || *c == '-').collect();
  if file_name.is_empty() {
    return Err(format!("Unexpected peer id: {peer_id}"));
  }

  let avatar_dir = app
    .path()
    .app_local_data_dir()
    .map_err(|err| err.to_string())?
    .join(AVATAR_DIR_NAME);
  let avatar_path = avatar_dir.join(format!("{file_name}.jpg"));
  std::fs::create_dir_all(&avatar_dir).map_err(|err| err.to_string())?;
  std::fs::write(&avatar_path, avatar).map_err(|err| err.to_string())?;

  Ok(avatar_path)
}

// Windows shows a notification only for an app id it knows, under the name and icon registered for that id.
// The app registers its own id for the user, so a build that no installer set up needs nothing else.
// Without the registration the notification goes under the id of PowerShell, as the notification plugin does.
#[cfg(windows)]
fn get_app_id(app: &tauri::AppHandle) -> String {
  use std::sync::OnceLock;
  use tauri_winrt_notification::Toast;

  static APP_ID: OnceLock<String> = OnceLock::new();

  APP_ID
    .get_or_init(|| match register_app_id(app) {
      Ok(app_id) => app_id,
      Err(err) => {
        log::error!("Failed to register the app id for notifications: {err}");
        Toast::POWERSHELL_APP_ID.to_string()
      }
    })
    .clone()
}

#[cfg(windows)]
fn register_app_id(app: &tauri::AppHandle) -> Result<String, String> {
  const ICON: &[u8] = include_bytes!("../icons/128x128.png");
  const ICON_FILE_NAME: &str = "notification-icon.png";

  let app_id = app.config().identifier.clone();
  let display_name = app.config().product_name.clone().unwrap_or_else(|| app_id.clone());

  let icon_dir = app.path().app_local_data_dir().map_err(|err| err.to_string())?;
  let icon_path = icon_dir.join(ICON_FILE_NAME);
  std::fs::create_dir_all(&icon_dir).map_err(|err| err.to_string())?;
  std::fs::write(&icon_path, ICON).map_err(|err| err.to_string())?;

  let key = windows_registry::CURRENT_USER
    .create(format!("Software\\Classes\\AppUserModelId\\{app_id}"))
    .map_err(|err| err.to_string())?;
  key.set_string("DisplayName", &display_name).map_err(|err| err.to_string())?;
  key
    .set_string("IconUri", icon_path.to_string_lossy().as_ref())
    .map_err(|err| err.to_string())?;

  Ok(app_id)
}
