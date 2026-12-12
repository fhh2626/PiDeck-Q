# Development & Packaging

<script setup>
import { useData } from 'vitepress'
const { theme } = useData()
</script>

Current version: **{{ theme.version }}**, sourced from the root `package.json`.

## Requirements and entry points

- Node.js **24.19.0**, npm **11+**, Git and xmake.
- A C++20 toolchain; MSVC on Windows.
- Local Xmake package definitions use Qt **6.11.2**. Node.js **24.19.0** is a build and test tool.
- **WebView2 Runtime** is required for the Windows desktop window.
- Real Agent use requires Pi Agent or Pi-Bolt plus model/auth configuration.

The native SDK and staging pipeline are Windows-first. macOS/Linux source branches do not establish verified installers for those platforms.

```bash
git clone https://github.com/fhh2626/PiDeck-Q.git
cd PiDeck-Q
npm install
npm run make-icon
npm run dev
```

`dev` builds the renderer, extension resources and native debug target, then launches `release/win-unpacked/PiDeck-Q.exe`. It is not Electron and does not promise automatic hot reload of every process.

## Structure and transport

| Path | Responsibility |
| --- | --- |
| `native/src/main.cpp` | Qt6/QtWebView host entry |
| `native/backend/` | Native C++ business backend (`PiDeckBackend.exe`, the packaged sidecar) |
| `src/shared/` | IPC names, types and desktop API contracts |
| `src/renderer/` | React/Jotai desktop and Web views |

Qt ↔ Sidecar uses local TCP with length-prefixed JSON. Renderer ↔ Sidecar uses loopback HTTP RPC and SSE. Only Sidecar ↔ pi uses stdio JSONL RPC. There is no current preload/WebChannel entry.

## Available commands

| Command | Description |
| --- | --- |
| `npm run dev` | Native Windows debug build and launch |
| `npm run typecheck` | TypeScript and browser-test type checks |
| `npm test` | All unit tests using substitutes, not real pi |
| `npm run test:browser` | Playwright regression tests |
| `npm run build` | Type check and build renderer/Sidecar |
| `npm run build:native` | Xmake native build |
| `npm run pack` | Build and validate Windows staging (`release/win-unpacked`; set `PIDECK_STAGE_DIR` to stage somewhere else, e.g. a measurement directory) |
| `npm run dist:win` | Windows staging and host RPC validation; installer compilation is currently disabled |
| `npm run test:native-host-rpc` | Native host RPC integration tests |
| `npm run test:native-gui` | Native GUI integration tests |
| `npm run docs:dev` | VitePress development server |
| `npm run docs:build` | Build docs and check internal links |
| `npm run docs:preview` | Preview generated docs |

Xmake and `scripts/stage-extension-dependencies.mjs` stage Qt, the renderer, extension resources and the C++ backend. `npm run pack` and `scripts/verify-pack-stage.mjs` share `PIDECK_STAGE_DIR`, which defaults to `release/win-unpacked`. The package contains no Node business backend or bundled Node interpreter.

## Publish a Windows ZIP with GitHub Actions

In **Settings → Environments**, create `windows-release`, configure **Required reviewers**, and restrict deployments to `main`. Allow self-review if the person merging also approves the release. Without a recorded human approval, the publisher stops before creating a tag.

A normal push or merge to `main` that increases the stable `package.json` version triggers Windows tests and packaging. Dependency-only changes and rollbacks skip the build. An occupied version stops automatic releases. Download the artifact, review the changes and ZIP SHA-256 in the summary, and test the extracted app before selecting **Review deployments → windows-release → Approve and deploy**. The workflow uses that run's ZIP, digest and change summary to create the tag and GitHub Release. GitHub adds generated release notes.

For a manual preview, open **Actions → Release Windows ZIP → Run workflow**. Leave `publish` unchecked on `main` or `native2`. A manual preview creates no tag or release.

A preview runs `npm test` and then `npm run pack`. It takes the base version from the selected commit's `package.json`. Only manual previews add the next rebuild number if a tag or release already uses that version, such as `0.5.1.1` after `0.5.1`. The suffix applies to the tag, `PiDeck-Q-<version>-win.zip`, and the native build version. The committed manifest and lockfile stay unchanged. To verify the package, extract it and run `PiDeck-Q.exe` on a Windows machine with WebView2 Runtime and the [Microsoft Visual C++ x64 Redistributable](https://aka.ms/vc14/vc_redist.x64.exe).

To publish manually or make a prerelease, build and test a manual preview from `main`, start a new run from `main`, enable `publish`, enter `preview_run_id`, the tested ZIP's `zip_sha256` (shown in the preview summary), and `release_notes`. Enable `prerelease` if appropriate. Manual publication also requires environment approval. The publish job verifies and uploads that exact ZIP without rebuilding. Start a fresh run rather than reusing an approval via Re-run jobs. If `main` has advanced or the tag is taken, build and test a fresh preview. A failed upload may leave the reserved tag, and GitHub CLI may remove its draft. Inspect the release before retrying. Configure repository rules to block updates or deletion of published version tags.

## Pi regular expression compatibility

PiDeck supports Pi Agent running on Node.js 22.19.0 or later. Run the full test suite on the repository's Node.js 24.19.0. When changing the security regex validator or upgrading `regexpp`, install dependencies with Node 24, then run these targeted checks with Node 22.19.0:

```bash
node scripts/security-regex-validator/generate-unicode16.mjs --check
node --test tests/securityRegexValidatorBundle.test.mjs
```

The tests use Node 22's native regex engine to check Unicode 16 group names. After changing the shared validator or `regexpp`, run `npm run build:security-regex-validator` with Node 24 to regenerate the embedded C++ resource.

## Documentation and contributions

VitePress sources live in `docs-site/`. `VITEPRESS_BASE` controls the deployment base and `DOCS_SITE_ORIGIN` the origin; `public/CNAME` retains the custom domain.

Current-version displays follow the manifest. Upstream history is labeled separately. Contributions follow the dependency boundaries, testing gates and commit authorization rules in the root `AGENTS.md`.
