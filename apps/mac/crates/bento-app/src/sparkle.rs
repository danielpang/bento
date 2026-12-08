//! Sparkle 2, which downloads, verifies (EdDSA, then the code signature) and installs updates.
//! The rules live in `updates.rs`; this file only carries Sparkle's callbacks there as
//! [`Event`]s and the person's choices back as [`Request`]s.
//!
//! `scripts/package.sh` bundles `Sparkle.framework` in `Contents/Frameworks`. It is loaded at
//! run time rather than linked, so `cargo run` and a bundle packaged without it still start,
//! with updates off. The standard user driver keeps Sparkle's own windows for a check from the
//! menu; scheduled updates use its gentle reminder delegate, so the app's toast stands in for
//! Sparkle's alert. Automatic downloads stage the update to install when Bento quits (Sparkle
//! always does), and the toast's Restart runs Sparkle's immediate installation block.

use crate::updates::{Event, Request};

#[cfg(target_os = "macos")]
pub use mac::{drain, perform, policy, start};

#[cfg(not(target_os = "macos"))]
pub fn policy() -> Option<String> {
    Some(crate::updates::NOT_PACKAGED.into())
}

#[cfg(not(target_os = "macos"))]
pub fn start(_wake: impl Fn() + 'static) {}

#[cfg(not(target_os = "macos"))]
pub fn drain() -> Vec<Event> {
    Vec::new()
}

/// Whether Sparkle took the request. An install it could not start leaves the update ready.
#[cfg(not(target_os = "macos"))]
pub fn perform(_r: Request) -> bool {
    false
}

#[cfg(target_os = "macos")]
mod mac {
    use std::cell::RefCell;

    use block2::{Block, RcBlock};
    use objc2::ffi::NSInteger;
    use objc2::rc::{Allocated, Retained};
    use objc2::runtime::{AnyClass, AnyObject, NSObject, NSObjectProtocol};
    use objc2::{ClassType, MainThreadMarker, MainThreadOnly, define_class, msg_send};
    use objc2_foundation::{NSBundle, NSDictionary, NSError, NSLocalizedDescriptionKey, NSString, NSURL};

    use super::{Event, Request};
    use crate::updates;

    thread_local! {
        static CONTROLLER: RefCell<Option<(Retained<AnyObject>, Retained<Delegate>)>> = const { RefCell::new(None) };
        static EVENTS: RefCell<Vec<Event>> = const { RefCell::new(Vec::new()) };
        static INSTALL: RefCell<Option<RcBlock<dyn Fn()>>> = const { RefCell::new(None) };
        static WAKE: RefCell<Option<Box<dyn Fn()>>> = const { RefCell::new(None) };
        static STARTED: RefCell<bool> = const { RefCell::new(false) };
    }

    fn push(e: Event) {
        EVENTS.with_borrow_mut(|v| v.push(e));
        WAKE.with_borrow(|w| {
            if let Some(w) = w {
                w()
            }
        });
    }

    fn info(bundle: &NSBundle, key: &str) -> Option<String> {
        let value = bundle.objectForInfoDictionaryKey(&NSString::from_str(key))?;
        let s = value.downcast::<NSString>().ok()?;
        Some(s.to_string())
    }

    fn framework_path() -> Option<Retained<NSString>> {
        let dir = NSBundle::mainBundle().privateFrameworksPath()?;
        Some(NSString::from_str(&format!("{dir}/Sparkle.framework")))
    }

    fn current_version() -> String {
        info(&NSBundle::mainBundle(), "CFBundleShortVersionString").unwrap_or_default()
    }

    /// Why this app does not update itself, or `None` when it does.
    pub fn policy() -> Option<String> {
        let main = NSBundle::mainBundle();
        let packaged = main.bundlePath().to_string().ends_with(".app");
        let has_framework = framework_path().is_some_and(|p| std::path::Path::new(&p.to_string()).exists());
        if !packaged || !has_framework {
            return Some(updates::NOT_PACKAGED.into());
        }
        updates::disabled_reason(
            &current_version(),
            info(&main, "SUFeedURL").as_deref(),
            info(&main, "SUPublicEDKey").as_deref(),
            updates::arch(),
        )
    }

    /// Loads Sparkle and makes its updater, not yet started. `wake` runs after each event, on
    /// the main thread. The updater starts with the first request, so the launch check runs
    /// right after it starts, as Sparkle's header asks of a forced background check.
    pub fn start(wake: impl Fn() + 'static) {
        let Some(mtm) = MainThreadMarker::new() else {
            eprintln!("updates: Sparkle must start on the main thread");
            return;
        };
        if CONTROLLER.with_borrow(|c| c.is_some()) {
            return;
        }
        WAKE.set(Some(Box::new(wake)));
        let Some(framework) = framework_path().and_then(|p| NSBundle::bundleWithPath(&p)) else {
            eprintln!("updates: Sparkle.framework is missing");
            return;
        };
        let loaded: bool = unsafe { msg_send![&framework, load] };
        let Some(class) = AnyClass::get(c"SPUStandardUpdaterController").filter(|_| loaded) else {
            eprintln!("updates: Sparkle.framework did not load");
            return;
        };
        let delegate: Retained<Delegate> = unsafe { msg_send![Delegate::alloc(mtm), init] };
        let controller: Allocated<AnyObject> = unsafe { msg_send![class, alloc] };
        let controller: Option<Retained<AnyObject>> = unsafe {
            msg_send![controller, initWithStartingUpdater: false, updaterDelegate: &*delegate, userDriverDelegate: &*delegate]
        };
        match controller {
            // Sparkle holds its delegates weakly; this keeps both for the life of the app.
            Some(c) => CONTROLLER.set(Some((c, delegate))),
            None => eprintln!("updates: Sparkle's updater did not start"),
        }
    }

    pub fn drain() -> Vec<Event> {
        EVENTS.with_borrow_mut(std::mem::take)
    }

    pub fn perform(r: Request) -> bool {
        let Some(controller) = CONTROLLER.with_borrow(|c| c.as_ref().map(|(c, _)| c.clone())) else {
            push(Event::Failed);
            return false;
        };
        if !STARTED.replace(true) {
            // Reads the Info.plist keys and arms Sparkle's own six hour schedule.
            unsafe { msg_send![&controller, startUpdater] }
        }
        match r {
            Request::CheckInBackground => {
                let updater: Retained<AnyObject> = unsafe { msg_send![&controller, updater] };
                // Sparkle's advice: force a launch check only while automatic checks are on.
                let automatic: bool = unsafe { msg_send![&updater, automaticallyChecksForUpdates] };
                if automatic {
                    unsafe { msg_send![&updater, checkForUpdatesInBackground] }
                } else {
                    push(Event::Finished);
                }
                true
            }
            Request::CheckWithWindow => {
                unsafe { msg_send![&controller, checkForUpdates: None::<&AnyObject>] }
                true
            }
            Request::Install => {
                let Some(install) = INSTALL.with_borrow(|b| b.clone()) else {
                    return false;
                };
                // Sparkle asks Bento to quit (on_quit stops the server), installs, and relaunches.
                install.call(());
                true
            }
        }
    }

    fn version(item: &AnyObject) -> String {
        let v: Retained<NSString> = unsafe { msg_send![item, displayVersionString] };
        v.to_string()
    }

    /// The feed's update, checked against `updates::vet` before Sparkle downloads anything.
    fn vet(item: &AnyObject) -> Result<(), String> {
        let version: Retained<NSString> = unsafe { msg_send![item, versionString] };
        let url: Option<Retained<NSURL>> = unsafe { msg_send![item, fileURL] };
        let url = url.and_then(|u| u.absoluteString()).map(|s| s.to_string()).unwrap_or_default();
        updates::vet(&version.to_string(), &self::version(item), &url, &current_version(), updates::arch())
    }

    fn refusal(message: &str) -> Retained<NSError> {
        let text = NSString::from_str(message);
        let info = NSDictionary::<NSString, AnyObject>::from_slices(&[unsafe { NSLocalizedDescriptionKey }], &[text.as_ref()]);
        let domain = NSString::from_str("ai.usebento.mac.updates");
        unsafe { msg_send![NSError::class(), errorWithDomain: &*domain, code: 1 as NSInteger, userInfo: &*info] }
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "BentoSparkleDelegate"]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        /// SPUStandardUserDriverDelegate: gentle reminders.
        impl Delegate {
            #[unsafe(method(supportsGentleScheduledUpdateReminders))]
            fn supports_gentle_reminders(&self) -> bool {
                true
            }

            /// A scheduled update is the toast's, never Sparkle's alert over the person's work.
            #[unsafe(method(standardUserDriverShouldHandleShowingScheduledUpdate:andInImmediateFocus:))]
            fn should_handle_scheduled(&self, _update: &AnyObject, _immediate: bool) -> bool {
                false
            }

            #[unsafe(method(standardUserDriverWillHandleShowingUpdate:forUpdate:state:))]
            fn will_handle_showing(&self, handled: bool, update: &AnyObject, _state: &AnyObject) {
                if !handled {
                    push(Event::Available(version(update)));
                }
            }

            /// The person opened Sparkle's window for the update (the toast's Update, or the
            /// menu): the toast goes.
            #[unsafe(method(standardUserDriverDidReceiveUserAttentionForUpdate:))]
            fn did_receive_attention(&self, _update: &AnyObject) {
                push(Event::Attended);
            }

            #[unsafe(method(standardUserDriverWillFinishUpdateSession))]
            fn will_finish_session(&self) {
                push(Event::SessionEnded);
            }
        }

        /// SPUUpdaterDelegate.
        impl Delegate {
            #[unsafe(method(updater:shouldProceedWithUpdate:updateCheck:error:))]
            fn should_proceed(&self, _updater: &AnyObject, item: &AnyObject, _check: NSInteger, error: *mut *mut NSError) -> bool {
                match vet(item) {
                    Ok(()) => true,
                    Err(why) => {
                        eprintln!("updates: refused, {why}");
                        if !error.is_null() {
                            unsafe { *error = Retained::autorelease_ptr(refusal(&why)) };
                        }
                        false
                    }
                }
            }

            #[unsafe(method(updater:didFindValidUpdate:))]
            fn found(&self, _updater: &AnyObject, item: &AnyObject) {
                push(Event::Found(version(item)));
            }

            #[unsafe(method(updaterDidNotFindUpdate:error:))]
            fn not_found(&self, _updater: &AnyObject, _error: &NSError) {
                push(Event::UpToDate);
            }

            #[unsafe(method(updater:failedToDownloadUpdate:error:))]
            fn failed_to_download(&self, _updater: &AnyObject, _item: &AnyObject, error: &NSError) {
                eprintln!("updates: download failed: {}", error.localizedDescription());
                push(Event::Failed);
            }

            #[unsafe(method(updater:didAbortWithError:))]
            fn aborted(&self, _updater: &AnyObject, error: &NSError) {
                eprintln!("updates: {}", error.localizedDescription());
                push(Event::Failed);
            }

            #[unsafe(method(updater:didFinishUpdateCycleForUpdateCheck:error:))]
            fn finished(&self, _updater: &AnyObject, _check: NSInteger, _error: Option<&NSError>) {
                push(Event::Finished);
            }

            /// Downloaded and staged. Returning true keeps Sparkle from presenting it later: the
            /// toast's Restart calls the block, and quitting installs it as Sparkle always does.
            #[unsafe(method(updater:willInstallUpdateOnQuit:immediateInstallationBlock:))]
            fn will_install_on_quit(&self, _updater: &AnyObject, item: &AnyObject, install: &Block<dyn Fn()>) -> bool {
                INSTALL.set(Some(install.copy()));
                push(Event::Ready(version(item)));
                true
            }
        }
    );
}
