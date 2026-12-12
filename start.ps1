$ErrorActionPreference = "Stop"
Push-Location -LiteralPath $PSScriptRoot
try {
    if (Get-Command uv -ErrorAction SilentlyContinue) {
        uv run --locked --python 3.12 multiparserag
    } else {
        python -m uv run --locked --python 3.12 multiparserag
    }
    $status = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $status
