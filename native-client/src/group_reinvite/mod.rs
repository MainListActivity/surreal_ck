//! Draft presentation components only. Release builds intentionally have no
//! production route to these controls until the authenticated 128 adapter lands.
mod state;

#[cfg(all(
    debug_assertions,
    target_os = "linux",
    feature = "desktop",
    feature = "experimental-enterprise-files"
))]
mod card;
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
