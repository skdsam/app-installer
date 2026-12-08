use serde::Serialize;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum InstallerError {
    #[error("Network request failed: {0}")]
    Http(#[from] reqwest::Error),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("Program not found in catalog: {0}")]
    NotFound(String),

    #[error("Checksum mismatch: expected {expected}, got {actual}")]
    ChecksumMismatch { expected: String, actual: String },

    #[error("Installer exited with code {code}: {message}")]
    InstallFailed { code: i32, message: String },

    #[error("Operation failed: {0}")]
    Other(String),
}

impl Serialize for InstallerError {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

pub type Result<T> = std::result::Result<T, InstallerError>;
