//! Which registries a device lists, and the move from the first collections to the ones
//! sorted by subject.

use std::path::Path;

/// The bundled collections. `DEFAULT_REGISTRY_URLS` in native.ts is the same list.
pub const DEFAULT_REGISTRY_URLS: [&str; 4] = [
    "/store/nature.json",
    "/store/places.json",
    "/store/abstract.json",
    "/store/people.json",
];

/// Where the wallpapers of a former collection are now.
fn successors(old: &str) -> Option<&'static [&'static str]> {
    Some(match old {
        "curated" | "pixel" => &["nature", "places"],
        "live" => &["nature", "places", "abstract"],
        "surreal" => &["places", "abstract"],
        "celebs" => &["people"],
        _ => return None,
    })
}

/// The addresses that take the place of `url`, or `None` when it stays as it is. A local file
/// is only replaced by files that exist.
fn replacements(url: &str) -> Option<Vec<String>> {
    if let Some(name) = url
        .strip_prefix("/store/")
        .and_then(|rest| rest.strip_suffix(".json"))
    {
        let new = successors(name)?;
        return Some(new.iter().map(|n| format!("/store/{n}.json")).collect());
    }
    let at = url.rfind(['/', '\\'])? + 1;
    let (folder, file) = url.split_at(at);
    if folder.contains("://") {
        return None;
    }
    let new: Vec<String> = successors(file.strip_suffix("-local.json")?)?
        .iter()
        .map(|n| format!("{folder}{n}-local.json"))
        .collect();
    new.iter().all(|f| Path::new(f).is_file()).then_some(new)
}

/// Replaces former collections in a saved list, in place and without duplicates. Everything
/// else keeps its order.
pub fn migrate(urls: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for url in urls {
        // Collections had their own folder name once.
        let url = match url.strip_prefix("/registries/") {
            Some(rest) => format!("/store/{rest}"),
            None => url.clone(),
        };
        for new in replacements(&url).unwrap_or_else(|| vec![url]) {
            if !out.contains(&new) {
                out.push(new);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(urls: &[&str]) -> Vec<String> {
        urls.iter().map(|u| u.to_string()).collect()
    }

    #[test]
    fn bundled_collections_move_and_everything_else_stays() {
        let old = list(&[
            "/registries/curated.json",
            "/store/nsfw.json",
            "/store/live.json",
            "https://example.com/store/live.json",
        ]);
        let new = migrate(&old);
        assert_eq!(
            new,
            list(&[
                "/store/nature.json",
                "/store/places.json",
                "/store/nsfw.json",
                "/store/abstract.json",
                "https://example.com/store/live.json",
            ])
        );
        assert_eq!(migrate(&new), new);
        assert_eq!(migrate(&[]), list(&[]));
    }

    #[test]
    fn local_files_move_only_when_the_new_ones_are_there() {
        let dir = std::env::temp_dir().join(format!("mframe-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = |name: &str| dir.join(name).to_string_lossy().into_owned();
        let old = vec![path("celebs-local.json"), path("nsfw-local.json")];
        assert_eq!(migrate(&old), old);
        std::fs::write(path("people-local.json"), "{}").unwrap();
        assert_eq!(
            migrate(&old),
            [path("people-local.json"), path("nsfw-local.json")]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
