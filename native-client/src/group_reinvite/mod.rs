//! Same-group invitation presentation. The existing authenticated group coordinator owns transport.
#[cfg(feature = "experimental-enterprise-signaling")]
pub(crate) mod adapter;
pub(crate) mod state;

#[cfg(any(
    feature = "experimental-enterprise-signaling",
    all(
        debug_assertions,
        target_os = "linux",
        feature = "desktop",
        feature = "experimental-enterprise-files"
    )
))]
pub(crate) mod card;
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
mod fixture;
#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
pub(crate) use fixture::preview;
