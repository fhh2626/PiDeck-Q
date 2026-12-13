import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// Exercise the CI script with no network, registry writes or real installer processes.
const harness = String.raw`
$ErrorActionPreference = 'Stop'
$env:WEBVIEW2_BROWSER_EXECUTABLE_FOLDER = ''
$env:RUNNER_TEMP = $env:TEMP
$global:installed = $false
function Get-ItemProperty {
  param($LiteralPath, $Name, $ErrorAction)
  if ($LiteralPath -notlike '*EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}') { throw 'wrong registry key' }
  if ($env:SCENARIO -eq 'present' -and $LiteralPath.StartsWith('HKCU:')) { return @{pv='151.0.0.1'} }
  if ($global:installed -and $LiteralPath.Contains('WOW6432Node')) { return @{pv='152.0.0.1'} }
  return @{pv='0.0.0.0'}
}
function Invoke-WebRequest {
  param($Uri, $OutFile, $TimeoutSec)
  if ($env:SCENARIO -eq 'present' -or ([uri]$Uri).Host -ne 'go.microsoft.com') { throw 'unexpected download' }
}
function Get-AuthenticodeSignature {
  param($LiteralPath)
  $status = if ($env:SCENARIO -eq 'unsigned') { 'NotSigned' } else { 'Valid' }
  $subject = if ($env:SCENARIO -eq 'wrong-signer') { 'CN=Other' } else { 'CN=Microsoft Corporation, O=Microsoft Corporation' }
  return @{Status=$status; SignerCertificate=@{Subject=$subject}}
}
function Start-Process {
  param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
  if ($env:SCENARIO -in @('unsigned','wrong-signer')) { throw 'unsafe launch' }
  if (!$Wait -or !$PassThru -or ($ArgumentList -join ' ') -ne '/silent /install') { throw 'wrong install flags' }
  if ($env:SCENARIO -eq 'failed') { return @{ExitCode=42} }
  $global:installed = $env:SCENARIO -ne 'not-registered'
  return @{ExitCode=0}
}
& ./scripts/ensure-webview2.ps1 -InstallIfMissing
`;

// Windows clients ship Windows PowerShell. Also exercise the Actions shell where installed.
const shells = ["powershell.exe"];
if (process.platform === "win32" && spawnSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
  windowsHide: true, timeout: 10000,
}).error?.code !== "ENOENT") shells.push("pwsh.exe");

for (const [scenario, success, expected] of [
  ["present", true, /151\.0\.0\.1/], ["missing", true, /152\.0\.0\.1/],
  ["unsigned", false, /signature/i], ["wrong-signer", false, /signature/i],
  ["failed", false, /exit code 42/i], ["not-registered", false, /not registered/i],
]) {
  for (const shell of shells) test(`Windows WebView2 setup: ${scenario} (${shell})`, { skip: process.platform !== "win32" }, () => {
    // Run the local script under a process-only policy even on a Restricted client.
    const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-Command", harness], {
      encoding: "utf8", windowsHide: true, timeout: 20000,
      env: { ...process.env, PSExecutionPolicyPreference: "Restricted", SCENARIO: scenario },
    });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.equal(result.status === 0, success, output);
    assert.match(output, expected);
  });
}
