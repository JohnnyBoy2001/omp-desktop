//! Worktree placement rule files: an optional `.omp-worktree.json` in a placement folder says how
//! worktrees created there are named (branch prefix), which extra environment the creating git
//! commands get, and whether they are cone-mode sparse checkouts of a product layout. Parsing,
//! validation and sparse product resolution; git access stays in `worktree`.

use std::{collections::BTreeMap, io::Read, path::Path};

use serde::{Deserialize, Serialize};

/// Rule file name inside a placement folder.
pub const RULE_FILE: &str = ".omp-worktree.json";
/// The only rule file `version` understood.
const VERSION: u32 = 1;
/// Larger rule files are refused without parsing.
const MAX_RULE_BYTES: u64 = 64 * 1024;

/// The file as written; every field but `version` is optional and unknown fields are errors.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RuleFile {
    version: u32,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    branch_prefix: String,
    #[serde(default)]
    env: BTreeMap<String, String>,
    #[serde(default)]
    sparse: Option<SparseRule>,
}

/// Cone-mode sparse checkout: `directories` plus `<product_root>/<product>` per product. Paths are
/// normalised to `/`-separated relative form; `product_root` `""` is the repository root.
#[derive(Deserialize, Serialize, Debug, Clone, Default, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SparseRule {
    #[serde(default)]
    pub product_root: String,
    /// Always checked out; single folder names under `product_root`.
    #[serde(default)]
    pub required_products: Vec<String>,
    #[serde(default)]
    pub directories: Vec<String>,
}

/// A validated rule. Serialises to the UI shape `{branchPrefix, sparse}` (the label is the
/// placement's, the environment stays in the backend). A folder without a rule file uses
/// `Rule::default()`: no prefix, full checkout, no extra environment.
#[derive(Serialize, Debug, Clone, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    #[serde(skip)]
    pub label: Option<String>,
    pub branch_prefix: String,
    #[serde(skip)]
    pub env: BTreeMap<String, String>,
    pub sparse: Option<SparseRule>,
}

/// `value` as a `/`-separated relative path (`\` accepted, empty components dropped). Rejects
/// absolute or drive paths, `.`/`..`, control characters and characters Windows forbids in names.
fn relative_path(value: &str, field: &str) -> Result<String, String> {
    let bad = |why: &str| format!("{field}: {value:?} {why}");
    if value.starts_with(['/', '\\']) {
        return Err(bad("must be a relative path"));
    }
    let mut parts = Vec::new();
    for part in value.split(['/', '\\']).filter(|p| !p.is_empty()) {
        if part == "." || part == ".." {
            return Err(bad("must not contain . or .."));
        }
        if part
            .chars()
            .any(|c| c.is_control() || matches!(c, ':' | '<' | '>' | '"' | '|' | '?' | '*'))
        {
            return Err(bad("contains a character not allowed in folder names"));
        }
        parts.push(part);
    }
    Ok(parts.join("/"))
}

/// A product name as written in the rule or requested by the UI: trimmed, `\` as `/`, without
/// trailing separators and without a leading `<product_root>/` (any case).
pub fn product_name(product_root: &str, raw: &str) -> String {
    let name = raw.trim().replace('\\', "/");
    let name = name.trim_matches('/');
    if product_root.is_empty() {
        return name.to_owned();
    }
    match name.get(..product_root.len() + 1) {
        Some(head)
            if head.ends_with('/')
                && head[..product_root.len()].eq_ignore_ascii_case(product_root) =>
        {
            name[product_root.len() + 1..]
                .trim_start_matches('/')
                .to_owned()
        }
        _ => name.to_owned(),
    }
}

fn validate(file: RuleFile) -> Result<Rule, String> {
    if file.version != VERSION {
        return Err(format!(
            "unsupported version {} (expected {VERSION})",
            file.version
        ));
    }
    for (key, value) in &file.env {
        if key.is_empty() || key.contains(['=', '\0']) || value.contains('\0') {
            return Err(format!("env: {key:?} is not a valid environment variable"));
        }
    }
    let sparse = match file.sparse {
        None => None,
        Some(sparse) => {
            let product_root = relative_path(&sparse.product_root, "sparse.productRoot")?;
            let mut directories = Vec::with_capacity(sparse.directories.len());
            for dir in &sparse.directories {
                let dir = relative_path(dir, "sparse.directories")?;
                if dir.is_empty() {
                    return Err("sparse.directories: entries must not be empty".into());
                }
                directories.push(dir);
            }
            let mut required_products: Vec<String> = Vec::new();
            for raw in &sparse.required_products {
                let name = product_name(&product_root, raw);
                if name.is_empty() || name.contains('/') {
                    return Err(format!(
                        "sparse.requiredProducts: {raw:?} is not a folder name under {product_root:?}"
                    ));
                }
                relative_path(&name, "sparse.requiredProducts")?;
                if !required_products
                    .iter()
                    .any(|p| p.to_lowercase() == name.to_lowercase())
                {
                    required_products.push(name);
                }
            }
            Some(SparseRule {
                product_root,
                required_products,
                directories,
            })
        }
    };
    Ok(Rule {
        label: file
            .label
            .map(|l| l.trim().to_owned())
            .filter(|l| !l.is_empty()),
        branch_prefix: file.branch_prefix,
        env: file.env,
        sparse,
    })
}

/// Parses and validates rule file text (a leading UTF-8 BOM is allowed).
pub fn parse(text: &str) -> Result<Rule, String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let file: RuleFile = serde_json::from_str(text).map_err(|e| e.to_string())?;
    validate(file)
}

/// The rule file of placement folder `dir`: `Ok(None)` when there is none, `Err` with a
/// user-facing message naming the file when it cannot be read or is invalid.
pub fn load(dir: &Path) -> Result<Option<Rule>, String> {
    let path = dir.join(RULE_FILE);
    let fail = |why: String| format!("{}: {why}", path.display());
    let file = match std::fs::File::open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(fail(e.to_string())),
    };
    let mut bytes = Vec::new();
    file.take(MAX_RULE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| fail(e.to_string()))?;
    if bytes.len() as u64 > MAX_RULE_BYTES {
        return Err(fail(format!("larger than {} KiB", MAX_RULE_BYTES / 1024)));
    }
    let text = String::from_utf8(bytes).map_err(|_| fail("not UTF-8 text".into()))?;
    parse(&text).map(Some).map_err(fail)
}

/// The products to check out: `sparse.required_products`, then `extra`, each matched
/// case-insensitively against `available` (the product folders at the base commit, whose spelling
/// wins) and deduplicated. Blank requests are ignored; `Err` lists every name that matched nothing.
pub fn resolve_products(
    sparse: &SparseRule,
    extra: &[String],
    available: &[String],
) -> Result<Vec<String>, Vec<String>> {
    let mut products: Vec<String> = Vec::new();
    let mut unknown: Vec<String> = Vec::new();
    for raw in sparse.required_products.iter().chain(extra) {
        let name = product_name(&sparse.product_root, raw);
        if name.is_empty() {
            continue;
        }
        let wanted = name.to_lowercase();
        match available.iter().find(|a| a.to_lowercase() == wanted) {
            Some(found) => {
                if !products.contains(found) {
                    products.push(found.clone());
                }
            }
            None => {
                if !unknown.iter().any(|u| u.to_lowercase() == wanted) {
                    unknown.push(name);
                }
            }
        }
    }
    if unknown.is_empty() {
        Ok(products)
    } else {
        Err(unknown)
    }
}

/// Cone-mode `git sparse-checkout set` arguments: the rule's directories, then each product folder.
pub fn sparse_paths(sparse: &SparseRule, products: &[String]) -> Vec<String> {
    let mut paths = sparse.directories.clone();
    paths.extend(products.iter().map(|p| {
        if sparse.product_root.is_empty() {
            p.clone()
        } else {
            format!("{}/{p}", sparse.product_root)
        }
    }));
    paths
}

/// Sorts names case-insensitively (ties by exact spelling, so the order is total).
pub fn sort_names(names: &mut [String]) {
    names.sort_by_cached_key(|n| (n.to_lowercase(), n.clone()));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn parses_a_full_rule_and_normalises_paths() {
        let rule = parse(
            "\u{feff}{
              \"version\": 1,
              \"label\": \"  Specified (sparse)  \",
              \"branchPrefix\": \"users/me/\",
              \"env\": { \"SKIP_GIT_HOOKS\": \"1\" },
              \"sparse\": {
                \"productRoot\": \"Products\\\\\",
                \"requiredProducts\": [\"OCProvisioning\", \"products/Shared\", \"ocprovisioning\"],
                \"directories\": [\".github\", \"eng/\", \"src\\\\common\"]
              }
            }",
        )
        .unwrap();
        assert_eq!(rule.label.as_deref(), Some("Specified (sparse)"));
        assert_eq!(rule.branch_prefix, "users/me/");
        assert_eq!(
            rule.env.get("SKIP_GIT_HOOKS").map(String::as_str),
            Some("1")
        );
        assert_eq!(
            rule.sparse,
            Some(SparseRule {
                product_root: "Products".into(),
                required_products: names(&["OCProvisioning", "Shared"]),
                directories: names(&[".github", "eng", "src/common"]),
            })
        );
        // The UI sees only the prefix and the sparse layout.
        assert_eq!(
            serde_json::to_value(&rule).unwrap(),
            serde_json::json!({
                "branchPrefix": "users/me/",
                "sparse": {
                    "productRoot": "Products",
                    "requiredProducts": ["OCProvisioning", "Shared"],
                    "directories": [".github", "eng", "src/common"],
                },
            })
        );
    }

    #[test]
    fn only_version_is_required() {
        assert_eq!(parse("{\"version\": 1}").unwrap(), Rule::default());
        let blank_label = parse("{\"version\": 1, \"label\": \" \", \"sparse\": {}}").unwrap();
        assert_eq!(blank_label.label, None);
        assert_eq!(blank_label.sparse, Some(SparseRule::default()));
    }

    #[test]
    fn rejects_unknown_fields_bad_versions_and_unsafe_values() {
        let err = |text: &str| parse(text).unwrap_err();
        assert!(err("{\"version\": 1, \"prefix\": \"x\"}").contains("unknown field"));
        assert!(err("{\"version\": 1, \"sparse\": {\"products\": []}}").contains("unknown field"));
        assert!(err("{\"version\": 2}").contains("unsupported version 2"));
        assert!(err("{}").contains("missing field `version`"));
        assert!(err("{\"version\": \"1\"}").contains("invalid type"));
        assert!(err("not json").contains("expected"));
        for bad in [
            "{\"version\": 1, \"sparse\": {\"productRoot\": \"../up\"}}",
            "{\"version\": 1, \"sparse\": {\"productRoot\": \"/abs\"}}",
            "{\"version\": 1, \"sparse\": {\"directories\": [\"C:/x\"]}}",
            "{\"version\": 1, \"sparse\": {\"directories\": [\"/\"]}}",
            "{\"version\": 1, \"sparse\": {\"directories\": [\"a/*\"]}}",
            "{\"version\": 1, \"sparse\": {\"productRoot\": \"P\", \"requiredProducts\": [\"a/b\"]}}",
            "{\"version\": 1, \"sparse\": {\"requiredProducts\": [\"..\"]}}",
            "{\"version\": 1, \"env\": {\"A=B\": \"1\"}}",
            "{\"version\": 1, \"env\": {\"\": \"1\"}}",
        ] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn load_reports_the_file_and_tolerates_absence() {
        let dir =
            std::env::temp_dir().join(format!("omp-panes-worktree-rule-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(load(&dir), Ok(None));
        std::fs::write(
            dir.join(RULE_FILE),
            "{\"version\": 1, \"branchPrefix\": \"p/\"}",
        )
        .unwrap();
        assert_eq!(load(&dir).unwrap().unwrap().branch_prefix, "p/");
        std::fs::write(dir.join(RULE_FILE), "{\"version\": 3}").unwrap();
        let err = load(&dir).unwrap_err();
        assert!(
            err.contains(RULE_FILE) && err.contains("unsupported version 3"),
            "{err}"
        );
        std::fs::write(dir.join(RULE_FILE), vec![b' '; MAX_RULE_BYTES as usize + 1]).unwrap();
        assert!(load(&dir).unwrap_err().contains("larger than"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn product_names_strip_the_product_root() {
        assert_eq!(product_name("Products", "Products/Alpha"), "Alpha");
        assert_eq!(product_name("Products", " products\\Alpha\\ "), "Alpha");
        assert_eq!(product_name("Products", "ProductsAlpha"), "ProductsAlpha");
        assert_eq!(product_name("Products", "Products"), "Products");
        assert_eq!(product_name("src/Products", "SRC/products/Beta"), "Beta");
        assert_eq!(product_name("", "Alpha/"), "Alpha");
    }

    #[test]
    fn resolves_products_case_insensitively_with_canonical_spelling() {
        let sparse = SparseRule {
            product_root: "Products".into(),
            required_products: names(&["alpha"]),
            directories: names(&["eng"]),
        };
        let available = names(&["Alpha", "beta", "Gamma"]);
        let products = resolve_products(
            &sparse,
            &names(&["Products/GAMMA", "ALPHA", "products\\gamma", " ", "Beta"]),
            &available,
        )
        .unwrap();
        assert_eq!(products, names(&["Alpha", "Gamma", "beta"]));
        assert_eq!(
            sparse_paths(&sparse, &products),
            names(&["eng", "Products/Alpha", "Products/Gamma", "Products/beta"])
        );

        let unknown = resolve_products(
            &sparse,
            &names(&["Nope", "beta", "nope", "Products/Other/x"]),
            &available,
        )
        .unwrap_err();
        assert_eq!(unknown, names(&["Nope", "Other/x"]));
        // Required products must exist too.
        let missing = SparseRule {
            required_products: names(&["Gone"]),
            ..sparse.clone()
        };
        assert_eq!(
            resolve_products(&missing, &[], &available).unwrap_err(),
            names(&["Gone"])
        );
        // Product root "" is the repository root.
        let at_root = SparseRule::default();
        assert_eq!(
            sparse_paths(&at_root, &names(&["Alpha"])),
            names(&["Alpha"])
        );
    }

    #[test]
    fn sorts_names_case_insensitively() {
        let mut list = names(&["beta", "Gamma", "alpha", "Alpha"]);
        sort_names(&mut list);
        assert_eq!(list, names(&["Alpha", "alpha", "beta", "Gamma"]));
    }
}
