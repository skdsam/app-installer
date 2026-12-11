use crate::error::Result;
use serde::{Deserialize, Serialize};

pub const DEFAULT_CATALOG_URL: &str = "https://design-demo.co.uk/programs/index.json";
pub const DEFAULT_BASE_URL: &str = "https://design-demo.co.uk";

#[derive(Debug, Clone, Deserialize)]
struct RemoteCatalogEnvelope {
    data: Vec<RemoteProgram>,
}

#[derive(Debug, Clone, Deserialize)]
struct RemoteProgram {
    id: String,
    title: String,
    #[serde(default, alias = "packageType")]
    package_type: Option<PackageType>,
    #[serde(default)]
    description: String,
    #[serde(default = "default_version")]
    version: String,
    #[serde(default = "default_os")]
    os: String,
    #[serde(default)]
    date: String,
    #[serde(default)]
    image: String,
    #[serde(default)]
    file: String,
    #[serde(default)]
    link: String,
    #[serde(default)]
    downloads: u64,
    #[serde(default)]
    sha256: Option<String>,
}

fn default_version() -> String {
    "1.0.0".to_string()
}

fn default_os() -> String {
    "Windows".to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PackageType {
    Msi,
    SetupExe,
    PortableExe,
}

impl PackageType {
    pub fn detect(file: &str) -> Self {
        let lower = file.to_lowercase();
        if lower.ends_with(".msi") {
            Self::Msi
        } else if lower.contains("setup") || lower.contains("installer") {
            Self::SetupExe
        } else {
            Self::PortableExe
        }
    }

    pub fn requires_elevation(self) -> bool {
        matches!(self, Self::Msi | Self::SetupExe)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogApp {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub description: String,
    pub category: String,
    pub version: String,
    pub os: String,
    pub date: String,
    pub image_url: Option<String>,
    pub file: String,
    pub download_url: String,
    pub downloads: u64,
    pub sha256: Option<String>,
    pub package_type: PackageType,
    pub requires_elevation: bool,
}

fn infer_category(id: &str, title: &str, desc: &str) -> String {
    let hay = format!("{id} {title} {desc}").to_lowercase();
    if hay.contains("blender") || hay.contains("omniref") || hay.contains("reference") || hay.contains("3d") {
        "Creative & 3D".to_string()
    } else if hay.contains("ai") || hay.contains("speech") || hay.contains("qwen") || hay.contains("neural") {
        "Local AI".to_string()
    } else if hay.contains("screen") || hay.contains("gif") || hay.contains("record") {
        "Media & Capture".to_string()
    } else {
        "Productivity".to_string()
    }
}

fn extract_summary(desc: &str) -> String {
    let first_line = desc
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    if first_line.chars().count() > 140 {
        let truncated: String = first_line.chars().take(137).collect();
        format!("{truncated}...")
    } else {
        first_line.to_string()
    }
}

pub async fn fetch_catalog(client: &reqwest::Client, catalog_url: &str) -> Result<Vec<CatalogApp>> {
    let envelope: RemoteCatalogEnvelope = client
        .get(catalog_url)
        .header("Cache-Control", "no-cache")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;

    let base = catalog_url
        .split("/programs/")
        .next()
        .unwrap_or(DEFAULT_BASE_URL)
        .trim_end_matches('/');

    let apps = envelope
        .data
        .into_iter()
        .map(|p| {
            let file_name = if !p.file.is_empty() {
                p.file.clone()
            } else {
                p.link
                    .rsplit('/')
                    .next()
                    .unwrap_or(&p.id)
                    .to_string()
            };
            let pkg_type = p.package_type.unwrap_or_else(|| {
                match (p.id.as_str(), file_name.to_ascii_lowercase().as_str()) {
                    ("gif-presss", "gifpress.exe")
                    | ("taskai", "taskai.exe")
                    | ("reference-board", "omniref.exe") => PackageType::SetupExe,
                    _ => PackageType::detect(&file_name),
                }
            });
            let image_url = if p.image.is_empty() {
                None
            } else if p.image.starts_with("http") {
                Some(p.image.clone())
            } else {
                Some(format!("{base}/programs/{}", p.image))
            };

            // Route downloads through download_program.php?id=... so the site's live download count increments
            let download_url = format!("{base}/download_program.php?id={}", p.id);

            CatalogApp {
                category: infer_category(&p.id, &p.title, &p.description),
                summary: extract_summary(&p.description),
                id: p.id,
                title: p.title,
                description: p.description.replace("\r\n", "\n"),
                version: p.version,
                os: p.os,
                date: p.date,
                image_url,
                file: file_name,
                download_url,
                downloads: p.downloads,
                sha256: p.sha256,
                package_type: pkg_type,
                requires_elevation: pkg_type.requires_elevation(),
            }
        })
        .collect();

    Ok(apps)
}
