# Design: agent authorization in MIE Auth (CIBA + A2H, one consent core)

Status: **proposal**, written to become a design-doc PR to [mieweb/mieweb_auth_app](https://github.com/mieweb/mieweb_auth_app) (a copy sits on the local branch `design/agent-authorization` in `/workspace/src/MIE-Auth`; not pushed). Governed by [AUTHORIZATION.md](https://github.com/ (PoC repo, local only) AUTHORIZATION.md) (decisions D1-D6). Baseline: MIE Auth @ `cc41f88` ([review](mie-auth-review.md)).

## 1. Shape
```mermaid
flowchart LR
  subgraph Agents
    L[Pi lead] --- O[Pi observer] --- P[Pi operator]
    X[A2A / non-Pi caller]
  end
  subgraph MIEAuth[MIE Auth]
    CIBA[/"POST /bc-authorize (CIBA)"/]
    A2HGW[/"A2H gateway: /v1/intent, MCP human_*"/]
    CORE[(Consent core:
authorization request object,
schema-validated authorization_details,
per-type renderers)]
    TOK[/"POST /token
ciba grant + token-exchange
(DPoP-bound JWT)"/]
    JWKS[/"/.well-known/openid-configuration, /jwks"/]
    CIBA --> CORE
    A2HGW --> CORE
    CORE -->|push FCM| PHONE[MIE Auth app
passkey / device key]
    PHONE -->|signed evidence| CORE
    CORE --> TOK
  end
  Agents -->|1 request consent| CIBA
  Agents -->|1' human_authorize| A2HGW
  Agents -->|2 token| TOK
  Agents -->|3 MCP + Bearer JWT + DPoP| SHIM[neb-authz-shim
127.0.0.1:2070]
  SHIM -->|static Neb token, loopback| NEB[Neb :2069]
  SHIM -. JWKS .-> JWKS
```

**Two front doors, one consent core, one token issuer.** Everything that can result in a credential converges on a single *authorization request object* (ARO) inside MIE Auth.

## 2. The ARO and the consent-rendering rule (D1)
```json
{
  "id": "aro_…",                         // == CIBA auth_req_id == A2H interaction_id
  "client_id": "pi-team",                 // authenticated client (private_key_jwt)
  "actor": "agent:pi-team/operator",      // from client assertion / DPoP key, never from payload text
  "subject": "doug",                      // resolved login_hint
  "authorization_details": [ {            // RFC 9396 shape, type MUST be allowlisted
    "type": "neb.desktop.v1",
    "locations": ["neb://mac-mini"],
    "actions": ["input"],
    "tools": ["click","type_text"],
    "target": { "app": "Safari", "window_title_prefix": "Test page" },
    "max_calls": 20, "max_duration_sec": 300
  } ],
  "binding_message": "K7-42",             // untrusted, ≤ 64 chars, charset [A-Za-z0-9+-_.,:#]
  "requested_expiry": 300,
  "details_hash": "sha256(JCS(authorization_details))"
}
```
Rules (normative for the implementation):
1. **Allowlisted types only.** `authorization_details[].type` MUST be in the server's registry; each type has a JSON Schema (`docs/mie-auth/schemas/` in this PoC: [neb.desktop.v1](neb.desktop.v1.schema.json)). Unknown type or schema failure → `invalid_authorization_details` ([RFC 9396 `5](https://www.rfc-editor.org/rfc/rfc9396.html#section-5)). RAR itself says the AS MUST sanitize to prevent injection ([`12](https://www.rfc-editor.org/rfc/rfc9396.html#section-12)) and allows machine-readable type schemas ([`11.3](https://www.rfc-editor.org/rfc/rfc9396.html#section-11.3)).
2. **Per-type renderer.** The phone UI is produced by a compiled renderer for that type from typed fields only (enums → fixed localized strings; strings shown in a monospace "value" slot with length caps, never as headings or instructions). There is no generic "show the description" path.
3. **binding_message is not content.** It is displayed only in a fixed "Code: K7-42" slot on both devices, restricted charset, ≤ 64 chars (CIBA defines it only as an interlock cue: [CIBA `7.1](https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.7.1); the 64-char cap is Auth0's limit, adopted here). MIE Auth SHOULD generate it itself and return it, so the agent can't choose wording.
4. **Free text is ignored.** A2H `render.body`, MIE Auth's legacy `title`/`body`, Duo `pushinfo` are **not** used for agent AROs. If present they're dropped (A2H) or rejected (`/bc-authorize`).
5. **Evidence binds the hash of what was shown:** `challenge = b64url(SHA-256(details_hash ‖ aro.id ‖ binding_message ‖ nonce))`. Strictly stronger than A2H's minimum (challenge derived from `interaction_id`: [A2H `1.11.4](https://github.com/twilio-labs/Agent2Human/blob/961143a19d1bab22648386089075f3be01f388b6/a2h_framework.md#L691-L719)) and than today's MIE Auth device signature over `notificationId:action` ([identityEnforcement.js L45-50](https://github.com/mieweb/mieweb_auth_app/blob/cc41f88d2df321fd1dc1e2af7de6c78b76f06cbe/server/identityEnforcement.js#L45-L50)).

**Why (the attack):** a prompt-injected agent can send `binding_message="Approve screenshot of test page"` (honest-looking) beside `authorization_details` asking for `neb:shell` or input to Terminal. If the UI shows the agent's prose, Doug approves the prose. If it shows only the rendered details ("Run shell commands on mac-mini"), the lie is visible. The model controls the text; it doesn't control the renderer.

## 3. Pathway A: CIBA backchannel ([CIBA Core 1.0](https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html))
- `POST /bc-authorize`: client auth (private_key_jwt or mTLS), `scope=openid neb`, **exactly one** of `login_hint`/`id_token_hint`/`login_hint_token` ([`7.1](https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.7.1)), `authorization_details` (RAR `3 lists CIBA backchannel requests as a carrier: [RFC 9396 `3](https://www.rfc-editor.org/rfc/rfc9396.html#section-3)), `requested_expiry`, optional `user_code` ([`7.1.2](https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.7.1.2)) to stop unsolicited pushes, `binding_message` (ignored if server-generated mode is on).
- Response: `auth_req_id` (≥ 128 bits entropy, [`7.3](https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.7.3)), `expires_in`, `interval`.
- Modes ([`5](https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.5)): **poll** first (agents behind NAT/loopback); **ping** for A2A fronts with a reachable HTTPS callback; **push** not implemented (token delivery to a callback widens exposure: [`14](https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.14)).
- `POST /token` with `grant_type=urn:openid:params:grant-type:ciba` ([`10.1](https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.10.1)) → DPoP-bound JWT access token (RFC 9068 profile) whose `authorization_details` echo the approved ones ([RFC 9396 `7](https://www.rfc-editor.org/rfc/rfc9396.html#section-7)).
- Reuse: FCM delivery, device registry, P-256 device keys, Mongo TTL pending records. Replace the 25 s synchronous hold with ARO state + polling.

## 4. Pathway B: A2H gateway ([A2H v1.0 framework](https://github.com/twilio-labs/Agent2Human/blob/961143a19d1bab22648386089075f3be01f388b6/a2h_framework.md))
- Endpoints as in A2H `1.7 ([L353-361](https://github.com/twilio-labs/Agent2Human/blob/961143a19d1bab22648386089075f3be01f388b6/a2h_framework.md#L353-L361)): `GET /.well-known/a2h`, `POST /v1/intent`, `GET /v1/status/{id}`, `POST /v1/cancel/{id}`, `GET /v1/nonce`.
- MCP server with `human_inform`, `human_collect`, `human_authorize` ([A2H `3.1](https://github.com/twilio-labs/Agent2Human/blob/961143a19d1bab22648386089075f3be01f388b6/a2h_framework.md#L1216-L1224)). (A2H defines **no** `human_escalate`/`human_result` tool.)
- Auth: A2H allows `X-A2H-API-Key` or OAuth 2.0 ([`1.8.3-1.8.4](https://github.com/twilio-labs/Agent2Human/blob/961143a19d1bab22648386089075f3be01f388b6/a2h_framework.md#L408-L438)); MIE Auth requires **OAuth (DPoP-bound client token)** and treats payload `agent_id` as a label ([`1.8.8](https://github.com/twilio-labs/Agent2Human/blob/961143a19d1bab22648386089075f3be01f388b6/a2h_framework.md#L473-L488)).
- **INFORM / RESULT / ESCALATE**: rendered as plain notifications (no credential effect, so free text is tolerable; still length-capped and visually marked "message from agent").
- **COLLECT**: structured form only (schema per field). Returned values are data, not authority.
- **AUTHORIZE**: requires an A2H *profile* (`1.5, [L297-303](https://github.com/twilio-labs/Agent2Human/blob/961143a19d1bab22648386089075f3be01f388b6/a2h_framework.md#L297-L303); concrete profiles are deferred by A2H) — we define `mieauth.rar.v1` = `{ authorization_details: [...] }`. Without it, AUTHORIZE is rejected (because A2H's base AUTHORIZE carries only free-text `render.body`: [L155-176](https://github.com/twilio-labs/Agent2Human/blob/961143a19d1bab22648386089075f3be01f388b6/a2h_framework.md#L155-L176)). Evidence returned per `1.11` (gateway JWS over the RESPONSE + `passkey.webauthn.v1` or `push.v1` evidence: [L630-756](https://github.com/twilio-labs/Agent2Human/blob/961143a19d1bab22648386089075f3be01f388b6/a2h_framework.md#L630-L756)).

## 5. Composition (recommended): CIBA is the issuance backend under A2H's consent UI
`human_authorize` with `mieauth.rar.v1` **creates the same ARO a CIBA request would** (same validation, renderer, evidence), and its RESPONSE carries `auth_req_id`. The agent (or its MCP client) then redeems it at `/token` with the CIBA grant, proving the DPoP key. So:
- **One consent UI, one evidence format, one place tokens come from.** A2H gives agents a friendly, channel-agnostic verb; CIBA gives the OAuth-native redemption, audience, scope, expiry.
- A2H explicitly defers the authority model to its v2.0 ([roadmap L1347](https://github.com/twilio-labs/Agent2Human/blob/961143a19d1bab22648386089075f3be01f388b6/a2h_framework.md#L1347)); CIBA leaves the consent method to the OP ([`8](https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.8)). They fill each other's hole.
- KLRC `10.7: user confirmation inside an agent framework "MUST be bound to a verifiable authorization grant issued by the authorization server" ([draft-klrc-aiagent-auth-03 `10.7](https://datatracker.ietf.org/doc/html/draft-klrc-aiagent-auth-03#section-10.7)). The composition does exactly that.
- Rejected alternative: "A2H AUTHORIZE returns the token in the RESPONSE." It would put bearer material into an A2H message that may traverse webhooks and agent chains, against A2A `7.6.3's in-band warning ([L1930-1939](https://github.com/a2aproject/A2A/blob/36bf3f4f95186af959b7af350ae262d1b58ceb0c/docs/specification.md#L1930-L1939)).

```mermaid
sequenceDiagram
  autonumber
  participant Op as Pi operator (DPoP key K_op)
  participant GW as MIE Auth A2H gateway (MCP)
  participant Core as MIE Auth consent core
  participant Ph as Doug's phone (MIE Auth app, passkey)
  participant Tok as MIE Auth /token
  participant Sh as neb-authz-shim
  participant Neb as Neb :2069
  Op->>GW: human_authorize{profile mieauth.rar.v1, authorization_details[neb.desktop.v1 input click,type_text], ttl 300}
  GW->>Core: create ARO (validate type+schema, resolve sub=doug, actor=operator from client auth)
  Core-->>GW: aro_id, binding code K7-42
  GW-->>Op: WAITING_INPUT (interaction_id=aro_id, code K7-42)
  Core->>Ph: FCM push (no content in payload)
  Ph->>Core: fetch ARO, render via neb.desktop.v1 renderer + code K7-42
  Ph->>Ph: WebAuthn assertion, challenge = H(details_hash‖aro_id‖code‖nonce)
  Ph->>Core: approve + evidence
  Core-->>GW: RESPONSE{decision approve, evidence, auth_req_id=aro_id} (JWS)
  GW-->>Op: RESPONSE
  Op->>Tok: grant=urn:openid:params:grant-type:ciba, auth_req_id, DPoP(K_op)
  Tok-->>Op: JWT aud=neb://mac-mini, scope neb:input, act.sub=operator, cnf.jkt=thumb(K_op), exp=+300s
  Op->>Sh: tools/call click + Bearer JWT + DPoP proof
  Sh->>Sh: verify sig/iss/aud/exp/cnf, tool∈scope, details limits, not revoked
  Sh->>Neb: tools/call click (static Neb token, loopback)
  Neb-->>Sh: result
  Sh-->>Op: result
```

```mermaid
sequenceDiagram
  autonumber
  participant C as A2A caller (remote Pi lead)
  participant F as A2A front on Mac (pi-a2a)
  participant MA as MIE Auth (CIBA)
  participant Ph as Doug's phone
  C->>F: message/send "click Submit in test page"
  F->>MA: /bc-authorize (login_hint=doug, authorization_details, client=front)
  MA-->>F: auth_req_id
  F-->>C: Task state TASK_STATE_AUTH_REQUIRED + status message (structured details, code)
  MA->>Ph: push → rendered details → passkey approve
  F->>MA: /token (ciba grant, poll)
  MA-->>F: DPoP-bound JWT for the front only
  F->>F: continue task (credential never sent to C)
  F-->>C: TASK_STATE_COMPLETED / artifacts
```
The second diagram is A2A in-task auth with **out-of-band** delivery: the agent that needs the credential (the front) obtains it directly from the issuer; nothing crosses the A2A chain ([A2A `7.6.1](https://github.com/a2aproject/A2A/blob/36bf3f4f95186af959b7af350ae262d1b58ceb0c/docs/specification.md#L1898-L1910)). If the caller is itself an agent serving Doug, it propagates `AUTH_REQUIRED` upward ([`7.6.2](https://github.com/a2aproject/A2A/blob/36bf3f4f95186af959b7af350ae262d1b58ceb0c/docs/specification.md#L1912-L1928)). Per [`7.6.4](https://github.com/a2aproject/A2A/blob/36bf3f4f95186af959b7af350ae262d1b58ceb0c/docs/specification.md#L1941-L1949) the state transition grants nothing; scope/validity/revocation are defined here, by MIE Auth tokens.

## 6. Delegation chain (RFC 8693) and binding
Lead → observer → operator, all acting for Doug:
1. Lead holds `T0`: `sub=doug, client_id=pi-team, act={sub: agent:pi-team/lead}, scope="neb:session neb:screenshot neb:input"`, DPoP-bound to `K_lead`.
2. Lead calls `/token` `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, `subject_token=T0`, `actor_token=<operator's client assertion>`, `audience=neb://mac-mini`, `scope=neb:input` ([RFC 8693 `2.1](https://www.rfc-editor.org/rfc/rfc8693.html#section-2.1)).
3. MIE Auth checks: requested ⊆ T0 scopes and ⊆ the operator's role ceiling (`pattern-a/mie-auth/scope-map.json`); exp ≤ T0.exp; T0 `may_act` permits operator ([`4.4](https://www.rfc-editor.org/rfc/rfc8693.html#section-4.4)). Issues `T1`: `sub=doug, act={sub: agent:pi-team/operator, act:{sub: agent:pi-team/lead}}` ([`4.1](https://www.rfc-editor.org/rfc/rfc8693.html#section-4.1): nested `act` = chain; only the outermost is the current actor), `cnf.jkt=thumb(K_op)`.
4. The lead sends the operator only a **reference** (HANDOFF names the scope it requested), never T0. The operator receives T1 out of band from MIE Auth (or redeems a one-time handle), so even pi-agent-team messages don't carry bearer tokens.
Binding options: **DPoP** (RFC 9449) wherever the client can sign per-request proofs (the `neb-tools.ts` extension path, A2A fronts); Pi's built-in MCP client can only send a static/command-generated header, so A1 peers use the shim's `bearer-loopback` mode with ≤ 300 s tokens (accepted residual risk, see AUTHORIZATION.md D3); **mTLS-bound** (RFC 8705) for B2/B3 server-to-server; both surface as `cnf` (RFC 7800). Agent keys live in each peer's process (generated at start, never written to the shared repo).

## 7. Token model for Neb
| Scope | Neb tools ([server.ts](https://github.com/mieweb/ozwell-computer/blob/08a36edd5d0ea403ed18bd09bf3ea18ac694e7bb/src/mcp/server.ts)) |
|---|---|
| `neb:session` | `get_session`, `list_windows` |
| `neb:screenshot` | `screenshot` |
| `neb:a11y` | `get_ui_tree`, `find_element` |
| `neb:clipboard.read` | `get_clipboard` |
| `neb:input` | `click`, `double_click`, `move`, `scroll`, `type_text`, `press_key`, `hotkey`, `ui_action`, `drag`, `activate_window` |
| `neb:clipboard.write` | `set_clipboard` (never granted to this team) |
| `neb:apps` | `launch_app` (never granted; unsupported on macOS native anyway) |
| `neb:shell` | `run_command`, `command_output` (never granted to this team) |
| `neb:files` | `read_file`, `write_file` (never granted to this team) |
Claims: `iss`, `sub` (Doug), `act` (agent chain), `client_id`, `aud=neb://<device>` (RFC 8707 resource indicator), `scope`, optional `authorization_details` (limits: tools, target, max_calls), `cnf.jkt`, `iat`, `exp` (≤ 300 s for `neb:input`, ≤ 900 s read-only), `jti`. Revocation: short TTL + MIE Auth revocation list (`jti` / `sid`) pulled by the shim every 10 s + `/revoke` (RFC 7009); "revoke all for Doug" is one call, and Neb's `neb --emp` remains the physical kill switch ([neb.md L165-193](https://github.com/mieweb/ozwell-computer/blob/08a36edd5d0ea403ed18bd09bf3ea18ac694e7bb/docs/neb.md#L165-L193)).

## 8. Closing the Neb PR #80 gap
PR #80 still has one static bearer, one role, no scopes/expiry/per-client identity on direct endpoints ([README L402-413](https://github.com/mieweb/ozwell-computer/blob/08a36edd5d0ea403ed18bd09bf3ea18ac694e7bb/README.md#L402-L413)); the Orchestrator uses a PSK plus *asserted* user/agent headers ([orchestrator.md L66-79](https://github.com/mieweb/ozwell-computer/blob/08a36edd5d0ea403ed18bd09bf3ea18ac694e7bb/docs/orchestrator.md#L66-L79)).
| Option | Where | Needed for | Status |
|---|---|---|---|
| **neb-authz-shim** (this PoC: [pattern-a/mie-auth/neb-authz-shim.mjs](../../pattern-a/mie-auth/neb-authz-shim.mjs)) | On the Mac, loopback `:2070` in front of `:2069`; only the shim's OS user can read the Neb token | A, A+, B1, B3, B4 | **Needed now.** Scaffold only, not run |
| Orchestrator accepts MIE Auth JWTs (OIDC/MCP OAuth), lease owner = `sub`+`act` | `orchestrator/` in ozwell-computer | B2 | Proposed upstream change; the Orchestrator's own plan lists OIDC/MCP OAuth/delegated grants as not yet enabled ([orchestrator.md L72-79](https://github.com/mieweb/ozwell-computer/blob/08a36edd5d0ea403ed18bd09bf3ea18ac694e7bb/docs/orchestrator.md#L72-L79)) |
| Neb validates JWTs natively (`--auth-jwks <url>`, `--audience`), maps scopes onto its existing asset filter ([assets.ts L24-29](https://github.com/mieweb/ozwell-computer/blob/08a36edd5d0ea403ed18bd09bf3ea18ac694e7bb/src/neb/assets.ts#L24-L29)) | `src/auth/` in ozwell-computer | removes the shim | Proposed, later |
**Residual risk the shim cannot remove:** if Pi peers run as the same macOS user as Neb, a model with Pi's bash tool can read `~/.config/nebuchadnezzar/token` and bypass the shim. Run Neb + shim as a dedicated "desk" user and the Pi team as another user (or on another host: A+/B), until Neb validates tokens itself.

## 9. Build plan inside MIE Auth (Meteor)
1. OIDC discovery + JWKS (ES256 signing key, rotated) + `/token` (client auth: private_key_jwt; DPoP).
2. ARO collection (Mongo, TTL) replacing synchronous `pendingResponses.waitForResponse` for agent flows.
3. `/bc-authorize` (poll, then ping). 4. RAR type registry + schema validation (Ajv) + per-type React renderers in the Cordova app.
5. WebAuthn RP (passkeys on phone) as evidence; P-256 device-key evidence as fallback (turn on `IDENTITY_ENFORCEMENT` for agent AROs regardless of the global flag).
6. Token exchange + `may_act` + role ceilings. 7. A2H gateway + MCP server over the same ARO. 8. Revocation endpoint + list feed.
Unverified: WebAuthn availability inside the Cordova WebView on both platforms (likely needs a native plugin); FCM payload limits for rendering offline (design fetches the ARO instead).
