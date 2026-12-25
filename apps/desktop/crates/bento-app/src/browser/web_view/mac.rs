//! WebKit's web view. Everything here runs on the main thread, where Rune
//! runs every handler.

use std::cell::{Cell, RefCell};

use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject, Sel};
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSApplication, NSAutoresizingMaskOptions, NSBitmapImageFileType, NSBitmapImageRep, NSEvent, NSImage, NSMenu, NSMenuItem, NSModalResponse, NSModalResponseOK, NSOpenPanel,
    NSUserInterfaceItemIdentification, NSView, NSWorkspace,
};
use objc2_foundation::{
    NSArray, NSBundle, NSDataBase64EncodingOptions, NSDate, NSDictionary, NSError, NSHTTPCookie, NSHTTPCookieDomain, NSHTTPCookieExpires, NSHTTPCookieName, NSHTTPCookiePath, NSHTTPCookieSameSiteLax,
    NSHTTPCookieSameSitePolicy, NSHTTPCookieSameSiteStrict, NSHTTPCookieSecure, NSHTTPCookieValue, NSMutableDictionary, NSNumber, NSPoint, NSRect, NSSize, NSString, NSURL,
    NSURLRequest, NSUndoManager,
};
use objc2_web_kit::{
    WKContentWorld, WKFrameInfo, WKNavigation, WKNavigationAction, WKNavigationActionPolicy, WKNavigationDelegate, WKNavigationResponse, WKNavigationResponsePolicy,
    WKOpenPanelParameters, WKSnapshotConfiguration, WKUIDelegate, WKWebView, WKWebViewConfiguration, WKWebsiteDataStore, WKWindowFeatures,
};
use rune::NativeView;
use rune::raw_window_handle::{HasWindowHandle, RawWindowHandle};

use super::Shown;
use crate::browser::cookies::{Cookie, SameSite};

/// Sites judge a browser by this, and a web view alone names none.
const BROWSER_NAME: &str = "Version/18.6 Safari/605.1.15";
/// A page an agent works before the panel shows it is laid out at this size.
const UNSEEN_SIZE: NSSize = NSSize::new(1024.0, 768.0);
const PICTURE_MAX_WIDTH: f64 = 1024.0;

const NS_URL_ERROR_CANCELLED: isize = -999;
/// WebKit's own code for a load a policy decision interrupted.
const INTERRUPTED_BY_POLICY: isize = 102;

/// WebKit's name for the item that hands a link to `createWebViewWithConfiguration`.
const OPEN_LINK_IN_NEW_WINDOW: &str = "WKMenuItemIdentifierOpenLinkInNewWindow";

struct PageIvars {
    /// The next window the page opens is a link for the person's default browser.
    outside: Cell<bool>,
    /// The page's own, or it would share the window's and undo what another tab did.
    undo: Retained<NSUndoManager>,
}

define_class!(
    // SAFETY: WKWebView may be subclassed, and PageView does not implement Drop.
    #[unsafe(super(WKWebView))]
    #[thread_kind = MainThreadOnly]
    #[name = "BentoPageView"]
    #[ivars = PageIvars]
    struct PageView;

    unsafe impl NSObjectProtocol for PageView {}

    impl PageView {
        #[unsafe(method_id(undoManager))]
        fn undo_manager(&self) -> Option<Retained<NSUndoManager>> {
            Some(self.ivars().undo.clone())
        }

        // WebKit leaves these two to the window, and Rune's view is in between and takes them.
        #[unsafe(method(undo:))]
        fn undo(&self, _sender: Option<&AnyObject>) {
            self.ivars().undo.undo();
        }

        #[unsafe(method(redo:))]
        fn redo(&self, _sender: Option<&AnyObject>) {
            self.ivars().undo.redo();
        }

        #[unsafe(method(willOpenMenu:withEvent:))]
        fn will_open_menu(&self, menu: &NSMenu, event: &NSEvent) {
            // SAFETY: the superclass's own method, with the arguments AppKit passed.
            let () = unsafe { msg_send![super(self), willOpenMenu: menu, withEvent: event] };
            self.ivars().outside.set(false);
            self.offer_default_browser(menu);
        }

        #[unsafe(method(bentoOpenLinkOutside:))]
        fn open_link_outside(&self, item: &NSMenuItem) {
            let Some(webkits) = item.representedObject().and_then(|o| o.downcast::<NSMenuItem>().ok()) else { return };
            let Some(action) = webkits.action() else { return };
            self.ivars().outside.set(true);
            // SAFETY: WebKit's own item, sent as a click on it would be.
            unsafe { NSApplication::sharedApplication(self.mtm()).sendAction_to_from(action, webkits.target().as_deref(), Some(&webkits)) };
        }
    }
);

impl PageView {
    fn new(frame: NSRect, configuration: &WKWebViewConfiguration, mtm: MainThreadMarker) -> Retained<PageView> {
        let this = PageView::alloc(mtm).set_ivars(PageIvars { outside: Cell::new(false), undo: NSUndoManager::new(mtm) });
        // SAFETY: WKWebView's designated initializer.
        unsafe { msg_send![super(this), initWithFrame: frame, configuration: configuration] }
    }

    /// WebKit does not say which link was clicked, so the new item presses WebKit's own and catches the window it opens.
    fn offer_default_browser(&self, menu: &NSMenu) {
        let named = |item: &NSMenuItem| item.identifier().is_some_and(|id| id.to_string() == OPEN_LINK_IN_NEW_WINDOW);
        let Some((index, webkits)) = (0..menu.numberOfItems()).filter_map(|n| Some((n, menu.itemAtIndex(n)?))).find(|(_, item)| named(item)) else { return };
        webkits.setTitle(&NSString::from_str("Open Link in New Tab"));
        let item = NSMenuItem::new(self.mtm());
        item.setTitle(&NSString::from_str(crate::browser::OPEN_OUTSIDE));
        // SAFETY: this view answers the action, and outlives its own menu.
        unsafe {
            item.setTarget(Some(self));
            item.setAction(Some(sel!(bentoOpenLinkOutside:)));
            item.setRepresentedObject(Some(&webkits));
        }
        menu.insertItem_atIndex(&item, index + 1);
    }
}

define_class!(
    // SAFETY: NSView may be subclassed, and PageShell does not implement Drop.
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[name = "BentoPageShell"]
    /// Holds the page. WebKit offers the responder chain each key the page did not use, and gives a ⌘ key to
    /// the menus only if nothing there takes it. Rune's view takes everything, so the shell goes around it.
    struct PageShell;

    unsafe impl NSObjectProtocol for PageShell {}

    impl PageShell {
        #[unsafe(method(doCommandBySelector:))]
        fn do_command(&self, command: Sel) {
            match self.window() {
                // SAFETY: a responder's own method, with the selector AppKit passed.
                Some(window) if command == sel!(noop:) => unsafe { msg_send![&*window, doCommandBySelector: command] },
                // SAFETY: the superclass's own method.
                _ => unsafe { msg_send![super(self), doCommandBySelector: command] },
            }
        }
    }
);

impl PageShell {
    fn around(page: &PageView) -> Retained<PageShell> {
        let this = PageShell::alloc(page.mtm()).set_ivars(());
        // SAFETY: NSView's designated initializer.
        let shell: Retained<PageShell> = unsafe { msg_send![super(this), initWithFrame: page.frame()] };
        page.setAutoresizingMask(NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable);
        shell.addSubview(page);
        shell
    }
}

/// Opens an address a page named in the person's default browser.
fn open_outside(url: &NSURL) {
    let scheme = url.scheme().map(|s| s.to_string().to_lowercase());
    if matches!(scheme.as_deref(), Some("http" | "https")) {
        NSWorkspace::sharedWorkspace().openURL(url);
    }
}

#[derive(Default)]
struct Ivars {
    failure: RefCell<Option<String>>,
    /// An agent has been told of the failure, which stays on screen for the person.
    told: Cell<bool>,
    /// Pages this one opened in a window of their own.
    opened: RefCell<Vec<WebView>>,
    /// The page closed its own window.
    closed: Cell<bool>,
    /// A file a page pointed at, which is not shown or saved here.
    file: RefCell<Option<String>>,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and Delegate does not implement Drop.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "BentoWebViewDelegate"]
    #[ivars = Ivars]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl WKNavigationDelegate for Delegate {
        /// Pages stay on the web: any other scheme would open an app or a file.
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        fn decide_action(&self, _view: &WKWebView, action: &WKNavigationAction, decide: &DynBlock<dyn Fn(WKNavigationActionPolicy)>) {
            let url = unsafe { action.request() }.URL();
            if unsafe { action.shouldPerformDownload() } {
                self.found_file(url);
                return decide.call((WKNavigationActionPolicy::Cancel,));
            }
            let scheme = url.and_then(|u| u.scheme()).map(|s| s.to_string().to_lowercase());
            let web = matches!(scheme.as_deref(), None | Some("http" | "https" | "about" | "blob" | "data"));
            decide.call((if web { WKNavigationActionPolicy::Allow } else { WKNavigationActionPolicy::Cancel },));
        }

        #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
        fn decide_response(&self, _view: &WKWebView, response: &WKNavigationResponse, decide: &DynBlock<dyn Fn(WKNavigationResponsePolicy)>) {
            if unsafe { response.canShowMIMEType() } {
                return decide.call((WKNavigationResponsePolicy::Allow,));
            }
            self.found_file(unsafe { response.response() }.URL());
            decide.call((WKNavigationResponsePolicy::Cancel,));
        }

        #[unsafe(method(webView:didStartProvisionalNavigation:))]
        fn started(&self, _view: &WKWebView, _navigation: Option<&WKNavigation>) {
            self.ivars().failure.replace(None);
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn failed_to_start(&self, _view: &WKWebView, _navigation: Option<&WKNavigation>, error: &NSError) {
            self.fail_with(error);
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        fn failed(&self, _view: &WKWebView, _navigation: Option<&WKNavigation>, error: &NSError) {
            self.fail_with(error);
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn crashed(&self, _view: &WKWebView) {
            self.fail("The page stopped working. Reload it.".into());
        }
    }

    unsafe impl WKUIDelegate for Delegate {
        /// WebKit loads the page in the view returned, which keeps the two connected for sign in windows.
        #[unsafe(method_id(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
        fn open_window(&self, view: &WKWebView, configuration: &WKWebViewConfiguration, action: &WKNavigationAction, _features: &WKWindowFeatures) -> Option<Retained<WKWebView>> {
            self.new_window(view, configuration, action)
        }

        #[unsafe(method(webViewDidClose:))]
        fn closed(&self, _view: &WKWebView) {
            self.ivars().closed.set(true);
        }

        #[unsafe(method(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn alert(&self, view: &WKWebView, message: &NSString, frame: &WKFrameInfo, done: &DynBlock<dyn Fn()>) {
            let done = done.copy();
            self.ask(view, message, frame, false, move |_| done.call(()));
        }

        #[unsafe(method(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn confirm(&self, view: &WKWebView, message: &NSString, frame: &WKFrameInfo, done: &DynBlock<dyn Fn(objc2::runtime::Bool)>) {
            let done = done.copy();
            self.ask(view, message, frame, true, move |yes| done.call((yes.into(),)));
        }

        #[unsafe(method(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:))]
        fn choose_files(&self, view: &WKWebView, parameters: &WKOpenPanelParameters, _frame: &WKFrameInfo, done: &DynBlock<dyn Fn(*mut NSArray<NSURL>)>) {
            let Some(window) = view.window() else { return done.call((std::ptr::null_mut(),)) };
            let panel = NSOpenPanel::openPanel(self.mtm());
            panel.setAllowsMultipleSelection(unsafe { parameters.allowsMultipleSelection() });
            panel.setCanChooseDirectories(unsafe { parameters.allowsDirectories() });
            let (done, chosen) = (done.copy(), panel.clone());
            let finished = RcBlock::new(move |answer: NSModalResponse| {
                let urls = (answer == NSModalResponseOK).then(|| chosen.URLs());
                done.call((urls.as_deref().map_or(std::ptr::null_mut(), |u| std::ptr::from_ref(u).cast_mut()),));
            });
            panel.beginSheetModalForWindow_completionHandler(&window, &finished);
        }
    }
);

impl Delegate {
    fn new(mtm: MainThreadMarker) -> Retained<Delegate> {
        let this = Delegate::alloc(mtm).set_ivars(Ivars::default());
        // SAFETY: NSObject's init takes no arguments and returns the object.
        unsafe { msg_send![super(this), init] }
    }

    fn new_window(&self, view: &WKWebView, configuration: &WKWebViewConfiguration, action: &WKNavigationAction) -> Option<Retained<WKWebView>> {
        if view.downcast_ref::<PageView>().is_some_and(|page| page.ivars().outside.take()) {
            if let Some(url) = unsafe { action.request() }.URL() {
                open_outside(&url);
            }
            return None;
        }
        let web = WebView::with(configuration, self.mtm());
        let view = web.0.view.clone();
        self.ivars().opened.borrow_mut().push(web);
        Some(view.into_super())
    }

    fn found_file(&self, url: Option<Retained<NSURL>>) {
        self.ivars().file.replace(url.and_then(|u| u.absoluteString()).map(|u| u.to_string()));
    }

    fn fail(&self, why: String) {
        self.ivars().failure.replace(Some(why));
        self.ivars().told.set(false);
    }

    fn fail_with(&self, error: &NSError) {
        if !matches!(error.code(), NS_URL_ERROR_CANCELLED | INTERRUPTED_BY_POLICY) {
            self.fail(error.localizedDescription().to_string());
        }
    }

    /// A page's own question, as a sheet that names the site. With no window to ask in, the answer is no.
    fn ask(&self, view: &WKWebView, message: &NSString, frame: &WKFrameInfo, choice: bool, done: impl Fn(bool) + 'static) {
        let Some(window) = view.window().filter(|_| !view.isHiddenOrHasHiddenAncestor()) else { return done(false) };
        let host = unsafe { frame.securityOrigin().host() };
        let alert = NSAlert::new(self.mtm());
        alert.setMessageText(&NSString::from_str(&format!("{host} says")));
        alert.setInformativeText(message);
        alert.addButtonWithTitle(&NSString::from_str("OK"));
        if choice {
            alert.addButtonWithTitle(&NSString::from_str("Cancel"));
        }
        let finished = RcBlock::new(move |answer: NSModalResponse| done(answer == NSAlertFirstButtonReturn));
        alert.beginSheetModalForWindow_completionHandler(&window, Some(&finished));
    }
}

/// A hold on a page. Work in progress keeps one, so its answer can say where the page is.
#[derive(Clone)]
struct Page {
    view: Retained<PageView>,
    shell: Retained<PageShell>,
    /// The view holds its delegate weakly.
    delegate: Retained<Delegate>,
}

/// A tab's page, taken down with the tab.
pub struct WebView(Page);

fn main_thread() -> MainThreadMarker {
    MainThreadMarker::new().expect("web pages are worked on the main thread")
}

impl WebView {
    pub fn new() -> WebView {
        let mtm = main_thread();
        // SAFETY: plain construction and setters, on the main thread.
        let configuration = unsafe {
            let c = WKWebViewConfiguration::new(mtm);
            c.setApplicationNameForUserAgent(Some(&NSString::from_str(BROWSER_NAME)));
            c
        };
        WebView::with(&configuration, mtm)
    }

    fn with(configuration: &WKWebViewConfiguration, mtm: MainThreadMarker) -> WebView {
        let frame = NSRect::new(NSPoint::new(0.0, 0.0), UNSEEN_SIZE);
        let delegate = Delegate::new(mtm);
        // SAFETY: the delegate outlives the view's use of it, in this struct.
        let view = unsafe {
            let v = PageView::new(frame, configuration, mtm);
            v.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            v.setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            v.setAllowsBackForwardNavigationGestures(true);
            v.setAllowsMagnification(true);
            v
        };
        WebView(Page { shell: PageShell::around(&view), view, delegate })
    }

    pub fn load(&self, url: &str) {
        self.0.delegate.ivars().failure.replace(None);
        // Encoded first: older systems refuse an address with a space or an accent in it.
        let encoded = url::Url::parse(url).map_or_else(|_| url.to_owned(), String::from);
        match NSURL::URLWithString(&NSString::from_str(&encoded)) {
            Some(url) => {
                unsafe { self.0.view.loadRequest(&NSURLRequest::requestWithURL(&url)) };
            }
            None => self.0.delegate.fail("This is not a web address.".into()),
        }
    }

    pub fn shown(&self) -> Shown {
        self.0.shown()
    }

    /// The failure, once.
    pub fn take_failure(&self) -> Option<String> {
        let ivars = self.0.delegate.ivars();
        ivars.failure.borrow().clone().filter(|_| !ivars.told.replace(true))
    }

    pub fn take_opened(&self) -> Vec<WebView> {
        self.0.delegate.ivars().opened.take()
    }

    pub fn take_closed(&self) -> bool {
        self.0.delegate.ivars().closed.take()
    }

    pub fn take_file(&self) -> Option<String> {
        self.0.delegate.ivars().file.take()
    }

    /// Puts the page in the panel's slot, which sizes it from then on.
    pub fn attach(&self, slot: &NativeView) {
        let Ok(handle) = slot.window_handle() else { return };
        let RawWindowHandle::AppKit(handle) = handle.as_raw() else { return };
        // SAFETY: the slot's container is a live NSView for as long as the slot is, which the caller holds.
        let container: &NSView = unsafe { handle.ns_view.cast().as_ref() };
        if unsafe { self.0.shell.superview() }.is_none_or(|v| !std::ptr::eq(&*v, container)) {
            self.0.shell.setFrame(container.bounds());
            container.addSubview(&self.0.shell);
        }
    }

    pub fn back(&self) {
        unsafe { self.0.view.goBack() };
    }

    pub fn forward(&self) {
        unsafe { self.0.view.goForward() };
    }

    pub fn reload(&self) {
        self.0.delegate.ivars().failure.replace(None);
        unsafe { self.0.view.reload() };
    }

    pub fn stop(&self) {
        unsafe { self.0.view.stopLoading() };
    }

    /// Runs `script` in a world of its own, which the page's scripts cannot see into.
    pub fn evaluate(&self, script: &str, done: impl FnOnce(Shown, Result<String, String>) + 'static) {
        let (web, done) = (self.0.clone(), Cell::new(Some(done)));
        let finished = RcBlock::new(move |value: *mut AnyObject, error: *mut NSError| {
            let Some(done) = done.take() else { return };
            // SAFETY: WebKit passes nil or a live object to each.
            let said = match (unsafe { value.as_ref() }, unsafe { error.as_ref() }) {
                (_, Some(e)) => Err(format!("The page could not be worked: {}", e.localizedDescription())),
                (Some(v), None) => v.downcast_ref::<NSString>().map(|s| s.to_string()).ok_or_else(|| "The page did not answer.".to_owned()),
                (None, None) => Err("The page did not answer.".into()),
            };
            done(web.shown(), said);
        });
        // SAFETY: the block is `'static` and copied by WebKit.
        unsafe {
            // Not a named world: WebKit empties one between calls, and the numbers of the last read with it.
            let world = WKContentWorld::defaultClientWorld(main_thread());
            self.0.view.evaluateJavaScript_inFrame_inContentWorld_completionHandler(&NSString::from_str(script), None, &world, Some(&finished));
        }
    }

    /// A JPEG of what the page shows, in base64.
    pub fn picture(&self, done: impl FnOnce(Shown, Result<String, String>) + 'static) {
        let (web, done) = (self.0.clone(), Cell::new(Some(done)));
        let finished = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
            let Some(done) = done.take() else { return };
            // SAFETY: WebKit passes nil or a live object to each.
            let picture = match (unsafe { image.as_ref() }, unsafe { error.as_ref() }) {
                (Some(i), None) => jpeg(i).ok_or_else(|| "The page could not be pictured.".to_owned()),
                (_, Some(e)) => Err(format!("The page could not be pictured: {}", e.localizedDescription())),
                (None, None) => Err("The page could not be pictured.".into()),
            };
            done(web.shown(), picture);
        });
        // SAFETY: the block is `'static` and copied by WebKit.
        unsafe {
            let configuration = WKSnapshotConfiguration::new(main_thread());
            if self.0.view.bounds().size.width > PICTURE_MAX_WIDTH {
                configuration.setSnapshotWidth(Some(&NSNumber::new_f64(PICTURE_MAX_WIDTH)));
            }
            self.0.view.takeSnapshotWithConfiguration_completionHandler(Some(&configuration), &finished);
        }
    }
}

impl Page {
    fn shown(&self) -> Shown {
        let v = &self.view;
        // SAFETY: getters, on the main thread.
        unsafe {
            Shown {
                url: v.URL().and_then(|u| u.absoluteString()).map(|u| u.to_string()).filter(|u| u != "about:blank").unwrap_or_default(),
                title: v.title().map(|t| t.to_string()).unwrap_or_default(),
                loading: v.isLoading(),
                can_back: v.canGoBack(),
                can_forward: v.canGoForward(),
                failure: self.delegate.ivars().failure.borrow().clone(),
            }
        }
    }
}

impl Drop for WebView {
    fn drop(&mut self) {
        unsafe { self.0.view.stopLoading() };
        self.0.shell.removeFromSuperview();
    }
}

fn jpeg(image: &NSImage) -> Option<String> {
    let tiff = image.TIFFRepresentation()?;
    let bitmap = NSBitmapImageRep::imageRepWithData(&tiff)?;
    // SAFETY: an empty dictionary is valid properties.
    let data = unsafe { bitmap.representationUsingType_properties(NSBitmapImageFileType::JPEG, &NSDictionary::new()) }?;
    Some(data.base64EncodedStringWithOptions(NSDataBase64EncodingOptions(0)).to_string())
}

fn store() -> Retained<WKWebsiteDataStore> {
    // SAFETY: called on the main thread.
    unsafe { WKWebsiteDataStore::defaultDataStore(main_thread()) }
}

/// Adds cookies to the ones every tab shares. Returns how many WebKit accepted as cookies.
pub fn add_cookies(cookies: &[Cookie]) -> usize {
    let jar = unsafe { store().httpCookieStore() };
    let mut added = 0;
    for cookie in cookies.iter().filter_map(http_cookie) {
        unsafe { jar.setCookie_completionHandler(&cookie, None) };
        added += 1;
    }
    added
}

fn http_cookie(c: &Cookie) -> Option<Retained<NSHTTPCookie>> {
    let properties = NSMutableDictionary::<NSString, AnyObject>::new();
    let text = |s: &str| -> Retained<AnyObject> { NSString::from_str(s).into() };
    let set = |key: &NSString, value: &AnyObject| properties.insert(key, value);
    // SAFETY: Foundation's constant keys, each given the type its documentation names.
    unsafe {
        set(NSHTTPCookieName, &text(&c.name));
        set(NSHTTPCookieValue, &text(&c.value));
        set(NSHTTPCookieDomain, &text(&c.domain));
        set(NSHTTPCookiePath, &text(&c.path));
        if let Some(at) = c.expires {
            set(NSHTTPCookieExpires, &NSDate::dateWithTimeIntervalSince1970(at as f64));
        }
        if c.secure {
            set(NSHTTPCookieSecure, &text("TRUE"));
        }
        // Foundation reads this key and exports no constant for it.
        if c.http_only {
            set(&NSString::from_str("HttpOnly"), &text("TRUE"));
        }
        match c.same_site {
            SameSite::Lax => set(NSHTTPCookieSameSitePolicy, NSHTTPCookieSameSiteLax),
            SameSite::Strict => set(NSHTTPCookieSameSitePolicy, NSHTTPCookieSameSiteStrict),
            SameSite::Unset => {}
        }
        NSHTTPCookie::cookieWithProperties(&properties)
    }
}

/// Signs the panel out of everything: its cookies, storage and caches.
pub fn clear_data(done: impl FnOnce() + 'static) {
    let done = Cell::new(Some(done));
    let finished = RcBlock::new(move || {
        if let Some(done) = done.take() {
            done();
        }
    });
    // SAFETY: called on the main thread with a `'static` block.
    unsafe {
        let types = WKWebsiteDataStore::allWebsiteDataTypes(main_thread());
        store().removeDataOfTypes_modifiedSince_completionHandler(&types, &NSDate::distantPast(), &finished);
    }
}

/// The bundle id of the browser this Mac opens links in.
pub fn default_browser() -> Option<String> {
    let url = NSURL::URLWithString(&NSString::from_str("https://usebento.ai"))?;
    let app = NSWorkspace::sharedWorkspace().URLForApplicationToOpenURL(&url)?;
    Some(NSBundle::bundleWithURL(&app)?.bundleIdentifier()?.to_string())
}
