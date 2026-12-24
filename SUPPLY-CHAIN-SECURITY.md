# Supply Chain Security

This document describes how `olas-predict-app` protects itself against npm supply chain attacks — specifically, the scenario where a dependency (direct or transitive) is compromised and a malicious version is published.

It complements [`SECURITY.md`](./SECURITY.md), which covers reporting vulnerabilities in our own code.

## Threat model

The attacks we care about:

1. **Malicious publish** — a maintainer account is compromised (or a maintainer goes rogue) and a bad version of a legitimate package is published. Recent examples: `ua-parser-js` (2021), `node-ipc` protestware (2022), various `@ctrl/*` / `rspack`-related worms (2024–2025), the `shai-hulud` npm worm (2025).
2. **Typosquatting / dependency confusion** — a look-alike name is installed instead of the intended package.
3. **Postinstall script abuse** — a compromised package runs arbitrary code during `yarn install`, exfiltrating env vars or tokens from the build environment. Higher impact than on a static marketing site because this app reads `BLOB_READ_WRITE_TOKEN` from a server-side runtime path (see [§7](#7-secrets-hygiene-in-the-build-environment)).
4. **Transitive compromise** — a deep, rarely-audited dependency is the attack vector. The `viem` + Next.js + AntD + `@graphql-codegen` (devDep) trees are the largest in this repo.

## Policies

### 1. Exact version pinning in `package.json`

All direct dependencies in [`package.json`](./package.json) are pinned to **exact versions** — no `^`, no `~`, no `>=`, no floating major.

**Why:** `^` allows minor and patch updates; `~` allows patch updates. If a compromised patch is published and someone runs `yarn add <other-pkg>` or `yarn install` without a lockfile, the bad version can enter the tree silently. Exact pins make every version change an explicit, reviewable `package.json` diff.

**How to update a dependency:** bump the exact version in `package.json`, run `yarn install`, review the `yarn.lock` diff, and commit both files in the same PR. Never run `yarn upgrade` without pinning the result.

**Note on initial pinning sweep.** When this policy was first introduced, every direct dependency's spec changed from a caret range (e.g. `"^6.0.7"`) to an exact pin. Several were pinned to the version that was already resolved in `yarn.lock` rather than to the floor of the prior caret range — so what *looks* in the diff like a minor bump (e.g. `styled-components` `^6.0.7` → `6.1.8`, `eslint` `^8.56.0` → `8.57.0`) is actually the same code that fresh-install consumers were already getting. No tarballs or integrity hashes shifted in the lockfile for those packages. Going forward, any pin change should be either an explicit, intentional bump or a no-op in the lockfile diff.

**Transitive overrides follow the same rule.** Entries under `"resolutions"` in [`package.json`](./package.json) are a transitive-pinning mechanism, not an escape hatch for ranges. Use `"1.2.3"`, not `"^1.2.3"` or `">=1.2.3"`, so a compromised patch cannot silently enter the tree through an override. When adding a resolution to clear a CVE, reference the advisory in the PR/commit message so future readers understand why the override exists. The current resolutions block exists because the audit sweep (see [§9](#current-gaps--todo)) pinned 13 transitive packages reached deep through the `wagmi → @walletconnect/*` and `wagmi → @metamask/sdk` chains where the upstream consumers haven't yet bumped to the patched lines.

### 2. Single lockfile, treated as source of truth

[`yarn.lock`](./yarn.lock) is the canonical lockfile. The `packageManager` field in [`package.json`](./package.json) pins Yarn `1.22.22`; CI activates that version explicitly via `corepack enable` + `corepack prepare yarn@1.22.22 --activate` at the start of every Node job ([.github/workflows/main.yml](./.github/workflows/main.yml)), so installs don't fall back to whatever Yarn the runner happens to ship with. `package-lock.json` / `pnpm-lock.yaml` are in [`.gitignore`](./.gitignore) so a stray `npm install` / `pnpm install` can't land a second lockfile that conflicts with `yarn.lock`. CI and Vercel ([`vercel.json`](./vercel.json)) both install with `yarn install --frozen-lockfile`, which fails if `package.json` and `yarn.lock` disagree — catching any silent resolution drift at build time.

The `packageManager` field carries the Corepack-verified sha512 hash (`yarn@1.22.22+sha512:…`) so Corepack rejects any Yarn binary in the npm cache whose contents do not match the pinned digest. This closes the "what if a malicious yarn binary is in the local cache" gap. The hash is identical across the valory-xyz fleet (all repos pin the same Yarn 1.22.22 release) so a divergence in this field on any one repo is itself worth investigating in review.

`engines.node` in [`package.json`](./package.json) is pinned to `22.x` (`.nvmrc` records the exact `22.23.4`). With Yarn-1's default `engine-strict` behavior, this fails `yarn install` immediately on a mismatched Node major instead of producing a working install that breaks at runtime. The exact Node version contributors should use is recorded in [`.nvmrc`](./.nvmrc); CI's `actions/setup-node` reads from the same file via `node-version-file:` so local-vs-CI parity is explicit.

### 3. Lockfile review in PRs

Any PR that touches `yarn.lock` requires a reviewer to confirm:

- The diff is proportionate to the `package.json` change.
- No unexpected packages appear. Look for unfamiliar names, typos of known packages, or packages with very recent publish dates on high-traffic names.
- Resolved URLs point to the official registry (`registry.yarnpkg.com` / `registry.npmjs.org`), not a fork or mirror. This is also enforced automatically by the `lockfile-lint` job — see [§5](#5-audit-in-ci).

### 4. Cooldown window on updates

Prefer dependency versions that are **at least 7 days old**. Most malicious publishes are caught and unpublished within hours to days.

This is enforced by **manual discipline on every PR** — there is no Renovate or Dependabot bot on this repo. When a PR bumps a dependency, the reviewer checks `npm view <pkg> time` (or the npm page) and confirms the target version is at least 7 days old. If the bump is for a disclosed security advisory, the cooldown does not apply — note the advisory ID in the PR description so the override is auditable.

Vulnerability discovery does not depend on this rule. Already-disclosed CVEs are caught by the `yarn audit` job in [.github/workflows/main.yml](./.github/workflows/main.yml) on every PR (see [§5](#5-audit-in-ci)), and GitHub sends passive Dependabot alerts (Security tab / email) for advisories affecting our lockfile regardless of any repo configuration.

All GitHub Actions used in [.github/workflows/main.yml](./.github/workflows/main.yml) are SHA-pinned: `actions/checkout` and `actions/setup-node` on every Node-using job, plus `actions/checkout` on the gitleaks `scan` job. The gitleaks binary itself is downloaded by URL with `curl -fsSL` and verified against a known SHA-256 (`sha256sum -c`) before install, so a compromised release on the upstream `zricethezav/gitleaks` repo would not silently land in CI. Currently pinned to **gitleaks v8.30.1**; the SHA-256 was sourced from the `gitleaks_8.30.1_checksums.txt` file published alongside the release tarball. Gitleaks does not ship a PGP signature on its checksums file, so HTTPS-served `checksums.txt` plus the pinned hash in the workflow is the realistic trust chain. Audit the pins periodically — at minimum once per major release of each action — until a bot with `pinDigests: true` is in place.

Every job in [.github/workflows/main.yml](./.github/workflows/main.yml) declares a job-level `permissions:` block: `contents: read` for the four jobs that touch repo content (`build`, `audit`, `lockfile-lint`, `scan`, `install-hooks`) and `permissions: {}` for the `all-checks-passed` aggregator (which only reads `needs.*.result`). The default `GITHUB_TOKEN` has broad read+write across the repo's API surface; the explicit per-job declarations narrow each job's token to the minimum it needs, so a hostile transitive dep or a compromised action cannot write to the repo, comment on PRs, or read secrets it has no reason to touch.

### 5. Audit in CI

The `audit` job in [.github/workflows/main.yml](./.github/workflows/main.yml) runs `yarn audit:prod` on every PR. That script ([`scripts/audit.mjs`](./scripts/audit.mjs)) wraps `yarn audit --groups dependencies --json`, applies the high/critical gate explicitly (Yarn 1.x's `--level` only filters the *printed* output — see the "Yarn 1.x audit quirk" note below), and consults [`.supply-chain/audit-allowlist.json`](./.supply-chain/audit-allowlist.json). The allowlist file uses the fleet-standard schema: a top-level `entries` array of objects with `id` (numeric npm advisory ID — required for matching), `package`, `severity`, `reason`, `added` and `review` dates, plus an optional human-readable `ghsa`. The file also carries a `_fields` block that self-documents the schema so the next contributor adding a suppression has the spec in front of them. An unallowlisted high/critical advisory against a production dependency blocks merge — the PR author must either (a) bump the dep, (b) add an exact-pinned Yarn `resolutions` entry per [§1](#1-exact-version-pinning-in-packagejson) with the advisory ID in the PR description, or (c) add an entry to `entries[]` with a stated reason and a review date. Allowlist entries past their `review` date generate a `::warning::` in CI output (surfaced in the Actions UI) but do not fail the job — the warning is how the team is kept honest about re-evaluating suppressions. Allowlist entries that no longer match a current advisory also surface a `::warning::` so cleared entries get pruned. The wrapper script fails loudly if it encounters the legacy `allowlist` key (the schema migrated to `entries` in May 2026) so a half-applied schema change can't silently no-op every suppression.

`--groups dependencies` restricts the audit to the production tree — `devDependencies` (ESLint / Babel / TypeScript / `@graphql-codegen/*` / types) generate substantial transitive-advisory noise and do not ship to users, so they are excluded by policy.

We also run [`lockfile-lint`](https://github.com/lirantal/lockfile-lint) on every PR to enforce that every `resolved` URL in `yarn.lock` points at `registry.yarnpkg.com` or `registry.npmjs.org`, uses HTTPS, and has an integrity hash — automating the registry-origin part of [§3](#3-lockfile-review-in-prs). The tool itself is pinned as a `devDependency` in [`package.json`](./package.json) (currently `5.0.0`) and invoked via the `yarn lint:lockfile` script, so the `lockfile-lint` binary used in CI is integrity-verified against `yarn.lock` rather than re-fetched on every run.

The CI step deliberately runs `yarn audit:prod`, not `yarn audit`. Yarn 1.x ships a built-in `yarn audit` subcommand that takes priority over a same-named entry in `package.json` `scripts`, so naming the wrapper `audit` would silently bypass [`scripts/audit.mjs`](./scripts/audit.mjs) and run the stock command instead — skipping the allowlist and the production-tree filter. The `audit:prod` name makes the collision impossible.

**Yarn 1.x audit quirk.** This repo uses Yarn `1.22.22`. Yarn 1.x `yarn audit` exits with a severity bitmask (`1`=info, `2`=low, `4`=moderate, `8`=high, `16`=critical) rather than a threshold comparison against `--level`, so `--level high` filters the *printed* output but does not affect the exit code. [`scripts/audit.mjs`](./scripts/audit.mjs) sidesteps the bitmask entirely by parsing the JSON output and applying the high/critical gate in JavaScript. Revisit on a future Yarn Berry migration, which ships `yarn npm audit` with proper severity gating.

The audit job is **blocking**: it is included in `all-checks-passed.needs` and runs without `continue-on-error`, so any unallowlisted high or critical advisory that lands in the production tree will fail PRs until it is addressed.

### 5a. Resolutions-first methodology for transitive CVE cleanup

When a Dependabot alert names a transitive package and an upstream patch exists, **prefer fixing via a Yarn `resolutions` entry over dismissing or allowlisting**. The cost-benefit:

| Path | Cost | Benefit |
|---|---|---|
| Add a `resolutions` entry | One line in [`package.json`](./package.json) + `yarn install` + verify gates pass | CVE cleared at the source; the alert closes automatically; future re-evaluation of "is this still safe?" is not needed |
| Add an `.supply-chain/audit-allowlist.json` entry | One JSON entry + audit-trail commit + a review-date burden | Suppresses the CI gate but the underlying vuln remains in the tree; review-date triggers re-justification |
| Dismiss the Dependabot alert manually | Single click | Dashboard noise gone, but the vuln remains and the dismissal isn't visible in code review |

The "resolutions-first" rule applies when **all** of the following hold:

- Upstream has published a patched version
- The fix is a one-line resolution (single or path-scoped; see §5 of `.github/CODEOWNERS` for who reviews these)
- No major-version conflicts in the tree (verify with `yarn why <pkg>`)
- The bumped version doesn't break `yarn build`, `yarn lint`, `yarn audit:prod`, or `yarn audit:install-hooks`

**Worked example 1: PR #49 (May 2026)** — transitive-CVE cleanup via resolutions. 22 of 25 open Dependabot alerts cleared by adding 12 new `resolutions` entries and bumping 2 existing ones. Four commits ordered by risk:

1. 11 single-line flat resolutions for pure devDep transitives or PROD helpers with clean patches (12 alerts cleared, including `tmp`, `flatted`, `immutable`, `svgo`, `dset`, `js-yaml`, `micromatch`, `nanoid`, `postcss`, `@babel/runtime`, `ws`).
2. `minimatch: 9.0.7` flat — collapsed three majors in the tree (3.x/5.x/9.x) into one (3 alerts cleared). ESLint runs minimatch on every linted file; `yarn lint` passed cleanly, confirming API compat.
3. `bn.js: 5.2.3` + `h3: 1.15.9` for the wagmi wallet-stack transitives (4 alerts cleared).
4. `uuid: 11.1.1` + `@metamask/sdk: 0.33.1` + `@metamask/sdk-communication-layer: 0.33.1` (3 alerts cleared).

Left two no-patch alerts (`@stablelib/ed25519`, `elliptic`) that the next PR addressed at the root cause.

**Worked example 2: Refactor wagmi → viem-only (May 2026)** — the deeper-fix follow-up to PR #49. Removed `wagmi` and `@wagmi/core` from `dependencies` entirely; the app already used viem types directly in most places, and the only wagmi call sites were `pages/_app.tsx` (`WagmiProvider` wrapper, removed), `constants/wagmiConfig.ts` (replaced by `viemConfig.ts` exporting a `createPublicClient`), and `components/MechAgents.tsx` (`readContract(wagmiConfig, …)` and `usePublicClient` swapped for `publicClient.readContract` / `publicClient.getLogs`).

**Cascading effect — this is the pattern worth internalizing.** Removing a single direct dep (`wagmi`) and the build-tooling-only `@wagmi/core` collapsed the entire wallet-stack subtree (`@wagmi/connectors`, all of `@walletconnect/*`, `@metamask/sdk`, `@coinbase/wallet-sdk`, plus their deep transitives). Concretely:

- 2 remaining Dependabot alerts (the no-patch wallet-stack entries from §5b) cleared automatically — the packages left the tree.
- 12 entries in the `resolutions` block became deletable: `@coinbase/wallet-sdk`, `@metamask/sdk`, `@metamask/sdk-communication-layer`, `bn.js`, `defu`, `elliptic`, `h3`, `node-forge`, `secp256k1`, `sha.js`, `socket.io-parser`, `uuid`. The resolutions block shrunk from 28 entries to 19.
- 3 of 4 entries in [`.supply-chain/install-hooks.allowlist`](./.supply-chain/install-hooks.allowlist) dropped (`bufferutil`, `keccak`, `utf-8-validate` — wallet-stack-only native modules). Only `sharp` (Next.js Image optimization) remains. **One fewer native install-hook in the supply chain per package removed** — the highest-impact security improvement from this refactor.
- Shared Next.js bundle dropped from 309 kB → 291 kB (-18 kB). `_app` chunk dropped 214 kB → 196 kB.

**The general lesson.** When a direct dep exists but its primary code path is unused (in this case, wallet connectors in a read-only-display app), the resolutions-first methodology in §5a is the *patch* — fixing the root cause by removing the dep is the *cure*. The cost-of-carrying analysis in §5a's first table understates this: every unused-dep-still-imported also carries the full *future* Dependabot churn of its entire transitive subtree. Periodically auditing direct deps against actual usage — "is this dep load-bearing or just historical?" — is high-value work.

### 5b. Tolerated no-patch advisories

This section is the record of advisories accepted as tolerable risk when an upstream patch does not exist (or the reachable path is structurally inert). Entries here are NOT in [`.supply-chain/audit-allowlist.json`](./.supply-chain/audit-allowlist.json) because they don't trip the high/critical gate; this section is the documented risk-accept.

**Currently: zero entries.**

#### Historical (now resolved)

Earlier draft of this section carried two no-patch entries reachable only via the wagmi → wallet-stack chain (`@stablelib/ed25519` GHSA-x3ff-w252-2g7j and `elliptic` GHSA-848j-6mx2-7j84). Both were resolved by the wagmi → viem refactor (see §5a's worked example) — the entire `wagmi → @wagmi/connectors → @walletconnect/* → @metamask/sdk` chain left the tree, taking those packages with it. The Dependabot alerts close automatically.

Future no-patch tolerances added to this section MUST include: sev, package, vuln range, GHSA, reason, review-by date, re-evaluation triggers. Re-evaluation triggers are essential: every tolerance is conditional on the assumption that produced it (e.g. "wallet flow never invoked") staying true.

### 6. Avoid postinstall-heavy dependencies

When adding a new dependency, check:

- Does it have a `postinstall` / `preinstall` / `install` script? (`yarn why <pkg>` + inspect its `package.json`)
- If yes, is the script necessary, and is the package well-known?
- Prefer alternatives with no install scripts for new additions.

**Olas-predict-specific watches:**

- [`@vercel/blob`](https://www.npmjs.com/package/@vercel/blob) is what actually reads `BLOB_READ_WRITE_TOKEN` at runtime (see [§7](#7-secrets-hygiene-in-the-build-environment)). A compromised version could exfiltrate the token. Pin tightly and do not skip review on its transitive bumps.
- [`viem`](https://www.npmjs.com/package/viem) — EVM client library. This app uses it **read-only** (`publicClient.readContract`, `publicClient.getLogs` in `components/MechAgents.tsx` in the browser; server-side, `multicall` reads of `ServiceRegistry.tokenURI` through the leaderboard's own Gnosis and Polygon clients in `utils/leaderboard/sources.ts`) — no wallet connectors, no signing — so the blast radius of a compromised version is narrower than in a dapp that signs transactions. Wagmi was removed (see §5a worked example 2); do NOT add `wagmi` / `@wagmi/core` back to the deps without reading that section first.
- [`graphql-request`](https://www.npmjs.com/package/graphql-request) is on the hot path for every page render (subgraph fetches). A compromised version could redirect requests off our subgraph endpoints.

### 6a. Install-hook diff gate

The `install-hooks` job in [.github/workflows/main.yml](./.github/workflows/main.yml) runs [`scripts/audit-install-hooks.mjs`](./scripts/audit-install-hooks.mjs) on every PR. The script walks `node_modules`, enumerates every package that declares a non-trivial `preinstall` / `install` / `postinstall` script, and diffs the list against [`.supply-chain/install-hooks.allowlist`](./.supply-chain/install-hooks.allowlist). Three failure modes block merge:

1. **New unexpected hook** — a transitive dep added a script not in the allowlist. This is the precise shape of a supply-chain compromise (benign prebuilt-binary download flipping to `curl ... | sh` is the canonical case).
2. **Missing hook** — a previously-allowlisted package no longer ships an install script. Usually indicates drift after a dep removal; refresh the allowlist.
3. **Changed hook** — a package still in the tree but its script command mutated. Inspect carefully, same threat model as the first case.

The CI job installs with `yarn install --frozen-lockfile --ignore-scripts` — the gate must **never** execute the scripts it is auditing. After a dep change locally, refresh the allowlist with `yarn audit:install-hooks:update`, review the diff, and commit. Each entry records both the package name and the exact hook command so a future contributor reviewing the diff sees what they are signing off on.

After the wagmi → viem refactor (§5a worked example 2), the install-hook surface is minimal: only `sharp` (Next.js Image optimization). Adding any dep that brings a new native module — especially anything in a wallet / crypto / web3 stack — will fail this gate until the maintainer reviews the new install hook and explicitly adds it to the allowlist via `yarn audit:install-hooks:update`.

### 6b. Local install scripts policy

[`.yarnrc`](./.yarnrc) sets `--install.ignore-scripts true` at the workspace level, so local `yarn install` runs do not execute postinstall scripts by default. This is install-time defense against the threat-model scenario in [§ Threat model #3](#threat-model) — a freshly-published malicious version of a transitive dep can run code on a contributor's machine the moment they `yarn install`.

The flip side: first-time installs of native modules (`keccak`, `secp256k1`, `bufferutil`, `sharp`) will fail to build their native binaries because the postinstall did not run. To opt back in narrowly, on demand:

```
yarn install --ignore-scripts=false
```

Use this only after reading the package's install script in `node_modules/<pkg>/package.json` and confirming it does what you expect. The install-hook diff gate ([§6a](#6a-install-hook-diff-gate)) is the durable enforcement layer — repo-wide install scripts are the day-one shield, but the CI gate is what catches a *new* postinstall arriving in a future dep bump.

### 7. Secrets hygiene in the build environment

#### What secrets this app actually uses

The runtime and build environments for `olas-predict-app` hold a deliberately small set of secrets. An auditor should be able to enumerate them exactly:

| Name | Purpose | Scope | Where read |
| --- | --- | --- | --- |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob, store-wide read and write. Read: cached achievement lookup files and the leaderboard snapshots and builder state. Write: the leaderboard refresh writes `leaderboard/<type>/snapshot.json` and `builder-state.json`. A holder can overwrite the public snapshot that the Pearl trader agent consumes for its Agent Profile rank (through `/api/leaderboard/agents`), so treat a leak as an integrity incident, not only a confidentiality one | Runtime (server-only: SSR and API routes) | Implicitly by `@vercel/blob` SDK — see [`utils/achievements.ts`](./utils/achievements.ts), invoked from `getServerSideProps` in [`pages/[agent]/achievement/index.tsx`](./pages/[agent]/achievement/index.tsx), and [`utils/leaderboard/snapshot.ts`](./utils/leaderboard/snapshot.ts), invoked from [`pages/api/leaderboard/`](./pages/api/leaderboard/) |
| `CRON_SECRET` | Bearer secret Vercel Cron sends to `/api/leaderboard/refresh`; anyone holding it can trigger leaderboard rebuilds (and with them Blob writes and source traffic) | Runtime (server-only) | [`pages/api/leaderboard/refresh.ts`](./pages/api/leaderboard/refresh.ts) via `isCronAuthorized` in [`utils/leaderboard/respond.ts`](./utils/leaderboard/respond.ts) |
| `POLYGON_RPC_URL` (optional) | Polygon RPC for the leaderboard's `ServiceRegistry.tokenURI` reads; a provider URL usually embeds an API key. Defaults to a public endpoint | Runtime (server-only) | [`utils/leaderboard/sources.ts`](./utils/leaderboard/sources.ts) |

Everything else read by the app is `NEXT_PUBLIC_*` configuration that Next.js inlines into the client bundle:

| Name | Where read |
| --- | --- |
| `NEXT_PUBLIC_SUBGRAPH_API_KEY` | [`constants/index.ts`](./constants/index.ts) — keys for The Graph queries |
| `NEXT_PUBLIC_GNOSIS_URL` | [`constants/viemConfig.ts`](./constants/viemConfig.ts) — Gnosis Chain RPC |
| `NEXT_PUBLIC_REGISTRY_GRAPH_URL` | [`utils/registry.ts`](./utils/registry.ts) — registry subgraph |
| `NEXT_PUBLIC_PREDICT_POLYMARKET_SQUID_URL` | [`constants/index.ts`](./constants/index.ts) — Polymarket SQD squid for Polystrat achievements |
| `NEXT_PUBLIC_SKIP_LEGACY_ACHIEVEMENTS` | [`utils/achievements.ts`](./utils/achievements.ts) — feature flag |

Non-secret server-side configuration: `MECH_ANALYTICS_URL` (optional) overrides the public mech-analytics base URL the leaderboard builder reads mech requests from ([`utils/leaderboard/sources.ts`](./utils/leaderboard/sources.ts); default `MECH_ANALYTICS_DEFAULT_URL` in [`constants/leaderboard.ts`](./constants/leaderboard.ts)). It is not a secret, but pointing it elsewhere changes every Pearl agent's mech fees, so treat it like code.

`NEXT_PUBLIC_*` values are visible to anyone who loads the site. **`NEXT_PUBLIC_SUBGRAPH_API_KEY` and `NEXT_PUBLIC_GNOSIS_URL` are sensitive even though they are public**: the subgraph API key is bundled and can be extracted from the JS, and the RPC URL typically embeds an API key in the URL. Treat them as low-rotation public configuration, but rotate them when an install-time compromise is suspected because a postinstall could exfiltrate them at build time before they ever hit the bundle. The remaining `NEXT_PUBLIC_*` URLs above are non-sensitive endpoint configuration.

#### General hygiene

- No long-lived secrets in CI env vars that a postinstall script could exfiltrate. The GitHub Actions workflow in [.github/workflows/main.yml](./.github/workflows/main.yml) does not export any repo or org secrets to the install step.
- Vercel **build-time** env vars should be limited to what the build actually needs; anything only the running server needs must be marked runtime-only in the Vercel project settings so it is not present when `yarn install` runs. **Audit the current Vercel project to confirm `BLOB_READ_WRITE_TOKEN` is runtime-only, not build-time** — this is the highest-value remaining gap (see [§9](#current-gaps--todo)).
- Vercel deploy tokens, GitHub tokens, and cloud-provider credentials must never be available to the build environment.
- `.npmrc` / `.yarnrc` auth tokens: never committed. [`.gitignore`](./.gitignore) currently protects `.env`, `.env.local`, and `.vercel`.

### 8. Dependency review on every new addition

Before adding a new direct dependency:

- Weekly download count on npm — very low numbers on a "popular-sounding" name is a typosquat red flag.
- GitHub repo exists, is active, has reasonable star count and contributor history.
- Maintainer is the expected one (check publish history: `npm view <pkg> time`).
- No recently transferred ownership unless it's a known, announced transfer.
- For Web3 libraries (currently just `viem`; do not re-add `wagmi` casually — see §5a's worked example 2), additionally confirm the audit status on the project's site and check Socket.dev / Snyk advisories.

## Response playbook: "a dependency we use was just disclosed as compromised"

1. **Identify exposure.** `yarn why <pkg>` — direct or transitive? Which version is in our lockfile? Did it land in any code path that runs server-side (i.e. could it have read `BLOB_READ_WRITE_TOKEN`)?
2. **Check the window.** When was the bad version published vs. when we last ran `yarn install` / deployed? If our lockfile predates the bad version, we are not shipping it in production — but any developer running `yarn install` fresh could pull it locally.
3. **Pin to a safe version.** Edit `package.json` to a known-good version (or add a Yarn `resolutions` entry for transitive deps, following the exact-pinning rule in [§1](#1-exact-version-pinning-in-packagejson)). Commit lockfile.
4. **Rotate every secret the build/runtime could have seen.** If the compromised version ran in any SSR or API-route invocation since it was published, rotate `BLOB_READ_WRITE_TOKEN` and `CRON_SECRET` (and `POLYGON_RPC_URL` if it embeds a key), and check that `leaderboard/<type>/snapshot.json` in Blob was written by the refresh (rebuild it with a manual refresh if in doubt). If a postinstall script could have run on the build machine, also rotate `NEXT_PUBLIC_SUBGRAPH_API_KEY` and `NEXT_PUBLIC_GNOSIS_URL` (both embed keys), plus any Vercel deploy tokens and any npm/GitHub tokens attached to the build account. See [§7](#7-secrets-hygiene-in-the-build-environment) for the full enumeration.
5. **Redeploy.** Force a fresh build so production no longer serves any code influenced by the bad version.
6. **Post-mortem.** Record the incident: what package, which version, how we detected it, time-to-mitigate, what leaked (if anything).

## Current gaps / TODO

- [x] Pin all direct dependencies in [`package.json`](./package.json) to exact versions.
- [x] Add a `packageManager` field to [`package.json`](./package.json) pinning `yarn@1.22.22`.
- [x] Add `package-lock.json` and `pnpm-lock.yaml` to [`.gitignore`](./.gitignore) to prevent stray dual-lockfile creation.
- [x] Declare Vercel install command as `yarn install --frozen-lockfile` in [`vercel.json`](./vercel.json) (overrides any dashboard setting).
- [x] Update [.github/workflows/main.yml](./.github/workflows/main.yml) to install with `yarn install --frozen-lockfile`, add a blocking `audit` job (`yarn audit:prod`, wrapping `yarn audit --groups dependencies --json` via [`scripts/audit.mjs`](./scripts/audit.mjs) with allowlist support), add a `lockfile-lint` job, SHA-pin `actions/checkout` and `actions/setup-node`, and aggregate via an `all-checks-passed` job for branch-protection.
- [x] **Production-tree audit sweep.** Starting point was 30 unique high/critical advisories (`6 critical + 83 high` raw findings, mostly via `next@13.5.6` and the `wagmi → @walletconnect/*` chain). Cleared by bumping `next` `13.5.6` → `15.5.15` (clears CVE-2025-29927 critical authorization-bypass + 7 high advisories spanning SSRF in Server Actions, middleware authorization bypass, cache poisoning, and four Server-Components DoS variants), bumping direct `lodash` `4.17.21` → `4.18.1`, and adding Yarn `resolutions` for 13 transitive packages (`@coinbase/wallet-sdk`, `base-x`, `braces`, `cross-spawn`, `defu`, `elliptic`, `h3`, `lodash`, `node-forge`, `picomatch`, `secp256k1`, `sha.js`, `socket.io-parser`, `undici`). **After the sweep: 0 critical, 0 high.** No allowlist entries needed — [`.supply-chain/audit-allowlist.json`](./.supply-chain/audit-allowlist.json) was empty at that point.
- [x] **Next.js 13 → 14 → 15 migration.** Landed in two stacked PRs after the security-hardening PR so each framework jump has its own smoke-test cycle and revert surface. Final state: `next@15.5.15`. Required adding `staticPageGenerationTimeout: 300` to [`next.config.js`](./next.config.js) — Next 14 introduced per-page module-data collection via worker subprocesses with a default 60s timeout, and on Windows the worker startup overhead plus the wagmi/walletconnect import tree pushed `_app` past that limit; the higher ceiling costs nothing on Linux CI. `react@18.2.0` and `react-dom@18.2.0` are intentionally retained — Next 15 supports React 18 as a peer, and bumping to React 19 would warrant its own compat sweep against AntD / styled-components / wagmi / recharts that is out of scope here.
- [ ] **Audit Vercel env-var scoping for `BLOB_READ_WRITE_TOKEN`** — must be marked **runtime-only** in the Vercel dashboard, not build-time. Build-time exposure is exactly what a compromised `postinstall` script exfiltrates.
- [x] SHA-pin the `gitleaks` job in [.github/workflows/main.yml](./.github/workflows/main.yml). Bumped `actions/checkout@v3` → `@v4.3.1` (SHA-pinned), removed the unused `actions/setup-go@v3` step (the job runs a precompiled gitleaks binary, never invokes `go`), switched the binary download from `wget` to `curl -fsSL`, and added `sha256sum -c` verification against a known checksum before install. Currently pinned to gitleaks v8.30.1 (May 2026 bump from v8.10.1; SHA-256 sourced from the upstream release's `checksums.txt`).
- [x] **Install-hook diff gate.** [`scripts/audit-install-hooks.mjs`](./scripts/audit-install-hooks.mjs) + [`.supply-chain/install-hooks.allowlist`](./.supply-chain/install-hooks.allowlist) + the `install-hooks` CI job. Catches new transitive postinstall scripts that `yarn audit` does not see. See [§6a](#6a-install-hook-diff-gate).
- [x] **Local install scripts opt-out by default.** [`.yarnrc`](./.yarnrc) sets `--install.ignore-scripts true`. See [§6b](#6b-local-install-scripts-policy).
- [x] **Allowlist schema migration.** `.supply-chain/audit-allowlist.json` migrated from the local `allowlist` key to the fleet-standard `entries` key with the `_fields` self-documentation block. `scripts/audit.mjs` reads `entries` and rejects the legacy `allowlist` key with a clear migration error. See [§5](#5-audit-in-ci).
- [x] **Job-level CI permissions.** Every job in [.github/workflows/main.yml](./.github/workflows/main.yml) declares `permissions: contents: read` (or `permissions: {}` for the aggregator), narrowing the GITHUB_TOKEN to the minimum each job needs. See the SHA-pin paragraph in [§4](#4-cooldown-window-on-updates).
- [x] **Node version pin.** [`.nvmrc`](./.nvmrc) records the exact Node version; CI reads it via `node-version-file:`. `engines.node` in [`package.json`](./package.json) is set to `20.x` so a mismatched Node major fails `yarn install` immediately (Yarn-1's `engine-strict` is default-on). See [§2](#2-single-lockfile-treated-as-source-of-truth).
- [x] **`packageManager` sha512 hash.** Corepack now verifies the Yarn 1.22.22 binary against the pinned digest. See [§2](#2-single-lockfile-treated-as-source-of-truth).
- [x] **CODEOWNERS.** [`.github/CODEOWNERS`](./.github/CODEOWNERS) routes supply-chain-sensitive paths (`.supply-chain/`, `scripts/audit*.mjs`, workflows, security docs, `package.json` / `yarn.lock`) to dedicated review owners. Enforcement requires branch protection's "Require review from Code Owners" toggle on `main`.
- [x] ~~**Manually dismiss the Dependabot dashboard alerts for #116 (`@stablelib/ed25519`) and #61 (`elliptic`).**~~ No longer required — the wagmi → viem refactor (§5a worked example 2) removed both packages from the tree entirely. Both alerts close automatically.
- [ ] **Automate the §4 cooldown rule.** Today the 7-day cooldown is enforced by manual reviewer discipline (check `npm view <pkg>@<ver> time` against the PR's `package.json` / `yarn.lock` diff). A small GitHub Action that diff-walks the lockfile and queries the npm registry for each newly-resolved version's publish time would catch a hot-published dep that slips past a reviewer. Sketch: parse `yarn.lock` from `base..HEAD`, extract the (name, version) tuples that are new or changed, hit `https://registry.npmjs.org/<name>` for each, fail the check if any `time[<version>]` is younger than 7 days unless the PR description includes a security-advisory ID.
- [ ] **Add unit tests for [`scripts/audit.mjs`](./scripts/audit.mjs).** The script is load-bearing for every PR's audit gate. Fixture-driven tests would exercise the parsing path, the allowlist matching, the drift-detection warnings, the ID-coercion path, and the fail-closed-on-empty-output path. Mock yarn-audit JSON in, expected exit code and stdout/stderr out. Worth wiring into CI behind the existing `lockfile-lint` job.

## References

- [GitHub advisory database](https://github.com/advisories)
- [Socket.dev](https://socket.dev/) — supply chain scanner with postinstall script detection
- [Shai-Hulud Strikes Again (v2) — Socket, Nov 2025](https://socket.dev/blog/shai-hulud-strikes-again-v2) — representative of modern npm worm class (500+ packages, 700+ versions affected)
- [lockfile-lint](https://github.com/lirantal/lockfile-lint) — validates `resolved` URLs, HTTPS, and integrity hashes in `yarn.lock`
