use tokio::sync::mpsc::UnboundedSender;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HotkeyAction {
    ToggleOverlayVisible,
    ToggleOverlayLocked,
    ToggleOverlayStyle,
    OffsetMinus100,
    OffsetPlus100,
}

const ID_TOGGLE_VISIBLE: i32 = 1;
const ID_TOGGLE_LOCKED: i32 = 2;
const ID_TOGGLE_STYLE: i32 = 3;
const ID_OFFSET_MINUS: i32 = 4;
const ID_OFFSET_PLUS: i32 = 5;

#[cfg(target_os = "windows")]
pub fn spawn_global_hotkeys(tx: UnboundedSender<HotkeyAction>) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT,
        VK_H, VK_K, VK_L, VK_LEFT, VK_RIGHT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetMessageW, MSG, WM_HOTKEY};

    std::thread::Builder::new()
        .name("lyre-hotkeys".into())
        .spawn(move || unsafe {
            let mods: HOT_KEY_MODIFIERS = MOD_CONTROL | MOD_ALT | MOD_NOREPEAT;
            let bindings = [
                (ID_TOGGLE_VISIBLE, VK_H.0 as u32),
                (ID_TOGGLE_LOCKED, VK_L.0 as u32),
                (ID_TOGGLE_STYLE, VK_K.0 as u32),
                (ID_OFFSET_MINUS, VK_LEFT.0 as u32),
                (ID_OFFSET_PLUS, VK_RIGHT.0 as u32),
            ];
            for (id, vk) in bindings {
                let _ = RegisterHotKey(HWND(std::ptr::null_mut()), id, mods, vk);
            }

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, HWND(std::ptr::null_mut()), 0, 0).as_bool() {
                if msg.message == WM_HOTKEY {
                    let action = match msg.wParam.0 as i32 {
                        ID_TOGGLE_VISIBLE => Some(HotkeyAction::ToggleOverlayVisible),
                        ID_TOGGLE_LOCKED => Some(HotkeyAction::ToggleOverlayLocked),
                        ID_TOGGLE_STYLE => Some(HotkeyAction::ToggleOverlayStyle),
                        ID_OFFSET_MINUS => Some(HotkeyAction::OffsetMinus100),
                        ID_OFFSET_PLUS => Some(HotkeyAction::OffsetPlus100),
                        _ => None,
                    };
                    if let Some(act) = action {
                        if tx.send(act).is_err() {
                            break;
                        }
                    }
                }
            }

            for (id, _) in bindings {
                let _ = UnregisterHotKey(HWND(std::ptr::null_mut()), id);
            }
        })
        .ok();
}

#[cfg(not(target_os = "windows"))]
pub fn spawn_global_hotkeys(_tx: UnboundedSender<HotkeyAction>) {}
