//! `f10-auth` operations as pure functions over the store (design §6.1, contracts `rtcAuth.ts`).
//! Every request re-reads the caller's session: a revoked caller gets `forbidden` (the channel
//! layer closes the channel). Channel framing, ids and subscriptions are `auth_channel`'s; the
//! caller persists the state when an outcome says it changed.

use serde_json::{Map, Value, json};

use crate::policy::Policy;
use crate::scopes::{self, ACCESS_READ, ACCESS_WRITE, ORCHESTRATION_READ};
use crate::signaling::keys::wipe_string;
use crate::signaling::pairing_link::{
    LinkFragment, compress_point, format_link, is_hooks_listen, normalize_service_url,
    stun_url_problem,
};
use crate::signaling::payload::{device_label, is_topic_prefix, js_trim, mailbox_topic};
use crate::store::{
    Device, MAX_OPEN_GUEST_LINKS, MAX_OPEN_PAIRING_LINKS, PairingLink, State, Subject,
    is_ntfy_token,
};

/// `RtcAuthPairingCreateArgs.ttlMinutes` at most (7 days).
pub const MAX_PAIRING_TTL_MINUTES: u64 = 7 * 24 * 60;
pub const DEFAULT_PAIRING_TTL_MINUTES: u64 = 5;
const BOOTSTRAP_TTL_MS: u64 = 10 * 60 * 1000;
const MINUTE_MS: u64 = 60 * 1000;
/// Why `topicPrefix` can't change (S3 review F4): devices and links read mailboxes under it.
pub const PREFIX_LOCKED: &str = "the topic prefix can't change while a non-desktop device is \
     paired, a pairing link is open or a guest has access: revoke them first";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    Forbidden,
    ScopeNotHeld,
    Invalid,
    UnknownOp,
    Busy,
    PrefixLocked,
    Unavailable,
    DuplicateId,
    Policy,
    /// Not on disk. A change still applies until the next start; a new link was withdrawn.
    StateUnsaved,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Forbidden => "forbidden",
            Self::ScopeNotHeld => "scope_not_held",
            Self::Invalid => "invalid",
            Self::UnknownOp => "unknown_op",
            Self::Busy => "busy",
            Self::PrefixLocked => "prefix_locked",
            Self::Unavailable => "unavailable",
            Self::DuplicateId => "duplicate_id",
            Self::Policy => "policy",
            Self::StateUnsaved => "state_unsaved",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthError {
    pub code: ErrorCode,
    pub detail: Option<String>,
}

impl AuthError {
    pub fn new(code: ErrorCode) -> Self {
        Self { code, detail: None }
    }

    fn with(code: ErrorCode, detail: &str) -> Self {
        Self {
            code,
            detail: Some(detail.to_owned()),
        }
    }

    /// `RtcAuthErrorBody`.
    pub fn to_json(&self) -> Value {
        match &self.detail {
            Some(detail) => json!({ "code": self.code.as_str(), "detail": detail }),
            None => json!({ "code": self.code.as_str() }),
        }
    }
}

fn invalid(detail: &str) -> AuthError {
    AuthError::with(ErrorCode::Invalid, detail)
}

/// What the channel layer does with a request that passed its checks.
#[derive(Debug, Clone, PartialEq)]
pub enum Reply {
    Result(Value),
    /// Answer this `AuthAccessSnapshot`, then send `access` events.
    SubscribeAccess(Value),
    /// Answer the gateway status (run loop's), then send `status` events.
    SubscribeStatus,
    /// Run the ntfy checks (ntfy module) and answer their result.
    SettingsTest,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Outcome {
    pub reply: Reply,
    /// The state changed: persist it and notify `access` subscribers.
    pub changed: bool,
    /// Sessions this request revoked: close their peers, tell Node (REVOKED per session).
    pub revoked: Vec<String>,
    /// `device.revokeOthers`: Node also drops its own principals.
    pub revoke_others: bool,
    /// A pairing link this request made: withdrawn when it can't be saved.
    pub created_link: Option<String>,
}

impl Outcome {
    fn result(value: Value) -> Self {
        Self {
            reply: Reply::Result(value),
            changed: false,
            revoked: Vec::new(),
            revoke_others: false,
            created_link: None,
        }
    }

    fn changed(mut self) -> Self {
        self.changed = true;
        self
    }
}

pub struct Ctx<'a> {
    pub state: &'a mut State,
    pub policy: &'a Policy,
    pub now_ms: u64,
    /// Whether a session has a live peer now (for `connected` in the access snapshot).
    pub connected: &'a dyn Fn(&str) -> bool,
    /// Whether the running server serves guests.
    pub takes_guests: bool,
}

/// Whether `op`'s answer promises something is on disk. Anything not known to only read does.
pub fn writes(op: &str) -> bool {
    !matches!(
        op,
        "access.subscribe" | "settings.get" | "settings.test" | "status.subscribe"
    )
}

/// Runs `op` for the device session `caller`.
pub fn dispatch(
    caller: &str,
    op: &str,
    args: Option<&Value>,
    ctx: &mut Ctx<'_>,
) -> Result<Outcome, AuthError> {
    let Some(me) = ctx.state.live_device(caller, ctx.now_ms).cloned() else {
        return Err(AuthError::new(ErrorCode::Forbidden));
    };
    // It has no `f10-auth` channel; ops on one's own session ask for no scope.
    if me.is_guest() {
        return Err(AuthError::new(ErrorCode::Forbidden));
    }
    let empty = Map::new();
    let args = match args {
        None => &empty,
        Some(Value::Object(map)) => map,
        Some(_) => return Err(invalid("args must be an object")),
    };
    let need = |scope: &str| {
        if scopes::holds(&me.scopes, scope) {
            Ok(())
        } else {
            Err(AuthError::new(ErrorCode::Forbidden))
        }
    };
    match op {
        "access.subscribe" => {
            need(ACCESS_READ)?;
            Ok(Outcome {
                reply: Reply::SubscribeAccess(access_snapshot(ctx, Some(caller))),
                ..Outcome::result(Value::Null)
            })
        }
        "pairing.create" => {
            need(ACCESS_WRITE)?;
            pairing_create(&me, args, ctx)
        }
        "pairing.revoke" => {
            need(ACCESS_WRITE)?;
            let id = string_arg(args, "pairingLinkId")?;
            let revoked = ctx.state.revoke_link(js_trim(id));
            let outcome = Outcome::result(json!({ "revoked": revoked }));
            Ok(if revoked { outcome.changed() } else { outcome })
        }
        "guest.create" => {
            // The link reads a thread, so its maker must be able to.
            need(ACCESS_WRITE)?;
            need(ORCHESTRATION_READ)?;
            guest_create(&me, ctx)
        }
        "guest.revokeLink" => {
            need(ACCESS_WRITE)?;
            let share_id = js_trim(string_arg(args, "shareId")?);
            let revoked = ctx.state.revoke_guest_link(share_id);
            let outcome = Outcome::result(json!({ "revoked": revoked }));
            Ok(if revoked { outcome.changed() } else { outcome })
        }
        "guest.revoke" => {
            need(ACCESS_WRITE)?;
            let share_id = js_trim(string_arg(args, "shareId")?);
            let revoked = ctx.state.revoke_guest(share_id, ctx.now_ms);
            Ok(Outcome {
                changed: revoked.changed,
                revoked: revoked.sessions,
                ..Outcome::result(json!({ "revoked": revoked.changed }))
            })
        }
        "device.revoke" => {
            let target = js_trim(string_arg(args, "sessionId")?).to_owned();
            if target != caller {
                need(ACCESS_WRITE)?;
            }
            let revoked = ctx.state.revoke(&target, ctx.now_ms);
            let mut outcome = Outcome::result(json!({ "revoked": revoked }));
            if revoked {
                outcome.revoked.push(target);
                outcome = outcome.changed();
            }
            Ok(outcome)
        }
        "device.revokeOthers" => {
            need(ACCESS_WRITE)?;
            let revoked = ctx.state.revoke_others(Some(caller), ctx.now_ms);
            Ok(Outcome {
                reply: Reply::Result(json!({ "revokedCount": revoked.sessions.len() })),
                changed: revoked.changed,
                revoked: revoked.sessions,
                revoke_others: true,
                created_link: None,
            })
        }
        "device.rename" => {
            let target = js_trim(string_arg(args, "sessionId")?).to_owned();
            let label = device_label(string_arg(args, "label")?).ok_or_else(|| {
                invalid("label: 1–80 characters, no control or format characters")
            })?;
            if target != caller {
                need(ACCESS_WRITE)?;
            }
            if !ctx.state.rename(&target, label, ctx.now_ms) {
                return Err(invalid("no such device"));
            }
            Ok(Outcome::result(json!({})).changed())
        }
        "settings.get" => {
            need(ACCESS_READ)?;
            Ok(Outcome::result(settings_json(ctx.state, ctx.now_ms)))
        }
        "settings.update" => {
            // DECISIONS-phase6 round 8 (S6 review F3): the web app and ntfy URLs decide where
            // future links and the token go, so only a device that could grant everything may
            // change them.
            if !scopes::GRANT_SCOPES
                .iter()
                .all(|scope| scopes::holds(&me.scopes, scope))
            {
                return Err(AuthError::with(ErrorCode::Forbidden, SETTINGS_NEED_ALL));
            }
            settings_update(args, ctx)
        }
        "settings.test" => {
            // No proposed values: it tests the stored settings.
            need(ACCESS_WRITE)?;
            if !ntfy_url_allowed(&ctx.state.settings().ntfy_url) {
                return Err(invalid(NTFY_URL_RULE));
            }
            Ok(Outcome {
                reply: Reply::SettingsTest,
                ..Outcome::result(Value::Null)
            })
        }
        "status.subscribe" => {
            need(ACCESS_READ)?;
            Ok(Outcome {
                reply: Reply::SubscribeStatus,
                ..Outcome::result(Value::Null)
            })
        }
        _ => Err(AuthError::new(ErrorCode::UnknownOp)),
    }
}

fn string_arg<'a>(args: &'a Map<String, Value>, key: &str) -> Result<&'a str, AuthError> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|value| !js_trim(value).is_empty())
        .ok_or_else(|| invalid(key))
}

/// A created link: its id, the link URL (the code is inside, shown once) and its expiry. The URL
/// is wiped on drop and left out of `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct CreatedLink {
    pub link: PairingLink,
    pub url: String,
    pub fragment: LinkFragment,
}

impl Drop for CreatedLink {
    fn drop(&mut self) {
        wipe_string(&mut self.url);
    }
}

impl std::fmt::Debug for CreatedLink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CreatedLink")
            .field("link", &self.link)
            .field("fragment", &self.fragment)
            .finish_non_exhaustive()
    }
}

impl CreatedLink {
    /// `RtcCreatePairingLinkResult`.
    pub fn to_json(&self) -> Value {
        json!({
            "pairingLinkId": self.link.id,
            "url": self.url,
            "expiresAt": iso_time(self.link.expires_at),
        })
    }
}

fn pairing_create(
    me: &Device,
    args: &Map<String, Value>,
    ctx: &mut Ctx<'_>,
) -> Result<Outcome, AuthError> {
    let label =
        match args.get("label") {
            None => None,
            Some(Value::String(label)) => Some(device_label(label).ok_or_else(|| {
                invalid("label: 1–80 characters, no control or format characters")
            })?),
            Some(_) => return Err(invalid("label")),
        };
    let wanted = match args.get("scopes") {
        None => me.scopes.clone(),
        Some(Value::Array(values)) => {
            let names = values
                .iter()
                .map(|value| value.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
                .ok_or_else(|| invalid("scopes"))?;
            if names.is_empty() {
                return Err(invalid("scopes must not be empty"));
            }
            let normalized = scopes::normalize(&names).ok_or_else(|| invalid("unknown scope"))?;
            if !scopes::is_subset(&normalized, &me.scopes) {
                return Err(AuthError::new(ErrorCode::ScopeNotHeld));
            }
            normalized
        }
        Some(_) => return Err(invalid("scopes")),
    };
    let ttl_minutes = match args.get("ttlMinutes") {
        None => DEFAULT_PAIRING_TTL_MINUTES,
        Some(value) => value
            .as_u64()
            .filter(|minutes| (1..=MAX_PAIRING_TTL_MINUTES).contains(minutes))
            .ok_or_else(|| invalid("ttlMinutes: 1–10080"))?,
    };
    let created = create_pairing_link(
        ctx.state,
        ctx.policy,
        NewLink {
            subject: Subject::Device,
            label,
            scopes: wanted,
            ttl_ms: ttl_minutes * MINUTE_MS,
            created_by: &me.session_id,
        },
        ctx.now_ms,
    )?;
    Ok(Outcome {
        created_link: Some(created.link.id.clone()),
        ..Outcome::result(created.to_json()).changed()
    })
}

/// What a remote pairing link carries.
pub struct NewLink<'a> {
    pub subject: Subject,
    pub label: Option<String>,
    pub scopes: Vec<String>,
    pub ttl_ms: u64,
    /// The creator's session id, or `admin`.
    pub created_by: &'a str,
}

/// A remote pairing link: `subject: device` from `pairing.create`, `cli` from the admin `pair`.
/// Scopes must already be normalized and allowed for the caller.
pub fn create_pairing_link(
    state: &mut State,
    policy: &Policy,
    link: NewLink<'_>,
    now_ms: u64,
) -> Result<CreatedLink, AuthError> {
    let NewLink {
        subject,
        label,
        scopes,
        ttl_ms,
        created_by,
    } = link;
    if matches!(subject, Subject::Desktop | Subject::Guest) {
        return Err(AuthError::new(ErrorCode::Forbidden));
    }
    remote_links_allowed(state, policy)?;
    if scopes.is_empty() || scopes::normalize(&scopes).as_deref() != Some(&scopes[..]) {
        return Err(invalid("scopes"));
    }
    if open_links(state, false, now_ms) >= MAX_OPEN_PAIRING_LINKS {
        return Err(AuthError::new(ErrorCode::Busy));
    }
    state.prune(now_ms);
    let (link, code) = state
        .create_link(subject, label, scopes, ttl_ms, created_by, now_ms)
        .ok_or_else(|| AuthError::new(ErrorCode::Unavailable))?;
    with_url(state, link, code)
}

/// `guest.create`: the link of a new guest. The server gives it a thread; until then it opens
/// nothing.
fn guest_create(me: &Device, ctx: &mut Ctx<'_>) -> Result<Outcome, AuthError> {
    remote_links_allowed(ctx.state, ctx.policy)?;
    if !ctx.takes_guests {
        return Err(AuthError::with(
            ErrorCode::Unavailable,
            "the server is too old for guest links",
        ));
    }
    if open_links(ctx.state, true, ctx.now_ms) >= MAX_OPEN_GUEST_LINKS {
        return Err(AuthError::new(ErrorCode::Busy));
    }
    ctx.state.prune(ctx.now_ms);
    let (link, code) = ctx
        .state
        .create_guest_link(&me.session_id, ctx.now_ms)
        .ok_or_else(|| AuthError::new(ErrorCode::Unavailable))?;
    let created = with_url(ctx.state, link, code)?;
    let result = json!({
        "shareId": created.link.guest,
        "url": created.url,
        "expiresAt": iso_time(created.link.expires_at),
    });
    Ok(Outcome {
        created_link: Some(created.link.id.clone()),
        ..Outcome::result(result).changed()
    })
}

fn remote_links_allowed(state: &State, policy: &Policy) -> Result<(), AuthError> {
    if !policy.remote_clients {
        return Err(AuthError::with(
            ErrorCode::Policy,
            "a managed policy allows no remote clients",
        ));
    }
    if !state.settings().remote_ready() {
        return Err(AuthError::with(
            ErrorCode::Unavailable,
            "remote access is not set up (ntfy URL, topic prefix and web app URL)",
        ));
    }
    Ok(())
}

/// Open guest links, or all others.
fn open_links(state: &State, guest: bool, now_ms: u64) -> usize {
    state
        .open_links(now_ms)
        .filter(|link| (link.subject == Subject::Guest) == guest)
        .count()
}

/// The new `link` with its URL; without one nobody can use it, so it is taken back.
fn with_url(state: &mut State, link: PairingLink, code: String) -> Result<CreatedLink, AuthError> {
    let fragment = fragment(state, &link, code);
    let settings = state.settings();
    let Some(url) = format_link(&settings.web_app_url, &fragment) else {
        state.revoke_link(&link.id);
        return Err(AuthError::with(ErrorCode::Unavailable, "web app URL"));
    };
    Ok(CreatedLink {
        link,
        url,
        fragment,
    })
}

fn fragment(state: &State, link: &PairingLink, code: String) -> LinkFragment {
    LinkFragment {
        token: code,
        env: state.environment_id().to_owned(),
        sig: compress_point(&state.keys.sig_public).unwrap_or_default(),
        kem: compress_point(&state.keys.kem_public).unwrap_or_default(),
        nt: state.settings().ntfy_url.clone(),
        mb: mailbox_topic(state.topic_prefix(), &link.mailbox),
        g: link.guest.clone(),
    }
}

/// The desktop window's one pairing (design §7.4, DECISIONS round 5): only while no device is
/// paired or every live device is a desktop device; all scopes, `subject: desktop`, 10 minutes;
/// the managed policy does not block it. An earlier unspent bootstrap link is replaced. The
/// fields go to the renderer, which pairs over the local transport (`nt` may be empty). `label`
/// (Electron main's name for the window) names the device unless it isn't a valid label.
pub fn bootstrap_link(
    state: &mut State,
    label: Option<&str>,
    now_ms: u64,
) -> Result<CreatedLink, AuthError> {
    if !state.bootstrap_allowed(now_ms) {
        return Err(AuthError::with(
            ErrorCode::Forbidden,
            "a device is already paired",
        ));
    }
    let stale: Vec<String> = state
        .data
        .pairing_links
        .iter()
        .filter(|link| link.created_by == "bootstrap")
        .map(|link| link.id.clone())
        .collect();
    for id in stale {
        state.revoke_link(&id);
    }
    state.prune(now_ms);
    let (link, code) = state
        .create_link(
            Subject::Desktop,
            label.and_then(device_label),
            scopes::all_grant_scopes(),
            BOOTSTRAP_TTL_MS,
            "bootstrap",
            now_ms,
        )
        .ok_or_else(|| AuthError::new(ErrorCode::Unavailable))?;
    let fragment = fragment(state, &link, code);
    Ok(CreatedLink {
        link,
        url: String::new(),
        fragment,
    })
}

/// `RtcGatewaySettings`: the token is never sent back, only whether it is set.
pub fn settings_json(state: &State, now_ms: u64) -> Value {
    let settings = state.settings();
    json!({
        "remoteEnabled": settings.remote_enabled,
        "ntfyUrl": settings.ntfy_url,
        "ntfyTokenSet": !settings.ntfy_token.is_empty(),
        "topicPrefix": settings.topic_prefix,
        "topicPrefixLocked": state.topic_prefix_locked(now_ms),
        "webAppUrl": settings.web_app_url,
        "stunUrl": settings.stun_url,
        "hooksListen": settings.hooks_listen,
        "hooksPublicUrl": settings.hooks_public_url,
    })
}

/// `RtcGatewaySettingsPatch`: keys left out keep their value, `""` clears a field. All checks run
/// before anything changes. Also the admin `config set`.
pub fn settings_update(args: &Map<String, Value>, ctx: &mut Ctx<'_>) -> Result<Outcome, AuthError> {
    let text = |key: &str| -> Result<Option<String>, AuthError> {
        match args.get(key) {
            None => Ok(None),
            Some(Value::String(value)) => Ok(Some(js_trim(value).to_owned())),
            Some(_) => Err(invalid(key)),
        }
    };
    let url = |key: &str| -> Result<Option<String>, AuthError> {
        match text(key)? {
            Some(value) if !value.is_empty() => normalize_service_url(&value)
                .map(Some)
                .ok_or_else(|| invalid(key)),
            other => Ok(other),
        }
    };
    let mut next = ctx.state.settings().clone();
    if let Some(value) = args.get("remoteEnabled") {
        next.remote_enabled = value.as_bool().ok_or_else(|| invalid("remoteEnabled"))?;
    }
    if let Some(value) = url("ntfyUrl")? {
        if !ntfy_url_allowed(&value) {
            return Err(invalid(NTFY_URL_RULE));
        }
        // S6 review F2: the token belongs to the old server.
        if origin(&value) != origin(&next.ntfy_url) && !args.contains_key("ntfyToken") {
            next.ntfy_token.clear();
        }
        next.ntfy_url = value;
    }
    if let Some(value) = url("webAppUrl")? {
        next.web_app_url = value;
    }
    if let Some(value) = text("ntfyToken")? {
        if !is_ntfy_token(&value) {
            return Err(invalid("ntfyToken"));
        }
        next.ntfy_token = value;
    }
    if let Some(value) = text("topicPrefix")? {
        if !value.is_empty() && !is_topic_prefix(&value) {
            return Err(invalid("topicPrefix"));
        }
        if value != next.topic_prefix && ctx.state.topic_prefix_locked(ctx.now_ms) {
            return Err(AuthError::with(ErrorCode::PrefixLocked, PREFIX_LOCKED));
        }
        next.topic_prefix = value;
    }
    if let Some(value) = text("stunUrl")? {
        if !value.is_empty() && stun_url_problem(&value).is_some() {
            return Err(invalid("stunUrl"));
        }
        next.stun_url = value;
    }
    if let Some(value) = text("hooksListen")? {
        if !value.is_empty() {
            if !is_hooks_listen(&value) {
                return Err(invalid(
                    "hooksListen: IP:port or localhost:port, no wildcard host, port ≥ 1024",
                ));
            }
            if !ctx.policy.webhook_tasks {
                return Err(AuthError::new(ErrorCode::Policy));
            }
        }
        next.hooks_listen = value;
    }
    if let Some(value) = url("hooksPublicUrl")? {
        next.hooks_public_url = value;
    }
    let changed = next != *ctx.state.settings();
    ctx.state.data.settings = next;
    let outcome = Outcome::result(settings_json(ctx.state, ctx.now_ms));
    Ok(if changed { outcome.changed() } else { outcome })
}

const SETTINGS_NEED_ALL: &str =
    "changing remote access settings needs a device that holds every scope";
const NTFY_URL_RULE: &str =
    "ntfyUrl: https, and not this machine's loopback, link-local or unspecified address";

/// `scheme://host[:port]` of a normalized service URL.
fn origin(url: &str) -> &str {
    let start = url.find("://").map_or(0, |i| i + 3);
    url[start..]
        .find('/')
        .map_or(url, |end| &url[..start + end])
}

/// S6 review F4: the gateway runs in the host's network namespace, so in release builds it
/// doesn't send the token or `settings.test` probes over plain http or to this machine's
/// loopback, link-local or unspecified addresses. https to a LAN host (a self-hosted ntfy) is
/// fine. A DNS name that resolves to such an address is not caught.
fn ntfy_url_allowed(url: &str) -> bool {
    if cfg!(feature = "dev") || url.is_empty() {
        return true;
    }
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    if authority.starts_with('[') {
        // `normalize_service_url` accepts no IPv6 literal but `[::1]`.
        return false;
    }
    let host = authority.split(':').next().unwrap_or("");
    if host == "localhost" || host.ends_with(".localhost") {
        return false;
    }
    match host.parse::<std::net::Ipv4Addr>() {
        Ok(ip) => !(ip.is_loopback() || ip.is_link_local() || ip.octets()[0] == 0),
        Err(_) => true,
    }
}

fn scope_fields(scopes: &[String]) -> (Value, Value) {
    (json!(scopes::legacy_response_scopes(scopes)), json!(scopes))
}

/// `AuthAccessSnapshot`: open pairing links, live devices (`current` = `caller`) and, apart from
/// both, guests.
pub fn access_snapshot(ctx: &Ctx<'_>, caller: Option<&str>) -> Value {
    let now = ctx.now_ms;
    let links: Vec<Value> = ctx
        .state
        .open_links(now)
        .filter(|link| link.subject != Subject::Guest)
        .map(|link| {
            let (legacy, permissions) = scope_fields(&link.scopes);
            let mut value = json!({
                "id": link.id,
                "scopes": legacy,
                "permissions": permissions,
                "subject": link.subject.as_str(),
                "createdAt": iso_time(link.created_at),
                "expiresAt": iso_time(link.expires_at),
            });
            if let Some(label) = &link.label {
                value["label"] = json!(label);
            }
            value
        })
        .collect();
    let sessions: Vec<Value> = ctx
        .state
        .live_devices(now)
        .filter(|device| !device.is_guest())
        .map(|device| client_session(device, caller, (ctx.connected)(&device.session_id)))
        .collect();
    let guests: Vec<Value> = ctx
        .state
        .guests(now)
        .iter()
        .map(|guest| {
            let browsers: Vec<Value> = guest
                .browsers
                .iter()
                .map(|browser| {
                    json!({
                        "joinedAt": iso_time(browser.created_at),
                        "connected": (ctx.connected)(&browser.session_id),
                    })
                })
                .collect();
            json!({
                "shareId": guest.share_id,
                "linkOpen": guest.link_open,
                "createdAt": iso_time(guest.created_at()),
                "expiresAt": iso_time(guest.expires_at),
                "browsers": browsers,
            })
        })
        .collect();
    json!({ "pairingLinks": links, "clientSessions": sessions, "guests": guests })
}

/// `AuthClientSession` for a gateway device.
pub fn client_session(device: &Device, caller: Option<&str>, connected: bool) -> Value {
    let (legacy, permissions) = scope_fields(&device.scopes);
    let mut client = json!({
        "deviceType": if device.subject == Subject::Desktop { "desktop" } else { "unknown" },
    });
    if let Some(label) = &device.label {
        client["label"] = json!(label);
    }
    json!({
        "sessionId": device.session_id,
        "subject": device.subject.as_str(),
        "scopes": legacy,
        "permissions": permissions,
        "method": "dpop-access-token",
        "client": client,
        "issuedAt": iso_time(device.created_at),
        "expiresAt": iso_time(device.expires_at),
        "lastConnectedAt": device.last_connected_at.map(iso_time),
        "connected": connected,
        "current": caller == Some(device.session_id.as_str()),
        "transport": "rtc",
    })
}

/// `Date.prototype.toISOString` (`Schema.DateTimeUtc`'s encoding) for epoch milliseconds.
pub fn iso_time(ms: u64) -> String {
    let days = (ms / 86_400_000) as i64;
    let rest = ms % 86_400_000;
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1_000 % 60,
        rest % 1_000
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::{ENV, NOW, client_keys, paired, state};

    const ALL: &[&str] = scopes::GRANT_SCOPES;

    fn ready(state: &mut State) {
        let settings = &mut state.data.settings;
        settings.remote_enabled = true;
        settings.ntfy_url = "https://ntfy.example.org/".into();
        settings.topic_prefix = "test".into();
        settings.web_app_url = "https://app.example.org/f10".into();
    }

    fn run(
        state: &mut State,
        policy: &Policy,
        caller: &str,
        op: &str,
        args: Value,
    ) -> Result<Outcome, AuthError> {
        let mut ctx = Ctx {
            state,
            policy,
            now_ms: NOW,
            connected: &|_| false,
            takes_guests: true,
        };
        dispatch(caller, op, Some(&args), &mut ctx)
    }

    fn code(result: Result<Outcome, AuthError>) -> ErrorCode {
        result.expect_err("expected an error").code
    }

    #[test]
    fn iso() {
        assert_eq!(iso_time(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_time(1_800_000_000_000), "2027-01-15T08:00:00.000Z");
        assert_eq!(iso_time(951_782_400_123), "2000-02-29T00:00:00.123Z");
    }

    /// P1: no `access:write` → `forbidden` for pairing.create, device.revoke, settings.update.
    #[test]
    fn p1_write_ops_need_access_write() {
        let mut state = state();
        ready(&mut state);
        let reader = paired(
            &mut state,
            Subject::Device,
            &["orchestration:read", "access:read"],
        );
        let other = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let (link, _) = state
            .create_link(Subject::Device, None, vec![], 600_000, "admin", NOW)
            .unwrap();
        let policy = Policy::none();
        let before = state.data.clone();
        for (op, args) in [
            ("pairing.create", json!({})),
            ("pairing.revoke", json!({ "pairingLinkId": link.id })),
            ("device.revoke", json!({ "sessionId": other.session_id })),
            ("device.revokeOthers", json!({})),
            ("settings.update", json!({ "stunUrl": "" })),
            ("settings.test", json!({})),
        ] {
            assert_eq!(
                code(run(&mut state, &policy, &reader.session_id, op, args)),
                ErrorCode::Forbidden,
                "{op}"
            );
        }
        assert_eq!(state.data, before, "nothing created or changed");
        // Reads still work, and a caller may forget its own device.
        assert!(
            run(
                &mut state,
                &policy,
                &reader.session_id,
                "settings.get",
                json!({})
            )
            .is_ok()
        );
        let own = run(
            &mut state,
            &policy,
            &reader.session_id,
            "device.revoke",
            json!({ "sessionId": reader.session_id }),
        );
        assert_eq!(own.unwrap().revoked, vec![reader.session_id.clone()]);
        // A revoked caller gets `forbidden` for everything, reads included.
        assert_eq!(
            code(run(
                &mut state,
                &policy,
                &reader.session_id,
                "settings.get",
                json!({})
            )),
            ErrorCode::Forbidden
        );
    }

    #[test]
    fn guests() {
        let mut state = state();
        let owner = paired(&mut state, Subject::Device, ALL);
        let owner = owner.session_id.as_str();
        let policy = Policy::none();
        let create = |state: &mut State, caller: &str| {
            run(state, &policy, caller, "guest.create", json!({}))
        };
        assert_eq!(code(create(&mut state, owner)), ErrorCode::Unavailable);
        ready(&mut state);

        // Making one needs both scopes, ending one `access:write`.
        let operator = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let writer = paired(&mut state, Subject::Device, &["access:write"]);
        for caller in [&operator, &writer] {
            let refused = create(&mut state, &caller.session_id);
            assert_eq!(code(refused), ErrorCode::Forbidden);
        }
        for op in ["guest.revokeLink", "guest.revoke"] {
            let args = json!({ "shareId": "x" });
            let refused = run(&mut state, &policy, &operator.session_id, op, args.clone());
            assert_eq!(code(refused), ErrorCode::Forbidden, "{op}");
            let unknown = run(&mut state, &policy, &writer.session_id, op, args).unwrap();
            assert_eq!(unknown.reply, Reply::Result(json!({ "revoked": false })));
            assert!(!unknown.changed);
        }
        // Nor for a server that wouldn't serve it, or under a policy without remote clients.
        let before = state.data.clone();
        let mut ctx = Ctx {
            state: &mut state,
            policy: &policy,
            now_ms: NOW,
            connected: &|_| false,
            takes_guests: false,
        };
        let refused = dispatch(owner, "guest.create", None, &mut ctx);
        assert_eq!(code(refused), ErrorCode::Unavailable);
        let desktop_only = Policy::parse(
            r#"{"schemaVersion":1,"organization":"E","limits":{"clients":["desktop"]}}"#,
        );
        let refused = run(&mut state, &desktop_only, owner, "guest.create", json!({}));
        assert_eq!(code(refused), ErrorCode::Policy);
        assert_eq!(state.data, before);

        let created = create(&mut state, owner).unwrap();
        assert!(created.changed);
        let link = state.data.pairing_links[0].clone();
        assert_eq!(created.created_link.as_ref(), Some(&link.id));
        let Reply::Result(result) = &created.reply else {
            panic!()
        };
        let share_id = link.guest.as_deref().unwrap();
        assert_eq!(result["shareId"], json!(share_id));
        assert_eq!(result["expiresAt"], json!("2027-01-16T08:00:00.000Z"));
        let url = result["url"].as_str().unwrap();
        assert!(
            url.starts_with("https://app.example.org/f10/guest#token="),
            "{url}"
        );
        assert!(url.ends_with(&format!("&g={share_id}")), "{url}");

        let browser = state
            .pair_device(&link.id, &client_keys(), None, NOW)
            .unwrap();
        let mut ctx = Ctx {
            state: &mut state,
            policy: &policy,
            now_ms: NOW,
            connected: &|session| session == browser.session_id,
            takes_guests: true,
        };
        // A guest may do nothing here, not even end its own session.
        for op in ["guest.create", "device.revoke"] {
            let args = json!({ "sessionId": browser.session_id });
            let refused = dispatch(&browser.session_id, op, Some(&args), &mut ctx);
            assert_eq!(code(refused), ErrorCode::Forbidden, "{op}");
        }
        let snapshot = access_snapshot(&ctx, Some(owner));
        assert_eq!(snapshot["pairingLinks"], json!([]));
        assert_eq!(snapshot["clientSessions"].as_array().unwrap().len(), 3);
        assert_eq!(
            snapshot["guests"],
            json!([{
                "shareId": share_id,
                "linkOpen": true,
                "createdAt": iso_time(NOW),
                "expiresAt": "2027-01-16T08:00:00.000Z",
                "browsers": [{ "joinedAt": iso_time(NOW), "connected": true }],
            }])
        );

        let args = json!({ "shareId": share_id });
        let closed = run(&mut state, &policy, owner, "guest.revokeLink", args.clone()).unwrap();
        assert!(closed.changed && closed.revoked.is_empty());
        assert!(state.live_device(&browser.session_id, NOW).is_some());
        let ended = run(&mut state, &policy, owner, "guest.revoke", args).unwrap();
        assert!(ended.changed);
        assert_eq!(ended.revoked, std::slice::from_ref(&browser.session_id));

        // Neither kind of link uses up the other's room.
        for _ in 0..MAX_OPEN_GUEST_LINKS {
            create(&mut state, owner).unwrap();
        }
        assert_eq!(code(create(&mut state, owner)), ErrorCode::Busy);
        assert!(run(&mut state, &policy, owner, "pairing.create", json!({})).is_ok());
    }

    /// Reads need `access:read`; with it alone, a narrow device can read settings.
    #[test]
    fn reads_need_access_read() {
        let mut state = state();
        ready(&mut state);
        let narrow = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let reader = paired(&mut state, Subject::Device, &["access:read"]);
        let policy = Policy::none();
        for op in ["access.subscribe", "settings.get", "status.subscribe"] {
            assert_eq!(
                code(run(&mut state, &policy, &narrow.session_id, op, json!({}))),
                ErrorCode::Forbidden,
                "{op}"
            );
            assert!(
                run(&mut state, &policy, &reader.session_id, op, json!({})).is_ok(),
                "{op}"
            );
        }
    }

    /// Round 8 (S6 review F3): changing settings needs every grant scope; `access:write` alone
    /// would let a narrow device send future all-scope links to its own page.
    #[test]
    fn settings_update_needs_every_scope() {
        let mut state = state();
        ready(&mut state);
        let policy = Policy::none();
        let all_but_one: Vec<&str> = ALL
            .iter()
            .copied()
            .filter(|scope| *scope != "terminal:operate")
            .collect();
        let writer = paired(&mut state, Subject::Device, &all_but_one);
        let owner = paired(&mut state, Subject::Device, ALL);
        let evil = json!({ "webAppUrl": "https://evil.example" });
        let before = state.data.settings.clone();
        let error = run(
            &mut state,
            &policy,
            &writer.session_id,
            "settings.update",
            evil.clone(),
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::Forbidden);
        assert_eq!(error.detail.as_deref(), Some(SETTINGS_NEED_ALL));
        assert_eq!(state.data.settings, before);
        assert!(
            run(
                &mut state,
                &policy,
                &writer.session_id,
                "settings.get",
                json!({})
            )
            .is_ok()
        );
        assert!(
            run(
                &mut state,
                &policy,
                &owner.session_id,
                "settings.update",
                evil
            )
            .is_ok()
        );
        assert_eq!(state.data.settings.web_app_url, "https://evil.example/");
    }

    /// S6 review F2: a new ntfy origin drops the stored token, unless the patch sets one.
    #[test]
    fn new_ntfy_origin_clears_the_token() {
        let mut state = state();
        ready(&mut state);
        let owner = paired(&mut state, Subject::Device, ALL);
        let policy = Policy::none();
        let update = |state: &mut State, args: Value| {
            run(state, &policy, &owner.session_id, "settings.update", args).unwrap();
            state.data.settings.ntfy_token.clone()
        };
        assert_eq!(
            update(&mut state, json!({ "ntfyToken": "tk_old" })),
            "tk_old"
        );
        assert_eq!(
            update(
                &mut state,
                json!({ "ntfyUrl": "https://ntfy.example.org/sub" })
            ),
            "tk_old",
            "same origin"
        );
        assert_eq!(
            update(
                &mut state,
                json!({ "ntfyUrl": "https://ntfy.example.org:8443/" })
            ),
            "",
            "another port"
        );
        update(&mut state, json!({ "ntfyToken": "tk_old" }));
        assert_eq!(
            update(&mut state, json!({ "ntfyUrl": "https://attacker.example" })),
            ""
        );
        assert_eq!(
            update(
                &mut state,
                json!({ "ntfyUrl": "https://ntfy.example.org", "ntfyToken": "tk_new" })
            ),
            "tk_new"
        );
        assert_eq!(
            origin("https://a.example:8443/x/y"),
            "https://a.example:8443"
        );
        assert_eq!(origin("https://a.example"), "https://a.example");
    }

    /// S6 review F4: release builds keep the token and probes off plain http and this machine's
    /// own addresses; https to a LAN host is fine.
    #[test]
    fn ntfy_url_targets() {
        let mut state = state();
        ready(&mut state);
        let owner = paired(&mut state, Subject::Device, ALL);
        let policy = Policy::none();
        for url in [
            "https://192.168.1.10",
            "https://10.0.0.2:8443/ntfy",
            "https://ntfy.example.org",
        ] {
            assert!(ntfy_url_allowed(url), "{url}");
        }
        let local = [
            "http://localhost:8080/",
            "http://127.0.0.1/",
            "https://127.0.0.2/",
            "https://localhost/",
            "https://a.localhost/",
            "https://[::1]/",
            "https://169.254.169.254/",
            "https://0.0.0.0/",
        ];
        for url in local {
            assert_eq!(ntfy_url_allowed(url), cfg!(feature = "dev"), "{url}");
        }
        let result = run(
            &mut state,
            &policy,
            &owner.session_id,
            "settings.update",
            json!({ "ntfyUrl": "http://127.0.0.1:9" }),
        );
        let test = |state: &mut State| {
            run(
                state,
                &policy,
                &owner.session_id,
                "settings.test",
                json!({}),
            )
        };
        if cfg!(feature = "dev") {
            assert!(result.is_ok());
            assert!(test(&mut state).is_ok());
        } else {
            assert_eq!(code(result), ErrorCode::Invalid);
            // A stored loopback URL (from a dev build's state) is not probed either.
            state.data.settings.ntfy_url = "http://127.0.0.1:9/".into();
            assert_eq!(code(test(&mut state)), ErrorCode::Invalid);
        }
    }

    /// P2/P12: a link may not carry a scope the caller lacks.
    #[test]
    fn p2_scope_not_held() {
        let mut state = state();
        ready(&mut state);
        let admin = paired(
            &mut state,
            Subject::Device,
            &["orchestration:read", "access:write"],
        );
        let policy = Policy::none();
        let result = run(
            &mut state,
            &policy,
            &admin.session_id,
            "pairing.create",
            json!({ "scopes": ["terminal:operate"] }),
        );
        assert_eq!(code(result), ErrorCode::ScopeNotHeld);
        let result = run(
            &mut state,
            &policy,
            &admin.session_id,
            "pairing.create",
            json!({ "scopes": ["review:write"] }),
        );
        assert_eq!(code(result), ErrorCode::Invalid);
        let ok = run(
            &mut state,
            &policy,
            &admin.session_id,
            "pairing.create",
            json!({ "scopes": ["orchestration:read"] }),
        )
        .unwrap();
        assert!(ok.changed);
        // P12: the device that link pairs can't mint anything broader either.
        let link = state.data.pairing_links.last().unwrap().clone();
        let child = state
            .pair_device(&link.id, &client_keys(), None, NOW)
            .unwrap();
        assert_eq!(child.scopes, vec!["orchestration:read".to_owned()]);
        let result = run(
            &mut state,
            &policy,
            &child.session_id,
            "pairing.create",
            json!({}),
        );
        assert_eq!(code(result), ErrorCode::Forbidden);
    }

    /// P3: empty scopes are invalid.
    #[test]
    fn p3_empty_scopes() {
        let mut state = state();
        ready(&mut state);
        let admin = paired(&mut state, Subject::Device, ALL);
        let result = run(
            &mut state,
            &Policy::none(),
            &admin.session_id,
            "pairing.create",
            json!({ "scopes": [] }),
        );
        assert_eq!(code(result), ErrorCode::Invalid);
        assert!(state.data.pairing_links.is_empty());
    }

    /// P8: at most 16 open links.
    #[test]
    fn p8_link_flood_is_capped() {
        let mut state = state();
        ready(&mut state);
        let admin = paired(&mut state, Subject::Device, ALL);
        let policy = Policy::none();
        let mut busy = 0;
        for _ in 0..1_000 {
            match run(
                &mut state,
                &policy,
                &admin.session_id,
                "pairing.create",
                json!({ "ttlMinutes": 30 }),
            ) {
                Ok(_) => {}
                Err(error) if error.code == ErrorCode::Busy => busy += 1,
                Err(error) => panic!("{error:?}"),
            }
        }
        assert_eq!(state.open_links(NOW).count(), MAX_OPEN_PAIRING_LINKS);
        assert_eq!(busy, 1_000 - MAX_OPEN_PAIRING_LINKS);
        assert_eq!(state.mailbox_topics(NOW).len(), MAX_OPEN_PAIRING_LINKS + 1);
    }

    /// P9: URL rules, the prefix lock, and `settings:write` alone is not enough.
    #[test]
    fn p9_settings_update_checks() {
        let mut state = state();
        ready(&mut state);
        let admin = paired(&mut state, Subject::Device, ALL);
        let settings_only = paired(
            &mut state,
            Subject::Device,
            &["settings:write", "access:read"],
        );
        let policy = Policy::none();
        let update = |state: &mut State, caller: &str, args: Value| {
            run(state, &policy, caller, "settings.update", args)
        };
        assert_eq!(
            code(update(
                &mut state,
                &admin.session_id,
                json!({ "webAppUrl": "http://evil.example" })
            )),
            ErrorCode::Invalid
        );
        assert_eq!(
            code(update(
                &mut state,
                &admin.session_id,
                json!({ "ntfyUrl": "https://u:p@ntfy.example.org" })
            )),
            ErrorCode::Invalid
        );
        assert_eq!(
            code(update(
                &mut state,
                &admin.session_id,
                json!({ "topicPrefix": "other" })
            )),
            ErrorCode::PrefixLocked
        );
        assert_eq!(
            code(update(
                &mut state,
                &settings_only.session_id,
                json!({ "stunUrl": "" })
            )),
            ErrorCode::Forbidden
        );
        assert_eq!(
            code(update(
                &mut state,
                &admin.session_id,
                json!({ "stunUrl": "stun:127.0.0.1" })
            )),
            ErrorCode::Invalid
        );
        assert_eq!(
            code(update(
                &mut state,
                &admin.session_id,
                json!({ "hooksListen": "0.0.0.0:8787" })
            )),
            ErrorCode::Invalid
        );
        assert_eq!(
            code(update(
                &mut state,
                &admin.session_id,
                json!({ "hooksListen": "127.0.0.1:80" })
            )),
            ErrorCode::Invalid
        );
        assert_eq!(
            code(update(
                &mut state,
                &admin.session_id,
                json!({ "ntfyToken": "tk_a b" })
            )),
            ErrorCode::Invalid
        );
        // A refused patch changes nothing, even its valid keys.
        let before = state.data.settings.clone();
        assert_eq!(
            code(update(
                &mut state,
                &admin.session_id,
                json!({ "stunUrl": "", "webAppUrl": "http://evil.example" })
            )),
            ErrorCode::Invalid
        );
        assert_eq!(state.data.settings, before);
        // Same prefix is not a change; a valid patch is saved and the token never echoed.
        let saved = update(&mut state, &admin.session_id, json!({ "topicPrefix": "test", "ntfyToken": "tk_secret", "hooksListen": "127.0.0.1:8787" })).unwrap();
        let Reply::Result(result) = saved.reply else {
            panic!()
        };
        assert_eq!(result["ntfyTokenSet"], json!(true));
        assert!(!result.to_string().contains("tk_secret"));
        assert_eq!(result["topicPrefixLocked"], json!(true));
        // Webhooks under `webhookTasks: false`.
        let no_hooks = Policy::parse(
            r#"{"schemaVersion":1,"organization":"E","limits":{"webhookTasks":false}}"#,
        );
        let result = run(
            &mut state,
            &no_hooks,
            &admin.session_id,
            "settings.update",
            json!({ "hooksListen": "127.0.0.1:8788" }),
        );
        assert_eq!(code(result), ErrorCode::Policy);
        // With no live non-desktop device, the prefix can change.
        state.revoke_others(None, NOW);
        let desktop = paired(&mut state, Subject::Desktop, ALL);
        assert!(
            run(
                &mut state,
                &policy,
                &desktop.session_id,
                "settings.update",
                json!({ "topicPrefix": "other" })
            )
            .is_ok()
        );
    }

    /// P13: rename refuses hidden characters and long labels, and other devices without
    /// `access:write`.
    #[test]
    fn p13_rename() {
        let mut state = state();
        let me = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let other = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let policy = Policy::none();
        let rename = |state: &mut State, target: &str, label: &str| {
            run(
                state,
                &policy,
                &me.session_id,
                "device.rename",
                json!({ "sessionId": target, "label": label }),
            )
        };
        for label in [
            "a\u{7}b",
            "a\u{202E}b",
            "👩\u{200D}💻",
            &"x".repeat(10_000),
            "   ",
        ] {
            assert_eq!(
                code(rename(&mut state, &me.session_id, label)),
                ErrorCode::Invalid
            );
        }
        assert_eq!(
            code(rename(&mut state, &other.session_id, "Mine")),
            ErrorCode::Forbidden
        );
        assert!(rename(&mut state, &me.session_id, " Žluťoučký kůň ").is_ok());
        assert_eq!(
            state.device(&me.session_id).unwrap().label.as_deref(),
            Some("Žluťoučký kůň")
        );
        assert_eq!(
            state.device(&other.session_id).unwrap().label.as_deref(),
            Some("Phone")
        );
    }

    /// P14 (the pure part): the policy refuses links but not the desktop bootstrap.
    #[test]
    fn policy_and_bootstrap() {
        let mut state = state();
        ready(&mut state);
        let no_remote = Policy::parse(
            r#"{"schemaVersion":1,"organization":"E","limits":{"clients":["desktop"]}}"#,
        );
        let bootstrap = bootstrap_link(&mut state, None, NOW).unwrap();
        assert_eq!(bootstrap.link.subject, Subject::Desktop);
        assert_eq!(bootstrap.link.scopes, scopes::all_grant_scopes());
        assert_eq!(bootstrap.fragment.env, ENV);
        // A second request replaces the unspent first link.
        let second = bootstrap_link(&mut state, None, NOW).unwrap();
        assert!(state.link(&bootstrap.link.id).is_none());
        let desktop = state
            .pair_device(&second.link.id, &client_keys(), None, NOW)
            .unwrap();
        assert!(
            bootstrap_link(&mut state, None, NOW).is_ok(),
            "every live device is a desktop device"
        );
        let result = run(
            &mut state,
            &no_remote,
            &desktop.session_id,
            "pairing.create",
            json!({}),
        );
        assert_eq!(code(result), ErrorCode::Policy);
        let unparsable = Policy::parse("{");
        let result = run(
            &mut state,
            &unparsable,
            &desktop.session_id,
            "pairing.create",
            json!({}),
        );
        assert_eq!(code(result), ErrorCode::Policy);
        let link = run(
            &mut state,
            &Policy::none(),
            &desktop.session_id,
            "pairing.create",
            json!({ "label": "Phone" }),
        )
        .unwrap();
        let Reply::Result(result) = link.reply else {
            panic!()
        };
        assert!(
            result["url"]
                .as_str()
                .unwrap()
                .starts_with("https://app.example.org/f10/pair#token=")
        );
        let link = state
            .data
            .pairing_links
            .iter()
            .find(|link| link.created_by == desktop.session_id)
            .unwrap()
            .clone();
        state
            .pair_device(&link.id, &client_keys(), None, NOW)
            .unwrap();
        assert_eq!(
            code(bootstrap_link(&mut state, None, NOW).map(|_| Outcome::result(Value::Null))),
            ErrorCode::Forbidden
        );
    }

    #[test]
    fn create_needs_remote_setup_and_bounds_ttl() {
        let mut state = state();
        let admin = paired(&mut state, Subject::Device, ALL);
        let policy = Policy::none();
        assert_eq!(
            code(run(
                &mut state,
                &policy,
                &admin.session_id,
                "pairing.create",
                json!({})
            )),
            ErrorCode::Unavailable
        );
        ready(&mut state);
        for ttl in [json!(0), json!(10_081), json!(1.5), json!("5")] {
            let result = run(
                &mut state,
                &policy,
                &admin.session_id,
                "pairing.create",
                json!({ "ttlMinutes": ttl }),
            );
            assert_eq!(code(result), ErrorCode::Invalid);
        }
        let ok = run(
            &mut state,
            &policy,
            &admin.session_id,
            "pairing.create",
            json!({ "ttlMinutes": 10_080, "label": "Tablet" }),
        );
        let Reply::Result(result) = ok.unwrap().reply else {
            panic!()
        };
        assert_eq!(
            result["expiresAt"],
            json!(iso_time(NOW + 10_080 * MINUTE_MS))
        );
        assert_eq!(
            code(run(
                &mut state,
                &policy,
                &admin.session_id,
                "nope",
                json!({})
            )),
            ErrorCode::UnknownOp
        );
    }

    #[test]
    fn snapshot_and_revoke_others() {
        let mut state = state();
        ready(&mut state);
        let admin = paired(&mut state, Subject::Device, ALL);
        let other = paired(&mut state, Subject::Device, &["orchestration:read"]);
        let policy = Policy::none();
        let outcome = run(
            &mut state,
            &policy,
            &admin.session_id,
            "access.subscribe",
            json!({}),
        )
        .unwrap();
        let Reply::SubscribeAccess(snapshot) = outcome.reply else {
            panic!()
        };
        let sessions = snapshot["clientSessions"].as_array().unwrap();
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0]["current"], json!(true));
        assert_eq!(
            sessions[0]["scopes"],
            json!([
                "orchestration:read",
                "orchestration:operate",
                "terminal:operate",
                "access:read",
                "access:write"
            ])
        );
        assert_eq!(sessions[1]["transport"], json!("rtc"));
        let outcome = run(
            &mut state,
            &policy,
            &admin.session_id,
            "device.revokeOthers",
            json!({}),
        )
        .unwrap();
        assert_eq!(outcome.revoked, vec![other.session_id.clone()]);
        assert!(outcome.revoke_others && outcome.changed);
        assert_eq!(outcome.reply, Reply::Result(json!({ "revokedCount": 1 })));
        assert_eq!(
            code(run(
                &mut state,
                &policy,
                &other.session_id,
                "access.subscribe",
                json!({})
            )),
            ErrorCode::Forbidden
        );
    }
}
