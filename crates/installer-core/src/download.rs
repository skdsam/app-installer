use crate::error::{InstallerError, Result};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::time::Instant;
use tokio::io::AsyncWriteExt;

#[derive(Debug, Clone)]
pub struct DownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub speed_bps: f64,
}

pub async fn download_file<F>(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    expected_sha256: Option<&str>,
    mut on_progress: F,
) -> Result<String>
where
    F: FnMut(DownloadProgress),
{
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }

    let tmp_path = dest.with_extension("part");
    let mut res = client.get(url).send().await?.error_for_status()?;
    let total_bytes = res.content_length();

    let mut file = tokio::fs::File::create(&tmp_path).await?;
    let mut hasher = Sha256::new();
    let mut downloaded_bytes: u64 = 0;
    let started = Instant::now();
    let mut last_emit = Instant::now();

    while let Some(chunk) = res.chunk().await? {
        file.write_all(&chunk).await?;
        hasher.update(&chunk);
        downloaded_bytes += chunk.len() as u64;

        if last_emit.elapsed().as_millis() >= 100 {
            let elapsed = started.elapsed().as_secs_f64().max(0.001);
            on_progress(DownloadProgress {
                downloaded_bytes,
                total_bytes,
                speed_bps: downloaded_bytes as f64 / elapsed,
            });
            last_emit = Instant::now();
        }
    }

    file.flush().await?;
    drop(file);

    let elapsed = started.elapsed().as_secs_f64().max(0.001);
    on_progress(DownloadProgress {
        downloaded_bytes,
        total_bytes,
        speed_bps: downloaded_bytes as f64 / elapsed,
    });

    let actual_hash = hex::encode(hasher.finalize());
    if let Some(expected) = expected_sha256 {
        let expected_clean = expected.trim().to_lowercase();
        if !expected_clean.is_empty() && actual_hash != expected_clean {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(InstallerError::ChecksumMismatch {
                expected: expected_clean,
                actual: actual_hash,
            });
        }
    }

    if dest.exists() {
        let _ = tokio::fs::remove_file(dest).await;
    }
    tokio::fs::rename(&tmp_path, dest).await?;

    Ok(actual_hash)
}
