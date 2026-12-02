//! OS の本人確認（Windows Hello など）。
//!
//! 「起動時に本人確認してからキーを使う」設定で使う。
//! - Windows：Windows Hello（顔・指紋・PIN）
//! - macOS：Touch ID（使えない Mac では、ログインのパスワード。Apple Watch も使える）
//! - Linux：未対応（`supported()` が false を返し、設定は選べない）

pub const ERR_UNSUPPORTED: &str = "auth_unsupported";
pub const ERR_FAILED: &str = "auth_failed";

#[cfg(windows)]
mod imp {
    use windows::core::{factory, HSTRING};
    use windows::Security::Credentials::UI::{UserConsentVerificationResult, UserConsentVerifier, UserConsentVerifierAvailability};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::WinRT::IUserConsentVerifierInterop;
    use windows_future::IAsyncOperation;

    /// この PC で Windows Hello が使える状態か（設定されているか）。
    pub fn supported() -> bool {
        let check = || -> windows::core::Result<bool> {
            let availability = UserConsentVerifier::CheckAvailabilityAsync()?.join()?;
            Ok(availability == UserConsentVerifierAvailability::Available)
        };
        check().unwrap_or(false)
    }

    /// 本人確認の画面を、アプリの窓の上に出す。通れば Ok。
    pub fn verify(hwnd: isize, message: &str) -> Result<(), String> {
        let request = || -> windows::core::Result<UserConsentVerificationResult> {
            let interop = factory::<UserConsentVerifier, IUserConsentVerifierInterop>()?;
            let operation: IAsyncOperation<UserConsentVerificationResult> = unsafe { interop.RequestVerificationForWindowAsync(HWND(hwnd as _), &HSTRING::from(message))? };
            operation.join()
        };
        match request() {
            Ok(UserConsentVerificationResult::Verified) => Ok(()),
            Ok(_) => Err(super::ERR_FAILED.to_string()),
            Err(e) => Err(format!("{}: {}", super::ERR_FAILED, e.message())),
        }
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAPolicy};

    /// 「この Mac の持ち主であること」の確認：Touch ID。使えなければ、ログインのパスワード
    const POLICY: LAPolicy = LAPolicy::DeviceOwnerAuthentication;

    /// この Mac で、本人確認が使える状態か
    pub fn supported() -> bool {
        let context = unsafe { LAContext::new() };
        unsafe { context.canEvaluatePolicy_error(POLICY) }.is_ok()
    }

    /// 本人確認の画面（Touch ID か、パスワードの入力）を出す。通れば Ok。
    /// 結果は、OS が別のスレッドで知らせてくるので、それを待つ（UI のスレッドでは呼ばないこと）
    pub fn verify(_hwnd: isize, message: &str) -> Result<(), String> {
        let context = unsafe { LAContext::new() };
        if unsafe { context.canEvaluatePolicy_error(POLICY) }.is_err() {
            return Err(super::ERR_UNSUPPORTED.to_string());
        }
        let (sender, receiver) = std::sync::mpsc::channel::<bool>();
        let reply = RcBlock::new(move |ok: Bool, _error: *mut NSError| {
            let _ = sender.send(ok.as_bool());
        });
        unsafe { context.evaluatePolicy_localizedReason_reply(POLICY, &NSString::from_str(message), &reply) };
        match receiver.recv() {
            Ok(true) => Ok(()),
            _ => Err(super::ERR_FAILED.to_string()),
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod imp {
    pub fn supported() -> bool {
        false
    }

    pub fn verify(_hwnd: isize, _message: &str) -> Result<(), String> {
        Err(super::ERR_UNSUPPORTED.to_string())
    }
}

/// この OS・この PC で本人確認が使えるか。
pub fn supported() -> bool {
    imp::supported()
}

/// 本人確認をする。OS の画面が閉じるまで待つので、UI のスレッドでは呼ばないこと。
pub fn verify(hwnd: isize, message: &str) -> Result<(), String> {
    imp::verify(hwnd, message)
}
