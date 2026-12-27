$ErrorActionPreference = "Stop"
$env:JIJI_ISOLATED_RUNNER = "1"
$env:JIJI_FIXTURE_FILE = Join-Path $env:RUNNER_TEMP "qa-a.json"
$env:JIJI_TEST_PROFILE = Join-Path $env:RUNNER_TEMP "qa-test-profile"
$env:PATH = "C:\Program Files\Tesseract-OCR;$env:PATH"
$env:TESSDATA_PREFIX = Join-Path $env:RUNNER_TEMP "ocr"
$edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
try {
  [IO.File]::WriteAllText($env:JIJI_FIXTURE_FILE, $env:QA_A)
  Remove-Item Env:QA_A
  Start-Process $edge -ArgumentList @("--user-data-dir=$env:JIJI_TEST_PROFILE", "--no-first-run", "--no-default-browser-check", "--disable-sync", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", "about:blank")
  Start-Sleep -Seconds 6
  python scripts/native-client/desktop-acceptance.py --source packages --role a --nonce $env:ROUND --sha256 2f82fe7c007b7f31d2e8d6ba4a71299f0f57ac0a295b7c568b03e728c00867c5 --evidence evidence/a
  if ($LASTEXITCODE -ne 0) { throw 'Windows acceptance incomplete' }
} finally {
  Remove-Item -Force -ErrorAction SilentlyContinue $env:JIJI_FIXTURE_FILE
}
