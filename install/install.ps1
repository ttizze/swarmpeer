# Installs swarmpeer for the user who runs this, or brings it up to date. It needs no special rights.
& {
    $ErrorActionPreference = 'Stop'
    # Windows PowerShell takes much longer if it shows how far a download is.
    $ProgressPreference = 'SilentlyContinue'
    if ($env:OS -ne 'Windows_NT' -or -not [Environment]::Is64BitOperatingSystem) { throw 'swarmpeer needs 64-bit Windows 10 or later.' }
    $folder = Join-Path (Join-Path $HOME '.local') 'bin'
    $null = New-Item -ItemType Directory -Force -Path $folder
    $program = Join-Path $folder 'swarmpeer.exe'
    $id = [Guid]::NewGuid().ToString('N')
    $new = Join-Path $folder "swarmpeer.$id.new"
    try {
        Invoke-WebRequest -UseBasicParsing -Uri '{{address}}/swarmpeer-windows-x64.exe' -OutFile $new
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $new).Hash -ne '{{swarmpeer-windows-x64.exe}}') { throw 'The download is damaged, or a new version is just being published. Try again in a few minutes.' }
        # Windows does not replace a program that is running, but it lets it have another name.
        if (Test-Path -LiteralPath $program) { Move-Item -LiteralPath $program -Destination (Join-Path $folder "swarmpeer.$id.old") }
        Move-Item -LiteralPath $new -Destination $program
    } finally {
        if (Test-Path -LiteralPath $new) { Remove-Item -Force -LiteralPath $new }
    }
    & $program install
    $code = $LASTEXITCODE
    # Apps that are still open may run an old one. It goes the next time.
    Get-ChildItem -LiteralPath $folder | Where-Object Name -Match '^swarmpeer\.[0-9a-f]{32}\.old$' | Remove-Item -Force -ErrorAction SilentlyContinue
    if ($code -ne 0) { throw 'swarmpeer is not installed completely.' }
}
