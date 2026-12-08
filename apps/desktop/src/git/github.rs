//! Explicit GitHub PR publication. The native preview binds the request and a
//! one-use approval to the selected workspace and current vault credential.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use reqwest::{header, Client, Request, StatusCode, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::net_guard::NetGuard;
use crate::secrets::{SecretVault, GITHUB_PR_CREDENTIAL};
use crate::workspace::WorkspaceState;

const API: &str = "https://api.github.com";
const REVIEW_TTL: Duration = Duration::from_secs(300);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_RESPONSE: usize = 512 * 1024;
const UNCERTAIN: &str =
    "GitHub may have received the request. Check that repository for the pull request before trying again.";

#[derive(Clone, Debug, PartialEq, Eq)]
struct WorkspaceIdentity {
    root: PathBuf,
    #[cfg(unix)]
    inode: (u64, u64),
}

impl WorkspaceIdentity {
    fn selected(state: &WorkspaceState, expected: &str) -> Result<Self, String> {
        let root = state.get().ok_or("Open the Git workspace first.")?;
        let expected = Path::new(expected);
        if !expected.is_absolute()
            || (expected != root && expected.canonicalize().ok().as_ref() != Some(&root))
        {
            return Err("The workspace changed. Review the pull request again.".into());
        }
        let current = root
            .symlink_metadata()
            .map_err(|_| "The workspace is unavailable.")?;
        if !current.is_dir() || root.canonicalize().ok().as_ref() != Some(&root) {
            return Err("The workspace directory changed. Select it again.".into());
        }
        Ok(Self {
            root,
            #[cfg(unix)]
            inode: {
                use std::os::unix::fs::MetadataExt;
                (current.dev(), current.ino())
            },
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    repository: String,
    head: String,
    base: String,
    title: String,
    body: String,
}

fn repository(raw: &str) -> Result<(&str, &str), String> {
    let invalid = || "Enter a GitHub repository as owner/name.".to_owned();
    let (owner, name) = raw.split_once('/').ok_or_else(invalid)?;
    let valid_owner = (1..=39).contains(&owner.len())
        && !owner.starts_with('-')
        && !owner.ends_with('-')
        && owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-');
    let valid_name = (1..=100).contains(&name.len())
        && !matches!(name, "." | "..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    if !valid_owner || !valid_name {
        return Err(invalid());
    }
    Ok((owner, name))
}

fn valid_branch(name: &str) -> bool {
    (1..=255).contains(&name.len())
        && name != "@"
        && !name.starts_with('-')
        && !name.ends_with('.')
        && !name.contains("..")
        && !name.contains("@{")
        && !name.starts_with("refs/")
        && !name.chars().any(|c| {
            c.is_control()
                || c.is_whitespace()
                || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
        })
        && name
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

impl Draft {
    fn validated(mut self) -> Result<Self, String> {
        self.repository = self.repository.trim().to_owned();
        repository(&self.repository)?;
        self.head = self.head.trim().to_owned();
        self.base = self.base.trim().to_owned();
        if !valid_branch(&self.head) || !valid_branch(&self.base) || self.head == self.base {
            return Err(
                "Choose two different published branch names in the same repository.".into(),
            );
        }
        self.title = self.title.trim().to_owned();
        if !(1..=256).contains(&self.title.chars().count())
            || self.title.chars().any(char::is_control)
        {
            return Err("Enter a title of 1–256 characters on a single line.".into());
        }
        if self.body.len() > 65_536 || self.body.contains('\0') {
            return Err(
                "The pull request description exceeds 64 KiB or contains invalid text.".into(),
            );
        }
        Ok(self)
    }

    fn endpoint(&self) -> Result<Url, String> {
        let (owner, name) = repository(&self.repository)?;
        let mut url = Url::parse(API).expect("constant GitHub API URL");
        url.path_segments_mut()
            .expect("GitHub API base has a path")
            .extend(["repos", owner, name, "pulls"]);
        Ok(url)
    }
}

#[derive(Serialize)]
pub struct ReviewView {
    id: String,
    destination: String,
    draft: Draft,
}

struct Review {
    id: String,
    draft: Draft,
    workspace: WorkspaceIdentity,
    credential: [u8; 32],
    created: Instant,
}

#[derive(Default)]
pub struct PullRequests {
    pending: Mutex<Option<Review>>,
    publishing: tokio::sync::Mutex<()>,
}

impl PullRequests {
    fn prepare(
        &self,
        draft: Draft,
        workspace: WorkspaceIdentity,
        credential: [u8; 32],
    ) -> Result<ReviewView, String> {
        let draft = draft.validated()?;
        let mut bytes = [0u8; 24];
        getrandom::getrandom(&mut bytes).map_err(|_| "Could not create a one-use review.")?;
        let id = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let view = ReviewView {
            id,
            destination: draft.endpoint()?.to_string(),
            draft,
        };
        *self.pending.lock() = Some(Review {
            id: view.id.clone(),
            draft: view.draft.clone(),
            workspace,
            credential,
            created: Instant::now(),
        });
        Ok(view)
    }

    fn consume(
        &self,
        id: &str,
        workspace: &WorkspaceIdentity,
        credential: &[u8; 32],
    ) -> Result<Draft, String> {
        let mut pending = self.pending.lock();
        if !pending.as_ref().is_some_and(|review| {
            id == review.id
                && review.created.elapsed() < REVIEW_TTL
                && workspace == &review.workspace
                && credential == &review.credential
        }) {
            return Err(
                "This review expired or changed. Review the exact pull request again.".into(),
            );
        }
        Ok(pending.take().expect("matching pending review").draft)
    }

    fn discard(&self, id: &str) {
        let mut pending = self.pending.lock();
        if pending.as_ref().is_some_and(|review| review.id == id) {
            *pending = None;
        }
    }
}

#[derive(Serialize)]
pub struct Availability {
    configured: bool,
    reason: Option<String>,
}

#[derive(Serialize)]
pub struct Receipt {
    number: u32,
    url: String,
}

fn valid_token(token: &str) -> bool {
    (24..=255).contains(&token.len())
        && (token.starts_with("github_pat_") || token.starts_with("ghp_"))
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn token(vault: &SecretVault) -> Result<Zeroizing<String>, String> {
    vault
        .get(GITHUB_PR_CREDENTIAL)
        .filter(|token| valid_token(token))
        .ok_or_else(|| {
            "Save a GitHub personal access token with pull requests write permission first.".into()
        })
}

fn fingerprint(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

fn client() -> Result<Client, String> {
    Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|_| "The secure GitHub connection could not be configured.".into())
}

fn request(client: &Client, draft: &Draft, token: &str) -> Result<Request, String> {
    #[derive(Serialize)]
    struct Message<'a> {
        head: &'a str,
        base: &'a str,
        title: &'a str,
        body: &'a str,
    }
    let authorization = Zeroizing::new(format!("Bearer {token}"));
    let mut authorization = header::HeaderValue::from_str(&authorization)
        .map_err(|_| "The saved GitHub access token is invalid.")?;
    authorization.set_sensitive(true);
    client
        .post(draft.endpoint()?)
        .header(header::AUTHORIZATION, authorization)
        .header(header::ACCEPT, "application/vnd.github+json")
        .header(header::USER_AGENT, "Zoc-AI-Desktop")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .json(&Message {
            head: &draft.head,
            base: &draft.base,
            title: &draft.title,
            body: &draft.body,
        })
        .build()
        .map_err(|_| "The GitHub request could not be prepared.".into())
}

fn failure(status: StatusCode) -> &'static str {
    match status {
        StatusCode::UNAUTHORIZED => "GitHub rejected the token. Check whether it is valid or expired.",
        StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => "GitHub denied or rate-limited the request. Check repository access and pull requests write permission.",
        StatusCode::NOT_FOUND => "GitHub could not find the repository with the saved token. Check its name and token access.",
        StatusCode::UNPROCESSABLE_ENTITY => "GitHub could not open this pull request. Check that both branches are published, differ, and have no existing pull request.",
        status if status.is_redirection() => "GitHub redirected this repository. Review its current owner and name before trying again.",
        _ => UNCERTAIN,
    }
}

fn receipt(draft: &Draft, bytes: &[u8]) -> Result<Receipt, String> {
    #[derive(Deserialize)]
    struct GithubReceipt {
        number: u32,
        html_url: String,
    }
    let result: GithubReceipt = serde_json::from_slice(bytes).map_err(|_| UNCERTAIN)?;
    let (owner, name) = repository(&draft.repository)?;
    let expected = format!("https://github.com/{owner}/{name}/pull/{}", result.number);
    if result.number == 0 || !result.html_url.eq_ignore_ascii_case(&expected) {
        return Err(UNCERTAIN.into());
    }
    Ok(Receipt {
        number: result.number,
        url: expected,
    })
}

#[tauri::command]
pub fn github_pr_status(
    expected_root: String,
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    guard: tauri::State<'_, Arc<NetGuard>>,
    vault: tauri::State<'_, Arc<SecretVault>>,
) -> Availability {
    Availability {
        configured: token(&vault).is_ok(),
        reason: WorkspaceIdentity::selected(&workspace, &expected_root)
            .map(|_| ())
            .and_then(|_| guard.check_url(API))
            .err(),
    }
}

#[tauri::command]
pub fn github_pr_credential(
    value: Option<String>,
    service: tauri::State<'_, PullRequests>,
    vault: tauri::State<'_, Arc<SecretVault>>,
) -> Result<Option<bool>, String> {
    let _publishing = service
        .publishing
        .try_lock()
        .map_err(|_| "Wait for the GitHub request to finish.")?;
    let mut pending = service.pending.lock();
    *pending = None;
    let Some(value) = value.map(Zeroizing::new) else {
        vault.clear(GITHUB_PR_CREDENTIAL)?;
        return Ok(None);
    };
    let normalized = value.trim();
    if !valid_token(normalized) {
        return Err("Enter a valid GitHub personal access token.".into());
    }
    vault
        .set(GITHUB_PR_CREDENTIAL, normalized)
        .map(|result| Some(result.durable))
}

#[tauri::command]
pub fn github_pr_preview(
    expected_root: String,
    draft: Draft,
    service: tauri::State<'_, PullRequests>,
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    guard: tauri::State<'_, Arc<NetGuard>>,
    vault: tauri::State<'_, Arc<SecretVault>>,
) -> Result<ReviewView, String> {
    let _publishing = service
        .publishing
        .try_lock()
        .map_err(|_| "Wait for the GitHub request to finish.")?;
    let scope = WorkspaceIdentity::selected(&workspace, &expected_root)?;
    guard.check_url(API)?;
    service.prepare(draft, scope, fingerprint(&token(&vault)?))
}

#[tauri::command]
pub fn github_pr_discard(review_id: String, service: tauri::State<'_, PullRequests>) {
    service.discard(&review_id);
}

#[tauri::command]
pub async fn github_pr_publish(
    expected_root: String,
    review_id: String,
    service: tauri::State<'_, PullRequests>,
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    guard: tauri::State<'_, Arc<NetGuard>>,
    vault: tauri::State<'_, Arc<SecretVault>>,
) -> Result<Receipt, String> {
    let _publishing = service
        .publishing
        .try_lock()
        .map_err(|_| "A GitHub request is already being submitted.")?;
    let scope = WorkspaceIdentity::selected(&workspace, &expected_root)?;
    guard.check_url(API)?;
    let token = token(&vault)?;
    let draft = service.consume(&review_id, &scope, &fingerprint(&token))?;
    let client = client()?;
    let request = request(&client, &draft, &token)?;
    drop(token);
    if WorkspaceIdentity::selected(&workspace, &expected_root)? != scope {
        return Err("The workspace changed. Review the pull request again.".into());
    }
    guard.check_url(request.url().as_str())?;
    let mut response = client.execute(request).await.map_err(|_| UNCERTAIN)?;
    if response.status() != StatusCode::CREATED {
        return Err(failure(response.status()).into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| UNCERTAIN)? {
        if bytes.len() + chunk.len() > MAX_RESPONSE {
            return Err(UNCERTAIN.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    receipt(&draft, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = "person-example/project.example";

    fn draft() -> Draft {
        Draft {
            repository: FIXTURE.into(),
            head: "feature/one".into(),
            base: "main".into(),
            title: " Readable title ".into(),
            body: "First line\nSecond line".into(),
        }
    }

    #[test]
    fn github_pr_review_authorizes_only_its_exact_draft_workspace_and_credential() {
        let service = PullRequests::default();
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let workspace = WorkspaceState::default();
        let selected = root.path().canonicalize().unwrap();
        let second = other.path().canonicalize().unwrap();
        workspace.set(Some(selected.clone()));
        let scope = WorkspaceIdentity::selected(&workspace, selected.to_str().unwrap()).unwrap();
        workspace.set(Some(second.clone()));
        assert!(WorkspaceIdentity::selected(&workspace, selected.to_str().unwrap()).is_err());
        let foreign = WorkspaceIdentity::selected(&workspace, second.to_str().unwrap()).unwrap();
        let credential = [7; 32];
        let view = service.prepare(draft(), scope.clone(), credential).unwrap();
        assert_eq!(view.destination, format!("{API}/repos/{FIXTURE}/pulls"));
        assert!(service.consume(&view.id, &foreign, &credential).is_err());
        assert!(service.consume(&view.id, &scope, &[8; 32]).is_err());
        let approved = service.consume(&view.id, &scope, &credential).unwrap();
        assert_eq!(approved, view.draft);
        assert_eq!(approved.title, "Readable title");
        assert!(service.consume(&view.id, &scope, &credential).is_err());
    }

    #[test]
    fn github_pr_review_cannot_be_replayed_after_replacement_expiry_or_cancel() {
        let service = PullRequests::default();
        let root = tempfile::tempdir().unwrap();
        let workspace = WorkspaceState::default();
        let selected = root.path().canonicalize().unwrap();
        workspace.set(Some(selected.clone()));
        let scope = WorkspaceIdentity::selected(&workspace, selected.to_str().unwrap()).unwrap();
        let old = service.prepare(draft(), scope.clone(), [7; 32]).unwrap();
        let current = service.prepare(draft(), scope.clone(), [7; 32]).unwrap();
        assert!(service.consume(&old.id, &scope, &[7; 32]).is_err());
        service.pending.lock().as_mut().unwrap().created -= REVIEW_TTL;
        assert!(service.consume(&current.id, &scope, &[7; 32]).is_err());
        let cancelled = service.prepare(draft(), scope.clone(), [7; 32]).unwrap();
        service.discard(&cancelled.id);
        assert!(service.consume(&cancelled.id, &scope, &[7; 32]).is_err());
    }

    #[test]
    fn github_pr_validates_fixed_destination_and_published_branch_shapes() {
        for invalid in [
            "owner",
            "https://github.com/owner/repo",
            "owner/.",
            "owner/..",
            "owner/repo?query=1",
            "owner/repo%2f",
            "owner/repo/extra",
            "-owner/repo",
        ] {
            let mut candidate = draft();
            candidate.repository = invalid.into();
            assert!(candidate.validated().is_err(), "{invalid}");
        }
        for branch in [
            "main",
            "fork:topic",
            "refs/heads/topic",
            "topic..main",
            "a/.b",
            "a\nb",
        ] {
            let mut candidate = draft();
            candidate.head = branch.into();
            assert!(candidate.validated().is_err(), "{branch}");
        }
    }

    #[test]
    fn github_pr_only_prepares_a_post_with_exact_fields_and_a_sensitive_credential() {
        let draft = draft().validated().unwrap();
        let request = request(&client().unwrap(), &draft, "test-native-secret").unwrap();
        assert_eq!(request.method(), reqwest::Method::POST);
        assert_eq!(
            request.url().as_str(),
            format!("{API}/repos/{FIXTURE}/pulls")
        );
        assert!(request.headers()[header::AUTHORIZATION].is_sensitive());
        let body: serde_json::Value =
            serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(
            body,
            serde_json::json!({
                "head": "feature/one", "base": "main", "title": "Readable title",
                "body": "First line\nSecond line"
            })
        );
        assert!(NetGuard::from_sources(true, None)
            .check_url(request.url().as_str())
            .is_err());
    }

    #[test]
    fn github_pr_preserves_unicode_branch_code_points_in_the_payload() {
        let mut proposed = draft();
        proposed.head = "Caf\u{e9}/\u{200b}topic\u{202e}".into();
        proposed.base = "Cafe\u{301}/main".into();
        let reviewed = proposed.clone().validated().unwrap();
        let request = request(&client().unwrap(), &reviewed, "test-native-secret").unwrap();
        let body = request.body().unwrap().as_bytes().unwrap();
        let payload: serde_json::Value = serde_json::from_slice(body).unwrap();
        assert_eq!(payload["head"], proposed.head);
        assert_eq!(payload["base"], proposed.base);
    }

    #[test]
    fn github_pr_receipt_accepts_only_the_confirmed_repository_and_positive_number() {
        let draft = draft();
        let url = format!("https://github.com/{FIXTURE}/pull/42");
        let good = serde_json::json!({"number": 42, "html_url": url});
        let reported = receipt(&draft, good.to_string().as_bytes()).unwrap();
        assert_eq!(reported.number, 42);
        assert_eq!(reported.url, url);
        for bad in [
            serde_json::json!({"number": 42, "html_url": "https://github.com/other/project/pull/42"}),
            serde_json::json!({"number": 42, "html_url": "https://example.com/pull/42"}),
            serde_json::json!({"number": 0, "html_url": format!("https://github.com/{FIXTURE}/pull/0")}),
        ] {
            assert_eq!(
                receipt(&draft, bad.to_string().as_bytes()).err().as_deref(),
                Some(UNCERTAIN)
            );
        }
        assert_eq!(failure(StatusCode::BAD_GATEWAY), UNCERTAIN);
    }
}
