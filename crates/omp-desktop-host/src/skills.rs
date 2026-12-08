//! Skill categorization and persistent per-skill / per-repo cache (`skill-groups.json`).
//!
//! Three-tier classification:
//! 1. Cached entries (keyed by canonical skill file path when available, else `<repoScope>::<name>`,
//!    validated against a SHA-256 hash of `name + description`).
//! 2. Instant deterministic local fallback (optional `SKILL.md` frontmatter `category:`, keyword
//!    rules, shared-prefix clustering, and first-clause summary trimming) — works with zero logins.
//! 3. Background LLM upgrade via one-shot `omp -p --no-session --no-extensions --no-skills
//!    --thinking off`, classifying only uncached/changed skills (or all skills on `force: true`)
//!    while preserving existing categories for the active repo scope.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::hub::{Hub, omp_env_remove};
use crate::ptys::now_ms;
use crate::secrets::write_atomic;

/// Longest one background `omp -p` skill-classification run may take.
const LLM_TIMEOUT: Duration = Duration::from_secs(35);
/// How long to wait before retrying the exact same skill fingerprint after an LLM failure.
const FAILURE_COOLDOWN: Duration = Duration::from_secs(600);
/// Maximum bytes read from the top of a `SKILL.md` file when checking for `category:` frontmatter.
const FRONTMATTER_READ_LIMIT: usize = 4096;
/// Maximum description characters sent per skill to the LLM.
const MAX_PROMPT_DESC_CHARS: usize = 300;
/// Maximum quick-fact length (characters).
const MAX_QUICK_FACT_CHARS: usize = 92;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInput {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifyRequest {
    #[serde(default)]
    pub profile: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub skills: Vec<SkillInput>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GroupSource {
    Llm,
    Local,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillGroupEntry {
    pub category: String,
    pub quick_fact: String,
    pub source: GroupSource,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifyResponse {
    pub scope: String,
    pub entries: HashMap<String, SkillGroupEntry>,
    pub categories: Vec<String>,
    pub pending: bool,
    pub llm_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedSkillEntry {
    name: String,
    hash: String,
    category: String,
    quick_fact: String,
    source: GroupSource,
    updated_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScopeRecord {
    categories: Vec<String>,
    updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkillGroupCache {
    v: u32,
    #[serde(default)]
    entries: HashMap<String, CachedSkillEntry>,
    #[serde(default)]
    scopes: HashMap<String, ScopeRecord>,
}

impl Default for SkillGroupCache {
    fn default() -> Self {
        Self {
            v: 1,
            entries: HashMap::new(),
            scopes: HashMap::new(),
        }
    }
}

struct State {
    cache: SkillGroupCache,
    in_flight: HashSet<String>,
    failed: HashMap<String, Instant>,
    llm_available: bool,
}

pub struct SkillGroups {
    file: PathBuf,
    state: Mutex<State>,
}

impl SkillGroups {
    pub fn load(file: PathBuf) -> Self {
        let cache = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<SkillGroupCache>(&bytes).ok())
            .filter(|c| c.v == 1)
            .unwrap_or_default();
        Self {
            file,
            state: Mutex::new(State {
                cache,
                in_flight: HashSet::new(),
                failed: HashMap::new(),
                llm_available: true,
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn persist_locked(&self, cache: &SkillGroupCache) {
        if let Ok(bytes) = serde_json::to_vec_pretty(cache)
            && let Err(err) = write_atomic(&self.file, &bytes)
        {
            tracing::warn!(?err, path = %self.file.display(), "failed to write skill-groups.json");
        }
    }

    /// Returns cached + local-fallback classifications immediately and, if any skills are uncached
    /// (or `req.force` is true), spawns a single background LLM job to upgrade them.
    pub fn classify(&self, hub: &Arc<Hub>, req: ClassifyRequest) -> ClassifyResponse {
        let scope = resolve_repo_scope(req.cwd.as_deref());
        let local_map = classify_local_batch(&req.skills);

        let mut entries = HashMap::with_capacity(req.skills.len());
        let mut to_classify: Vec<(String, String, SkillInput)> = Vec::new();
        let mut existing_categories: Vec<String> = Vec::new();

        let (pending, llm_available, job) = {
            let mut st = self.lock();
            if let Some(scope_rec) = st.cache.scopes.get(&scope) {
                for cat in &scope_rec.categories {
                    if !existing_categories.contains(cat) {
                        existing_categories.push(cat.clone());
                    }
                }
            }

            for skill in &req.skills {
                let key = canonical_skill_key(skill, &scope);
                let hash = skill_hash(skill);
                let cached = if req.force {
                    None
                } else {
                    st.cache
                        .entries
                        .get(&key)
                        .filter(|e| e.hash == hash && e.source == GroupSource::Llm)
                };

                if let Some(hit) = cached {
                    if !existing_categories.contains(&hit.category) {
                        existing_categories.push(hit.category.clone());
                    }
                    entries.insert(
                        skill.name.clone(),
                        SkillGroupEntry {
                            category: hit.category.clone(),
                            quick_fact: hit.quick_fact.clone(),
                            source: hit.source,
                        },
                    );
                } else {
                    let fallback = local_map
                        .get(&skill.name)
                        .cloned()
                        .unwrap_or_else(|| SkillGroupEntry {
                            category: "General".into(),
                            quick_fact: trim_quick_fact(skill.description.as_deref().unwrap_or("")),
                            source: GroupSource::Local,
                        });
                    entries.insert(skill.name.clone(), fallback);
                    to_classify.push((key, hash, skill.clone()));
                }
            }

            // Collect ordered categories present in this response.
            let categories = ordered_categories(&entries, &existing_categories);

            if to_classify.is_empty() {
                return ClassifyResponse {
                    scope,
                    entries,
                    categories,
                    pending: false,
                    llm_available: st.llm_available,
                };
            }

            let fp = batch_fingerprint(&scope, req.force, &to_classify);
            let now = Instant::now();
            let in_cooldown = !req.force
                && st
                    .failed
                    .get(&fp)
                    .is_some_and(|at| now.duration_since(*at) < FAILURE_COOLDOWN);

            if req.force {
                st.failed.remove(&fp);
            }

            let has_omp = hub.omp_path().is_some();
            if !has_omp {
                st.llm_available = false;
                return ClassifyResponse {
                    scope,
                    entries,
                    categories,
                    pending: false,
                    llm_available: false,
                };
            }

            if st.in_flight.contains(&fp) {
                (true, st.llm_available, None)
            } else if in_cooldown {
                (false, st.llm_available, None)
            } else {
                st.in_flight.insert(fp.clone());
                let job = BackgroundJob {
                    fingerprint: fp,
                    scope: scope.clone(),
                    profile: req
                        .profile
                        .filter(|p| !p.trim().is_empty())
                        .unwrap_or_else(|| "default".into()),
                    session_model: req.model.filter(|m| !m.trim().is_empty()),
                    force: req.force,
                    existing_categories: if req.force {
                        Vec::new()
                    } else {
                        existing_categories.clone()
                    },
                    items: to_classify,
                };
                (true, st.llm_available, Some(job))
            }
        };

        let categories = ordered_categories(&entries, &existing_categories);

        if let Some(job) = job {
            let hub = Arc::clone(hub);
            tokio::spawn(async move {
                run_background_job(hub, job).await;
            });
        }

        ClassifyResponse {
            scope,
            entries,
            categories,
            pending,
            llm_available,
        }
    }
}

struct BackgroundJob {
    fingerprint: String,
    scope: String,
    profile: String,
    session_model: Option<String>,
    force: bool,
    existing_categories: Vec<String>,
    items: Vec<(String, String, SkillInput)>,
}

async fn run_background_job(hub: Arc<Hub>, job: BackgroundJob) {
    let result = execute_llm_job(&hub, &job).await;
    let mut emit_error: Option<String> = None;
    let llm_available = {
        let mut st = hub.skills.lock();
        st.in_flight.remove(&job.fingerprint);
        match result {
            Ok(classified) => {
                let ts = now_ms();
                let mut scope_cats: Vec<String> = if job.force {
                    Vec::new()
                } else {
                    st.cache
                        .scopes
                        .get(&job.scope)
                        .map(|s| s.categories.clone())
                        .unwrap_or_default()
                };
                let mut updated = 0usize;
                for (key, hash, skill) in &job.items {
                    let bare = bare_skill_name(&skill.name);
                    let matched = classified
                        .get(bare)
                        .or_else(|| classified.get(&skill.name))
                        .or_else(|| classified.get(&bare.to_lowercase()));
                    if let Some((cat, fact)) = matched {
                        if !scope_cats.contains(cat) {
                            scope_cats.push(cat.clone());
                        }
                        st.cache.entries.insert(
                            key.clone(),
                            CachedSkillEntry {
                                name: skill.name.clone(),
                                hash: hash.clone(),
                                category: cat.clone(),
                                quick_fact: fact.clone(),
                                source: GroupSource::Llm,
                                updated_at: ts,
                            },
                        );
                        updated += 1;
                    }
                }
                if updated > 0 {
                    st.cache.scopes.insert(
                        job.scope.clone(),
                        ScopeRecord {
                            categories: scope_cats,
                            updated_at: ts,
                        },
                    );
                    hub.skills.persist_locked(&st.cache);
                }
                st.failed.remove(&job.fingerprint);
                st.llm_available = true;
                true
            }
            Err(err) => {
                tracing::debug!(?err, scope = %job.scope, "skill LLM classification skipped; keeping local fallback");
                st.failed.insert(job.fingerprint.clone(), Instant::now());
                st.llm_available = false;
                if job.force {
                    emit_error = Some(format!("{err:#}"));
                }
                false
            }
        }
    };

    hub.emit(
        "skills.groups.changed",
        json!({
            "scope": job.scope,
            "llmAvailable": llm_available,
            "error": emit_error,
        }),
    );
}

async fn execute_llm_job(
    hub: &Hub,
    job: &BackgroundJob,
) -> Result<HashMap<String, (String, String)>> {
    let omp = hub.omp_path().context("omp executable not found")?;
    let env_remove = omp_env_remove(&hub.cfg);
    let prompt = build_classification_prompt(&job.existing_categories, &job.items);

    // Model preference: explicit settings override -> `smol` role -> active session's model -> profile default.
    let explicit_model = hub.settings.skill_grouping_model();
    let mut attempts: Vec<Option<String>> = Vec::new();
    if let Some(m) = explicit_model {
        attempts.push(Some(m));
    } else {
        attempts.push(Some("smol".into()));
        if let Some(m) = &job.session_model {
            attempts.push(Some(m.clone()));
        } else {
            attempts.push(None);
        }
    }

    let mut last_err: Option<anyhow::Error> = None;
    for model_arg in attempts {
        match run_omp_prompt(&omp, &env_remove, &job.profile, model_arg.as_deref(), &prompt).await {
            Ok(raw) => match parse_llm_response(&raw) {
                Ok(parsed) if !parsed.is_empty() => return Ok(parsed),
                Ok(_) => last_err = Some(anyhow::anyhow!("model returned empty skill list")),
                Err(err) => last_err = Some(err),
            },
            Err(err) => last_err = Some(err),
        }
    }

    Err(last_err.unwrap_or_else(|| anyhow::anyhow!("skill classification failed")))
}

async fn run_omp_prompt(
    omp: &Path,
    env_remove: &[OsString],
    profile: &str,
    model: Option<&str>,
    prompt: &str,
) -> Result<String> {
    let mut args: Vec<OsString> = vec![
        "--profile".into(),
        profile.into(),
        "-p".into(),
        "--no-session".into(),
        "--no-extensions".into(),
        "--no-skills".into(),
        "--thinking".into(),
        "off".into(),
    ];
    if let Some(m) = model {
        args.push("--model".into());
        args.push(m.into());
    }
    args.push(prompt.into());

    let command = omp_pty::omp_command(omp, args)?;
    let mut cmd = tokio::process::Command::new(&command.program);
    cmd.args(&command.args);
    for key in env_remove {
        cmd.env_remove(key);
    }
    cmd.envs(command.env)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let out = tokio::time::timeout(LLM_TIMEOUT, cmd.output())
        .await
        .map_err(|_| anyhow::anyhow!("omp skill grouping timed out after {} s", LLM_TIMEOUT.as_secs()))?
        .context("failed to spawn omp")?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let first_line = stderr.lines().find(|l| !l.trim().is_empty()).unwrap_or("omp exited non-zero");
        bail!("{first_line}");
    }

    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn build_classification_prompt(
    existing_categories: &[String],
    items: &[(String, String, SkillInput)],
) -> String {
    let mut out = String::from(
        "Categorize the following developer assistant skills into clean, scannable groups.\n\
         Return ONLY valid JSON with this exact shape, no markdown fences, no commentary:\n\
         {\"skills\":[{\"name\":\"<exact bare skill name>\",\"category\":\"<1-3 word Title Case group>\",\"quickFact\":\"<crisp 5-12 word summary, max 85 chars, no trailing period>\"}]}\n\
         Rules:\n\
         - Aim for 3 to 7 cohesive categories total.\n",
    );
    if !existing_categories.is_empty() {
        out.push_str("- Existing categories already in use: ");
        out.push_str(&existing_categories.join(", "));
        out.push_str(
            "\n- Reuse an existing category whenever a skill fits it well; only invent a new category if none fits.\n",
        );
    }
    out.push_str("- Keep quickFact concrete, action-oriented, and short.\n\nSkills:\n");
    for (_, _, skill) in items {
        let bare = bare_skill_name(&skill.name);
        let desc = truncate_chars(skill.description.as_deref().unwrap_or(""), MAX_PROMPT_DESC_CHARS);
        out.push_str("- ");
        out.push_str(bare);
        if !desc.is_empty() {
            out.push_str(": ");
            out.push_str(&desc);
        }
        out.push('\n');
    }
    out
}

#[derive(Deserialize)]
struct LlmPayload {
    skills: Vec<LlmSkillRow>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LlmSkillRow {
    name: String,
    category: String,
    #[serde(default, alias = "quick_fact", alias = "summary")]
    quick_fact: String,
}

fn parse_llm_response(raw: &str) -> Result<HashMap<String, (String, String)>> {
    let trimmed = raw.trim();
    let json_slice = extract_json_object(trimmed)
        .ok_or_else(|| anyhow::anyhow!("no JSON object found in model output"))?;
    let payload: LlmPayload =
        serde_json::from_str(json_slice).context("failed to parse skill classification JSON")?;
    let mut out = HashMap::new();
    for row in payload.skills {
        let name = bare_skill_name(row.name.trim()).to_owned();
        let category = normalize_category(&row.category);
        let quick_fact = trim_quick_fact(&row.quick_fact);
        if !name.is_empty() && !category.is_empty() {
            out.insert(name.clone(), (category.clone(), quick_fact.clone()));
            out.insert(name.to_lowercase(), (category, quick_fact));
        }
    }
    Ok(out)
}

fn extract_json_object(s: &str) -> Option<&str> {
    let start = s.find('{')?;
    let end = s.rfind('}')?;
    (end >= start).then_some(&s[start..=end])
}

fn normalize_category(raw: &str) -> String {
    let cleaned = raw.trim().trim_matches('"').trim();
    if cleaned.is_empty() {
        return "General".into();
    }
    truncate_chars(cleaned, 32)
}

/// Canonical repo scope for a session's `cwd`: nearest ancestor containing `.git`, else normalized `cwd`.
pub fn resolve_repo_scope(cwd: Option<&str>) -> String {
    let Some(raw) = cwd.map(str::trim).filter(|s| !s.is_empty()) else {
        return "global".into();
    };
    let path = Path::new(raw);
    let mut cur = Some(path);
    while let Some(dir) = cur {
        if dir.join(".git").exists() {
            return normalize_path_key(dir);
        }
        cur = dir.parent();
    }
    normalize_path_key(path)
}

fn normalize_path_key(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let trimmed = s.trim_end_matches('/');
    if cfg!(windows) {
        trimmed.to_lowercase()
    } else {
        trimmed.to_owned()
    }
}

fn canonical_skill_key(skill: &SkillInput, scope: &str) -> String {
    if let Some(path) = skill.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        normalize_path_key(Path::new(path))
    } else {
        format!("{scope}::{}", bare_skill_name(&skill.name).to_lowercase())
    }
}

fn bare_skill_name(name: &str) -> &str {
    name.strip_prefix("skill:").unwrap_or(name)
}

fn skill_hash(skill: &SkillInput) -> String {
    let mut h = Sha256::new();
    h.update(bare_skill_name(&skill.name).as_bytes());
    h.update(b"\0");
    if let Some(desc) = &skill.description {
        h.update(desc.as_bytes());
    }
    hex::encode(h.finalize())
}

fn batch_fingerprint(scope: &str, force: bool, items: &[(String, String, SkillInput)]) -> String {
    let mut h = Sha256::new();
    h.update(scope.as_bytes());
    h.update(if force { b"\x01" } else { b"\x00" });
    let mut pairs: Vec<(&str, &str)> = items
        .iter()
        .map(|(k, hash, _)| (k.as_str(), hash.as_str()))
        .collect();
    pairs.sort_unstable();
    for (k, hash) in pairs {
        h.update(k.as_bytes());
        h.update(b"=");
        h.update(hash.as_bytes());
        h.update(b"\n");
    }
    hex::encode(h.finalize())
}

fn ordered_categories(
    entries: &HashMap<String, SkillGroupEntry>,
    preferred: &[String],
) -> Vec<String> {
    let present: HashSet<&str> = entries.values().map(|e| e.category.as_str()).collect();
    let mut result: Vec<String> = preferred
        .iter()
        .filter(|c| present.contains(c.as_str()))
        .cloned()
        .collect();
    let mut rest: Vec<String> = present
        .into_iter()
        .filter(|c| !result.iter().any(|r| r == c))
        .map(str::to_owned)
        .collect();
    rest.sort_by(|a, b| {
        let a_gen = a == "General";
        let b_gen = b == "General";
        a_gen.cmp(&b_gen).then_with(|| a.cmp(b))
    });
    result.extend(rest);
    result
}

/// Deterministic local fallback classifier (zero logins, 0 ms).
pub fn classify_local_batch(skills: &[SkillInput]) -> HashMap<String, SkillGroupEntry> {
    let mut assigned: HashMap<String, (Option<String>, String)> = HashMap::with_capacity(skills.len());
    let mut prefix_counts: HashMap<String, usize> = HashMap::new();

    for skill in skills {
        let bare = bare_skill_name(&skill.name);
        let desc = skill.description.as_deref().unwrap_or("");
        let cat = skill
            .path
            .as_deref()
            .and_then(read_frontmatter_category)
            .or_else(|| classify_by_keywords(bare, desc));
        if cat.is_none()
            && let Some(prefix) = first_hyphen_prefix(bare)
        {
            *prefix_counts.entry(prefix).or_insert(0) += 1;
        }
        assigned.insert(skill.name.clone(), (cat, trim_quick_fact(desc)));
    }

    let mut out = HashMap::with_capacity(skills.len());
    for skill in skills {
        let bare = bare_skill_name(&skill.name);
        let (cat, quick_fact) = assigned.remove(&skill.name).unwrap_or((None, String::new()));
        let category = cat
            .or_else(|| {
                first_hyphen_prefix(bare)
                    .filter(|p| prefix_counts.get(p).copied().unwrap_or(0) >= 2)
                    .map(|p| title_case_prefix(&p))
            })
            .unwrap_or_else(|| "General".into());
        out.insert(
            skill.name.clone(),
            SkillGroupEntry {
                category,
                quick_fact,
                source: GroupSource::Local,
            },
        );
    }
    out
}

fn read_frontmatter_category(path: &str) -> Option<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).ok()?;
    let mut buf = vec![0u8; FRONTMATTER_READ_LIMIT];
    let n = file.read(&mut buf).ok()?;
    buf.truncate(n);
    let text = String::from_utf8_lossy(&buf);
    let mut lines = text.lines();
    if lines.next()?.trim() != "---" {
        return None;
    }
    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" {
            break;
        }
        if let Some(rest) = trimmed
            .strip_prefix("category:")
            .or_else(|| trimmed.strip_prefix("group:"))
        {
            let val = rest.trim().trim_matches('"').trim_matches('\'').trim();
            if !val.is_empty() {
                return Some(normalize_category(val));
            }
        }
    }
    None
}

fn classify_by_keywords(bare: &str, desc: &str) -> Option<String> {
    let name_l = bare.to_lowercase();
    let hay = format!("{name_l} {}", desc.to_lowercase());

    if name_l.starts_with("omp-")
        || name_l.starts_with("session-")
        || hay.contains("omp desktop")
        || hay.contains("omp cli")
        || hay.contains("~/.omp")
    {
        return Some("OMP & Desktop".into());
    }
    if has_any(
        &name_l,
        &["release", "deploy", "pulse", "cdn", "csp", "rollout"],
    ) || has_any(&hay, &["release train", "production pipeline", "csp.json"])
    {
        return Some("Releases & Deploy".into());
    }
    if has_any(
        &name_l,
        &["pr-", "commit", "worktree", "git-", "pipeline", "full-send"],
    ) || has_any(&hay, &["pull request", "azure devops pipeline", "git worktree"])
    {
        return Some("Git & PRs".into());
    }
    if has_any(
        &name_l,
        &["test", "repro", "debug", "validator", "eval", "lint"],
    ) || has_any(&hay, &["reproduce", "validate, test, eval"])
    {
        return Some("Testing & Debug".into());
    }
    if has_any(&name_l, &["database", "kusto", "sql", "query", "icm"])
        || has_any(&hay, &["kusto", "dataverse", "telemetry"])
    {
        return Some("Data & Queries".into());
    }
    if has_any(
        &name_l,
        &["doc", "podcast", "meeting", "bookmark", "messaging", "wiki", "plan"],
    ) || has_any(&hay, &["docx/pdf", "meeting transcript", "browser bookmarks", "teams"])
    {
        return Some("Docs & Comms".into());
    }
    None
}

fn has_any(hay: &str, needles: &[&str]) -> bool {
    needles.iter().any(|n| hay.contains(n))
}

fn first_hyphen_prefix(bare: &str) -> Option<String> {
    let (head, _) = bare.split_once('-')?;
    if head.len() >= 2 {
        Some(head.to_lowercase())
    } else {
        None
    }
}

fn title_case_prefix(prefix: &str) -> String {
    if prefix.len() <= 3 && prefix.chars().all(|c| c.is_ascii_alphabetic()) {
        return prefix.to_ascii_uppercase();
    }
    let mut chars = prefix.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => "General".into(),
    }
}

pub fn trim_quick_fact(desc: &str) -> String {
    let cleaned: String = desc.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty() {
        return String::new();
    }
    let stripped = strip_lead_in(&cleaned);
    // Prefer the first sentence if it is short enough to be meaningful.
    let first_sentence = stripped
        .split_once(". ")
        .map(|(head, _)| head)
        .unwrap_or(stripped)
        .trim_end_matches('.');
    truncate_word_boundary(first_sentence, MAX_QUICK_FACT_CHARS)
}

fn strip_lead_in(s: &str) -> &str {
    for prefix in [
        "Use when the user asks to ",
        "Use when the user wants to ",
        "Use whenever the user asks to ",
        "Use whenever the user wants to ",
        "Use when ",
        "Use whenever ",
    ] {
        if let Some(rest) = s.strip_prefix(prefix)
            && !rest.is_empty()
        {
            return rest;
        }
    }
    s
}

fn truncate_word_boundary(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_owned();
    }
    let truncated: String = s.chars().take(max_chars.saturating_sub(1)).collect();
    if let Some(pos) = truncated.rfind(' ')
        && pos > max_chars / 2
    {
        return format!("{}…", &truncated[..pos]);
    }
    format!("{truncated}…")
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_owned();
    }
    s.chars().take(max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_classifier_groups_keywords_and_shared_prefixes() {
        let skills = vec![
            SkillInput {
                name: "skill:omp-atomic-update".into(),
                description: Some("Safely update the shared Windows OMP executable.".into()),
                path: None,
            },
            SkillInput {
                name: "skill:pr-pipeline-watch".into(),
                description: Some("Watch GHE PR Azure DevOps pipeline checks.".into()),
                path: None,
            },
            SkillInput {
                name: "skill:acme-deploy".into(),
                description: Some("Run acme internal tool A.".into()),
                path: None,
            },
            SkillInput {
                name: "skill:acme-lint".into(),
                description: Some("Run acme internal tool B.".into()),
                path: None,
            },
            SkillInput {
                name: "skill:acme-one".into(),
                description: Some("Something custom for acme.".into()),
                path: None,
            },
            SkillInput {
                name: "skill:acme-two".into(),
                description: Some("Another custom acme helper.".into()),
                path: None,
            },
        ];
        let map = classify_local_batch(&skills);
        assert_eq!(map["skill:omp-atomic-update"].category, "OMP & Desktop");
        assert_eq!(map["skill:pr-pipeline-watch"].category, "Git & PRs");
        assert_eq!(map["skill:acme-one"].category, "Acme");
        assert_eq!(map["skill:acme-two"].category, "Acme");
    }

    #[test]
    fn parses_fenced_and_raw_llm_json() {
        let raw = "```json\n{\"skills\":[{\"name\":\"omp-cli-parity\",\"category\":\"OMP & Desktop\",\"quickFact\":\"Check Desktop compatibility with OMP CLI\"}]}\n```";
        let parsed = parse_llm_response(raw).expect("valid json");
        let (cat, fact) = &parsed["omp-cli-parity"];
        assert_eq!(cat, "OMP & Desktop");
        assert_eq!(fact, "Check Desktop compatibility with OMP CLI");
    }

    #[test]
    fn canonical_key_separates_repo_skills_and_shares_global_skills() {
        let global = SkillInput {
            name: "skill:deploy".into(),
            description: None,
            path: Some(r"C:\Users\me\.omp\skills\deploy\SKILL.md".into()),
        };
        let repo_a = SkillInput {
            name: "skill:deploy".into(),
            description: None,
            path: Some(r"C:\j\repoA\.omp\skills\deploy\SKILL.md".into()),
        };
        let repo_b = SkillInput {
            name: "skill:deploy".into(),
            description: None,
            path: Some(r"C:\j\repoB\.omp\skills\deploy\SKILL.md".into()),
        };
        assert_eq!(
            canonical_skill_key(&global, "c:/j/repoa"),
            canonical_skill_key(&global, "c:/j/repob")
        );
        assert_ne!(
            canonical_skill_key(&repo_a, "c:/j/repoa"),
            canonical_skill_key(&repo_b, "c:/j/repob")
        );
    }

    #[test]
    fn trim_quick_fact_strips_boilerplate_and_caps_length() {
        let desc = "Use when the user wants to hide, exclude, limit, declutter, or restore models shown in OMP Desktop model pickers. Proposes a policy.";
        let fact = trim_quick_fact(desc);
        assert!(fact.starts_with("hide, exclude"));
        assert!(fact.chars().count() <= MAX_QUICK_FACT_CHARS);
    }
}
