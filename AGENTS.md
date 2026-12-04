# Edgia
Stack: `launcher/` PowerShell, `extension/` MV3 JS, `shield/` Rust proxy.
Docs: `docs/MCP_SETUP.md`
```
pwsh -File launcher/tests/test-launcher.ps1
pwsh -File debloat/tests/test-debloat.ps1
node --test extension/tests/unit.test.mjs
cargo test --manifest-path shield/Cargo.toml
```
