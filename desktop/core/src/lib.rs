//! Pure desktop-core logic for the Tauri shell (P4-02).
//!
//! Everything that does not need the windowing system lives here so it can be unit tested on
//! any platform: directory grants with canonical path checks, resumable upload planning,
//! the bounded local content cache and the editing-handoff writer.
pub mod cache;
pub mod grants;
pub mod handoff;
pub mod update;
pub mod upload;
