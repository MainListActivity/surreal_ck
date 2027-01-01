//! Actual shared file controls, with only an isolated synthetic picker result
//! and a local command witness. No file I/O, transport, login or real receipt.
use super::*;
use std::path::PathBuf;

pub(in crate::identity_ui) fn fixture() -> impl IntoElement {
    assert!(std::env::args().any(|arg| arg == "--file-controls-fixture"));
    low_window_fixture::fixture_with_files(false, |group| {
        assert!(!group);
        let synthetic = PathBuf::from("/__jiji_isolated_layout_selection__.txt");
        let expected = synthetic.clone();
        let (commands, input) = async_channel::unbounded();
        spawn(async move {
            while let Ok(command) = input.recv().await {
                match command {
                    crate::bridge::Command::OfferFile(path) if path == expected => {
                        eprintln!("low-window:file:offer-intent");
                    }
                    _ => panic!("Unexpected isolated file command"),
                }
            }
        });
        let panel = crate::file_ui::Files::new().isolated_controls(commands, synthetic);
        crate::enterprise_file_tools::FileTools::isolated_bound_surface(panel)
    })
}
