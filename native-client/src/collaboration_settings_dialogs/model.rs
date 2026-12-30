//! Pure UI navigation; no setting value, account mutation, or diagnostic collection.
use nsh_core::prelude::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Page {
    Settings,
    About,
    Diagnostics,
}

impl Page {
    pub fn title(self) -> &'static str {
        match self {
            Self::Settings => "设置",
            Self::About => "关于吉吉协作",
            Self::Diagnostics => "开发者诊断",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Route {
    Account,
    Updates,
    Diagnostics,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Close,
    About,
    DiagnosticInfo,
    Navigate(Route),
}

#[derive(Clone, Copy)]
pub struct Flow {
    page: Signal<Option<Page>>,
}

impl Flow {
    pub fn new() -> Self {
        Self { page: signal(None) }
    }

    pub fn page(self) -> Option<Page> {
        self.page.get()
    }

    pub fn is_open(self) -> bool {
        self.page.get_untracked().is_some()
    }

    /// UI submission guard shared by both existing message hosts and tests.
    /// No draft update or existing send policy changes when the dialog closes.
    pub fn allows_submit(self) -> bool {
        !self.is_open()
    }

    pub fn open(self) {
        self.page.set(Some(Page::Settings));
    }

    pub fn close(self) {
        if self.is_open() {
            self.page.set(None);
        }
    }

    // Reject actions from the wrong or already-closed dialog. Only actual
    // existing application navigation is returned to the owning host.
    pub fn apply(self, action: Action) -> Option<Route> {
        match (self.page.get_untracked(), action) {
            (Some(_), Action::Close) => self.close(),
            (Some(Page::Settings), Action::About) => self.page.set(Some(Page::About)),
            (Some(Page::About), Action::DiagnosticInfo) => self.page.set(Some(Page::Diagnostics)),
            (Some(Page::Settings), Action::Navigate(route @ Route::Account))
            | (Some(Page::About), Action::Navigate(route @ Route::Updates))
            | (Some(Page::Diagnostics), Action::Navigate(route @ Route::Diagnostics)) => {
                self.close();
                return Some(route);
            }
            _ => {}
        }
        None
    }
}
