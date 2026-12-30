//! Pure UI navigation; no setting value, account mutation, or diagnostic collection.
use nsh_core::prelude::*;

// A settings layout selection only, not an authorization decision. The
// existing verified workspace summary must be ready before using the new
// enterprise modal. All other paths keep the original settings page.
pub(crate) fn formal_settings_available(
    team_messages: bool,
    guest: bool,
    identity: &crate::first_screen::IdentitySummary,
) -> bool {
    team_messages
        && !guest
        && identity.configured
        && identity.signed_in
        && !identity.loading
        && identity.workspace.is_some()
        && identity.workspace_slug.is_some()
}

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

impl Default for Flow {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::first_screen::IdentitySummary;

    #[test]
    fn only_ready_verified_enterprise_uses_the_new_settings_dialog() {
        let mut identity = IdentitySummary {
            signed_in: true,
            configured: true,
            workspace: Some("合成工作区".into()),
            workspace_slug: Some("example-workspace".into()),
            ..IdentitySummary::default()
        };
        assert!(formal_settings_available(true, false, &identity));
        assert!(!formal_settings_available(false, false, &identity));
        assert!(!formal_settings_available(true, true, &identity));
        identity.configured = false;
        assert!(!formal_settings_available(true, false, &identity));
        identity.configured = true;
        identity.loading = true;
        assert!(!formal_settings_available(true, false, &identity));
        identity.loading = false;
        identity.signed_in = false;
        assert!(!formal_settings_available(true, false, &identity));
        identity.signed_in = true;
        identity.workspace_slug = None;
        assert!(!formal_settings_available(true, false, &identity));
        assert!(!formal_settings_available(
            true,
            false,
            &IdentitySummary::default()
        ));
    }
}
