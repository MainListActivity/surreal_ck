$ErrorActionPreference = "Stop"
$env:JIJI_ISOLATED_RUNNER = "1"
$env:JIJI_FIXTURE_FILE = Join-Path $env:RUNNER_TEMP "qa-b.json"
$env:JIJI_TEST_PROFILE = Join-Path $env:RUNNER_TEMP "qa-test-profile"
$env:PATH = "C:\Program Files\Tesseract-OCR;$env:PATH"
$env:TESSDATA_PREFIX = Join-Path $env:RUNNER_TEMP "ocr"
try {
  [IO.File]::WriteAllText($env:JIJI_FIXTURE_FILE, $env:QA_B)
  Remove-Item Env:QA_B
  # The hosted runner is a fresh VM. ShellExecute opens this default Edge profile.
  if ($env:RUNNER_ENVIRONMENT -ne "github-hosted") { throw "disposable VM required" }
  $edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
  Start-Process $edge -ArgumentList @("--no-first-run", "--no-default-browser-check", "--disable-sync", "--force-renderer-accessibility", "about:blank")
  Start-Sleep -Seconds 6
  python scripts/native-client/desktop-acceptance.py --source packages --role b --nonce $env:ROUND --sha256 ((Get-Content packages/SHA256SUMS.txt).Split(" ")[0].ToLower()) --evidence evidence/b
  if ($LASTEXITCODE -ne 0) { throw 'Windows acceptance incomplete' }
} finally {
  Remove-NetFirewallRule -DisplayName JijiQaOffline -ErrorAction SilentlyContinue
  Remove-Item -Force -ErrorAction SilentlyContinue $env:JIJI_FIXTURE_FILE
}
